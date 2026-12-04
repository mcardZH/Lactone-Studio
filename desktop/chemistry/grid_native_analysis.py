"""Owned Multiwfn main 17 partitions and main 2 density topology."""
from collections import Counter
from itertools import combinations
from pathlib import Path
import math
import re
import shutil
import tempfile

import numpy as np

from bader_analysis import BOHR_ANGSTROM
from grid_generation import sha256_file
from multiwfn_resources import _override
from orbitals import inspect_wavefunction
from surface_analysis import (
    MAIN_MENU, NUMBER, NativeSurfaceProcess, SurfaceError, cube_export_file,
    number, read_scalar_cube, write_native_cube,
)


BASIN_MENU = 'Calculate orbital compositions contributed by various basins'
BASIN_INITIAL_MENU = '1 Generate basins and locate attractors'
TOPOLOGY_MENU = 'Calculate gradient and curvature of electron density along a direction'
PATH_MENU = 'Export detailed information of all bond paths and CPs'
PATH_SELECTOR = 'Input index of a path,'
POINT_TYPES = {'-3': 'nuclear', '-1': 'bond', '+1': 'ring', '+3': 'cage'}
ATTRACTOR = re.compile(rf'^\s*(\d+)\s+({NUMBER})\s+({NUMBER})\s+({NUMBER})\s+({NUMBER})\s*$', re.M)


def require(condition, message):
    if not condition:
        raise SurfaceError('grid-native-analysis', message)


def start(session, source, work):
    settings = _override(_override(session.settings, 'isilent', 1), 'iaddprefix', 0)
    native = NativeSurfaceProcess(session.executable, source, work, session.resources, settings, session.progress_callback)
    with session.lock:
        session.current()
        session.native = native
    startup = native.start()
    session.last_backend = native.backend
    return native, startup


def finish(session, native):
    native.send(['q'])
    process = native.process
    if process is None:
        session.current()
        raise SurfaceError('grid-native-analysis', 'Multiwfn stopped without an exit receipt.')
    code = process.wait()
    session.current()
    require(code == 0, f'Multiwfn did not exit normally ({code}).')


def check_stamp(session, request):
    session.current()
    stamp = request['stamp']
    require(all(stamp.get(key) == value for key, value in session.context.items()), 'Native analysis source identity changed.')
    return stamp


def file_text(work, name):
    path = work / name
    require(path.is_file() and not path.is_symlink() and path.stat().st_size > 0, 'Missing native artifact: '+name)
    return path.read_text(encoding='utf-8-sig')


def provenance(session, details, work, names, notices=()):
    files = [dict(role='native-result', name=name, revision=sha256_file(work/name)) for name in names]
    return dict(backend=session.last_backend, sourceIds=[session.context['sourceId']],
                parameters={**details, 'settingsRevision':session.resources['settingsRevision'],
                            'sourceRevision':session.source['sourceRevision']},
                rawArtifacts=files, notices=list(notices))


def basin_attractors(text):
    if 'The attractors after clustering:' in text:
        text = text.rsplit('The attractors after clustering:', 1)[1]
    else:
        require('coordinate (Angstrom)' in text, 'Native attractor coordinates lacked a declared unit.')
        text = text.split('coordinate (Angstrom)', 1)[1]
    text = re.split(r'\n\s*(?:Detecting boundary grids|The number of interbasin grids)', text, maxsplit=1)[0]
    rows = [dict(id=int(match[1]), positionBohr=[number(value) / BOHR_ANGSTROM for value in match.groups()[1:4]],
                 value=number(match[5])) for match in ATTRACTOR.finditer(text)]
    require(rows and len({row['id'] for row in rows}) == len(rows) and all(row['id'] > 0 for row in rows),
            'Native attractor inventory was empty or ambiguous.')
    return rows


def basin_index_geometry(reference, raw, periodic):
    dims, axes, origin = (reference[key] for key in ('dimensions', 'axes', 'origin'))
    result = raw['grid']
    offset = [0, 0, 0] if periodic else [1, 1, 1]
    expected_dims = [n - 2 * item for n, item in zip(dims, offset)]
    # 2026.11.13 writes origin + one step even for the full periodic array.
    # Its node sequence was checked against a two-basin native basinsel export.
    native_origin = [origin[i] + axes[i][i] for i in range(3)]
    expected_origin = origin if periodic else native_origin
    compare = lambda left, right: all(math.isclose(a,b,rel_tol=0,abs_tol=5.01e-7) for a,b in zip(left,right))
    require(result['dimensions'] == expected_dims and all(compare(a,b) for a,b in zip(axes,result['axes'])) and
            (compare(result['origin'], native_origin) or periodic and compare(result['origin'], origin)),
            'Native basin labels are not on the verified reference node sequence.')
    return {**reference, 'origin':expected_origin, 'dimensions':expected_dims}, offset


def analyze_basins(session, request):
    stamp = check_stamp(session, request)
    require(session.source['kind'] == 'grid-basin-cube', 'Basin partition requires an owned density or ELF Cube.')
    partition = session.source['partitionFunction']
    require(partition in ('electron-density', 'elf'), 'Basin partition requires an explicit density or ELF definition.')
    periodicity = request.get('periodicity', 'isolated')
    require(periodicity in ('isolated', 'xyz'), 'Multiwfn supports isolated or fully three-dimensional periodic basin analysis.')
    periodic = periodicity == 'xyz'
    merge = request.get('merge', {})
    require(isinstance(merge, dict) and not set(merge)-{'relativeDifferencePercent','distanceMultiplier'}, 'Unknown native basin merge fields.')
    relative = merge.get('relativeDifferencePercent')
    multiplier = merge.get('distanceMultiplier')
    require((relative is None or type(relative) in (float,int) and math.isfinite(relative) and 0<=relative<=100)
            and (multiplier is None or type(multiplier) is int and 0<=multiplier<=2147483647),
            'Native basin clustering requires 0–100% relative difference and nonnegative integer distance multiplier.')
    work = Path(tempfile.mkdtemp(prefix='grid-basins-', dir=session.root))
    memory_budget = session.resources['memoryBudgetBytes']
    original = read_scalar_cube(session.source_path, memory_budget, coordinate_unit=session.source['coordinateUnit'],
                                allow_atomless=True, enforce_budget=True)
    require(original['revision'] == session.source['sourceRevision'], 'Owned basin Cube changed.')
    grid = original['grid']
    axes = grid['axes']
    require(all(axes[i][i] > 0 and all(axes[i][j] == 0 for j in range(3) if j != i) for i in range(3)),
            'This verified Multiwfn basin route uses an axis-aligned grid with positive steps. Original samples were not resampled.')
    require(periodic or min(grid['dimensions']) >= 3, 'An isolated main 17 export leaves only the interior grid nodes.')
    factor = 1 / BOHR_ANGSTROM if grid['coordinateUnit'] == 'angstrom' else 1
    reference = dict(grid, coordinateUnit='bohr', origin=[x*factor for x in grid['origin']],
                     axes=[[x*factor for x in a] for a in axes])
    source = work / 'source.cub'
    write_native_cube(original, source)
    del original
    native, _ = start(session, source, work)
    native.send(['17'])
    native.wait(BASIN_INITIAL_MENU)
    if relative is not None or multiplier is not None:
        commands = ['-6']
        if relative is not None:
            commands.extend(['1', f'{relative:.16g}'])
        if multiplier is not None:
            commands.extend(['2', multiplier])
        native.send([*commands, '0'])
        native.wait(BASIN_INITIAL_MENU)
    native.send(['1', '3' if periodic else '2'])
    core_prompt = 'Consider core electron density during generating AIM basins?'
    output = native.wait((core_prompt, BASIN_MENU))
    if core_prompt in output:
        native.send(['n'])
        output += native.wait(BASIN_MENU)
    attractors = basin_attractors(output)
    clustering=re.search(r'Criterion for clustering:\s*Interval\s*<\s*([^\r\n]+)',output)
    labels = ('The number of unassigned grids:', 'The number of grids travelled to box boundary:', 'The number of interbasin grids:')
    counts = {}
    for key, label in zip(('unassigned','boxBoundary','interbasin'), labels):
        match = re.search(re.escape(label)+r'\s*(\d+)', output)
        require(match, 'Native basin count is missing: '+label)
        counts[key] = int(match[1])
    native.send(['-5', 'a'])
    output = native.wait(BASIN_MENU)
    require('basin.cub has been outputted' in output, 'Multiwfn did not report a completed discrete basin export.')
    native.send(['-10'])
    native.wait(MAIN_MENU)
    finish(session, native)
    file = work / 'basin.cub'
    require(file.is_file() and not file.is_symlink(), 'Missing owned basin.cub')
    raw = read_scalar_cube(file, memory_budget, allow_atomless=True, enforce_budget=True)
    index_grid, offset = basin_index_geometry(reference, raw, periodic)
    values = raw['values']
    label_counts = Counter()
    for n in range(0, values.size, 65536):
        session.current()
        ids, qty = np.unique(values[n:n+65536], return_counts=True)
        require(all(value == int(value) for value in ids), 'Basin CUBE contains non-discrete values.')
        label_counts.update({int(i):int(c) for i,c in zip(ids,qty)})
    known = {row['id'] for row in attractors}
    require(all(i <= 0 or i in known for i in label_counts), 'Basin CUBE contains an unidentified positive native label.')
    artifact = cube_export_file(file.name, file, raw['revision'])
    notices = ['Native periodic label array follows reference order; the unmodified raw CUBE header may report a one-step shift.'] if periodic else [
        'The native isolated label cube excludes the outermost reference grid layer. Unclassified nodes are not assigned to a basin.']
    details=dict(menu=17, partitionFunction=partition, periodicity=periodicity, coreReconstruction=False)
    details.update({key:value for key,value in merge.items() if value is not None})
    if clustering:
        details['nativeMergeCriterion']=clustering[1].strip()
    evidence = provenance(session, details,
                          work, [file.name], notices)
    return dict(kind='basins', stamp=stamp, artifacts=[artifact], attractors=attractors, referenceGrid=reference,
                indexGrid=index_grid, indexOffset=offset, nativeCounts=counts,
                labelCounts=[dict(id=i, count=count) for i,count in sorted(label_counts.items())], provenance=evidence,
                nativeExitCode=0)


def critical_points(text, atom_count):
    header = re.compile(r'^\s*-+\s+CP\s+(\d+),\s+Type\s*\(3,([+-]\d)\)\s*-+', re.M)
    parts = header.split(text)
    result = []
    for i in range(1,len(parts),3):
        raw_id, raw_type, body = parts[i:i+3]
        pos = re.search(rf'^\s*Position \(Bohr\):\s+({NUMBER})\s+({NUMBER})\s+({NUMBER})\s*$',body,re.M)
        rho = re.search(rf'^\s*Density of all electrons:\s+({NUMBER})\s*$',body,re.M)
        lap = re.search(rf'^\s*Laplacian of electron density:\s+({NUMBER})\s*$',body,re.M)
        require(pos and rho and lap and raw_type in POINT_TYPES, 'Native CP properties are incomplete.')
        point = dict(id=int(raw_id), type=POINT_TYPES[raw_type], positionBohr=list(map(number,pos.groups())),
                     rho=number(rho[1]), laplacian=number(lap[1]))
        ellipticity = re.search(rf'^\s*Ellipticity of electron density:\s+({NUMBER})\s*$',body,re.M)
        if ellipticity:
            point['ellipticity']=number(ellipticity[1])
        atom = re.search(r'Corresponding nucleus:\s*(\d+)\(',body)
        if atom:
            index=int(atom[1])
            require(point['type']=='nuclear' and 1<=index<=atom_count, 'Invalid native nucleus match.')
            point['atomIndex']=index
        result.append(point)
    require(len({row['id'] for row in result})==len(result), 'Duplicated native CP identity.')
    return result


def exported_positions(text):
    rows = iter(line.strip() for line in text.splitlines() if line.strip())
    count = int(next(rows))
    result = {}
    for _ in range(count):
        match = re.fullmatch(r'Path index:\s*(\d+)', next(rows))
        require(match, 'Invalid native path-coordinate header.')
        path_id = int(match[1]); points = int(next(rows))
        require(points > 0 and path_id not in result, 'Invalid native path point count or identity.')
        positions = [list(map(number,next(rows).split())) for _ in range(points)]
        require(all(len(position)==3 for position in positions), 'Invalid native path coordinates.')
        result[path_id] = positions
    require(next(rows,None) is None,'Unexpected native path-coordinate records.')
    return result


def path_endpoints(summary):
    rows = re.finditer(r'#\s*(\d+)\s+CP:\s*(\d+)\s*\(3,[+-]\d\)\s*--->\s*(?:CP:\s*(\d+)\s*\(3,[+-]\d\)|[^\r\n]*?)\s+Length:',summary)
    return {int(row[1]):(int(row[2]),int(row[3]) if row[3] else None) for row in rows}


def path_values(native, work, path_id, physical_function, positions):
    native.send([path_id, physical_function, '5', '0'])
    output = native.wait(PATH_SELECTOR)
    require('data has been outputted to pathvalue.txt' in output, 'Native path sampling did not produce a fresh property table.')
    filename = work/'pathvalue.txt'
    text = file_text(work, filename.name)
    preserved = work/f'path-{path_id}-function-{physical_function}.txt'
    filename.rename(preserved)
    table = [line.split() for line in text.splitlines() if line.strip()]
    require(len(table) == len(positions),'Native sample and path coordinate counts differ.')
    values = []
    for index,(row,position) in enumerate(zip(table,positions),1):
        require(len(row)==6 and row[0]==str(index) and math.dist(list(map(number,row[1:4])),position)<2e-8,
                'Native sample coordinate differs from its path node.')
        values.append(number(row[-1]))
    return values,preserved.name


def analyze_topology(session, request):
    stamp = check_stamp(session, request)
    require(session.source['kind']=='grid-wavefunction', 'Topology requires an owned wavefunction.')
    work = Path(tempfile.mkdtemp(prefix='grid-topology-',dir=session.root))
    wave = inspect_wavefunction(session.source_path)
    require(wave['sourceSha256']==session.source['sourceRevision'], 'Owned topology wavefunction changed.')
    count = len(wave['atoms'])
    seeds = request.get('atomIndices')
    require(seeds is None or isinstance(seeds,list) and seeds and len(set(seeds))==len(seeds)
            and all(type(i) is int and 1<=i<=count for i in seeds),'Topology atom seeds must be unique wavefunction atom indices.')
    step = request.get('pathPitchBohr', .03)
    require(type(step) in (int,float) and math.isfinite(step) and step>0,'Native path step must be finite and positive.')
    source = work/('source.fchk' if wave['format']=='fchk' else 'source.molden')
    shutil.copyfile(session.source_path,source)
    require(sha256_file(source)==session.source['sourceRevision'], 'Staged topology wavefunction changed.')
    native, startup = start(session,source,work)
    require('Vertex 1 of the cell' not in startup,'This native electron-density topology route has been verified for isolated wavefunctions.')
    native.send(['2'])
    native.wait(TOPOLOGY_MENU)
    native.send(['-2', '2', f'{step:.16g}', '0'])
    native.wait(TOPOLOGY_MENU)
    if seeds is None:
        for choice in (['2', '3'] if count>1 else ['2']):
            native.send([choice])
            native.wait(TOPOLOGY_MENU)
    else:
        for atoms in [(i,) for i in seeds] + list(combinations(seeds,2)):
            session.current()
            native.send(['1','2',','.join(map(str,atoms)),'0'])
            native.wait(TOPOLOGY_MENU)
    native.send(['0'])
    summary = native.wait(TOPOLOGY_MENU)
    generated = re.search(r'\(3,-3\):\s*(\d+),\s+\(3,-1\):\s*(\d+),\s+\(3,\+1\):\s*(\d+),\s+\(3,\+3\):\s*(\d+)',summary)
    artifact_names = []
    points = []
    if generated:
        native.send(['7','-1'])
        native.wait(TOPOLOGY_MENU)
        artifact_names.append('CPprop.txt')
        points = critical_points(file_text(work,'CPprop.txt'),count)
        require(len(points)==sum(map(int,generated.groups())), 'Native CP counts and property inventory differ.')
    else:
        require('No CP' in summary or 'No critical point' in summary, 'The native topology summary was not recognized.')
    paths = []
    if any(point['type']=='bond' for point in points):
        native.send(['8'])
        generated_paths=native.wait(TOPOLOGY_MENU)
        found=re.search(r'Totally found\s+(\d+) new paths',generated_paths)
        require(found is not None,'Multiwfn did not report the generated paths.')
        if int(found[1]):
            native.send(['-5'])
            native.wait(PATH_MENU)
            native.send(['1'])
            ends=path_endpoints(native.wait(PATH_MENU))
            native.send(['4'])
            native.wait(PATH_MENU)
            coordinates=exported_positions(file_text(work,'paths.txt'))
            artifact_names.append('paths.txt')
            require(set(ends)==set(coordinates) and len(ends)==int(found[1]), 'Native path endpoints and coordinate inventory differ.')
            point_ids={point['id'] for point in points}
            native.send(['7'])
            native.wait(PATH_SELECTOR)
            for path_id, positions in coordinates.items():
                session.current()
                first,last=ends[path_id]
                require(first in point_ids and (last is None or last in point_ids),'Path endpoints reference an unknown CP.')
                rho,file1=path_values(native,work,path_id,'1',positions)
                lap,file2=path_values(native,work,path_id,'3',positions)
                artifact_names.extend((file1,file2))
                samples=[]
                distance=0.
                for index,position in enumerate(positions):
                    if index:
                        distance+=math.dist(positions[index-1],position)
                    samples.append(dict(positionBohr=position,distanceBohr=distance,rho=rho[index],laplacian=lap[index]))
                paths.append(dict(id=path_id,fromPointId=first,toPointId=last,lengthBohr=distance,samples=samples))
            native.send(['q'])
            native.wait(PATH_MENU)
            native.send(['0'])
            native.wait(TOPOLOGY_MENU)
    native.send(['-10'])
    native.wait(MAIN_MENU)
    finish(session,native)
    notices = ['Search reports the CPs recovered from the stated native seeds, without asserting topology completeness.']
    warning=re.search(r'^\s*Poincare-Hopf verification:([^\n]+)', summary,re.M)
    if warning:
        notices.append('Native Poincare-Hopf verification: '+warning[1].strip())
    evidence=provenance(session, dict(menu=2,sourceFormat=wave['format'],pathPitchBohr=step,seedSearch='selected-atoms-and-pairs' if seeds is not None else 'all-atoms-and-pairs',
                                      atomIndices=seeds or []),work,artifact_names,notices)
    return dict(kind='topology',stamp=stamp,criticalPoints=points,paths=paths,pathPitchBohr=step,provenance=evidence)
