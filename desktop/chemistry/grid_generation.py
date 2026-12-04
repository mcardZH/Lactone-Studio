"""Multiwfn spatial fields with a private source, work directory and process."""
from collections import deque
import math
from pathlib import Path
import re
import shutil
import tempfile
import threading

from analysis_result_wire import cube_export_file, sha256_file
from multiwfn_progress import report_progress
from multiwfn_resources import _override, _values, require_native_binary_grant, resolve_resources
from surface_analysis import NativeSurfaceProcess, SurfaceError, NUMBER, number as parse_number
from wavefunction_analysis import SYMBOLS


MAIN5 = frozenset(range(1, 26)) | {44, 100}
MAIN5_OUTPUT = dict(zip([*range(1, 26), 44, 100], (
    'density.cub', 'gradient.cub', 'laplacian.cub', 'MOvalue.cub', 'spindensity.cub', 'K(r).cub', 'G(r).cub',
    'nucleiesp.cub', 'ELF.cub', 'LOL.cub', 'infoentro.cub', 'totesp.cub', 'RDG.cub', 'RDGprodens.cub',
    'signlambda2rho.cub', 'signlambda2rhoprodens.cub', 'fermihole.cub', 'avglocion.cub', 'srcfunc.cub',
    'EDR.cub', 'EDRDmax.cub', 'Delta_g.cub', 'griddata.cub', 'IRI.cub', 'vdWpot.cub', 'orbdens.cub', 'userfunc.cub',
)))
STRUCTURE_FUNCTIONS = {8, 14, 16, 22, 25}
OUTPUT_NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.+()-]*\.cub(?:e)?$', re.I)
ATTACHMENT_NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.+()-]*$')
RESERVED_NAME = re.compile(r'^(?:source(?:\.|$)|reference\.cub$|points\.txt$|point-values\.txt$|'
                           r'menu-input\.txt$|native-.+|settings\.ini$|atomwfn$|(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$))', re.I)
REVISION = re.compile(r'[a-f0-9]{64}$')
ATOM_WFN_NAME = re.compile(r'([A-Z][a-z]?)\.wfn$')
DOMAIN_PREDICATE = re.compile(r'[<>](' + NUMBER + r')$', re.ASCII)
ORB = re.compile(r'(?:[1-9]\d*|h(?:-\d+)?|l(?:\+\d+)?)$', re.I)
ORB_INDEX_LIST = re.compile(r'[1-9]\d*(?:-[1-9]\d*)?(?:\s*,\s*[1-9]\d*(?:-[1-9]\d*)?)*$')
ORB_CUBE = re.compile(r'orb(\d{6})\.cub$', re.I)
CUSTOM_ANSWER = re.compile(r'(?:[0-9eEdDhHlL.,+ \-]*|[ynqrcxzsbaftpmu])$', re.I)
SETTINGS = {'referenceBohr': 'refxyz', 'sourceMode': 'srcfuncmode',
            'probeAtomicNumber': 'ivdwprobe', 'userFunction': 'iuserfunc'}
POINT_MODE = ['100', 'points.txt', 'point-values.txt']
ATOM_HEADER = ['5', '8', '4', '2,2,2', '2', '0']


def expect(condition, message):
    if not condition:
        raise SurfaceError('grid-generation', message)


def finite(value):
    return type(value) in (int, float) and math.isfinite(value)


def vector(value):
    return isinstance(value, list) and len(value) == 3 and all(finite(item) for item in value)


def answers(values):
    return ','.join(str(value) for value in values)


def uses_shared_grid(spec):
    return not (spec.get('route') == 'native' and spec.get('recipe') in ('surface-grid', 'free-volume')
                or spec.get('route') == 'custom' and not spec.get('useGrid', True))


def safe_name(value):
    return (isinstance(value, str) and len(value) <= 256 and ATTACHMENT_NAME.fullmatch(value)
            and not value.endswith('.') and not RESERVED_NAME.match(value))


def orbital_intervals(selection):
    ranges = []
    for token in selection.split(','):
        first, _, last = token.strip().partition('-')
        lo, hi = int(first), int(last or first)
        expect(1 <= lo <= hi < 2**31, 'Native orbital indices must be positive ascending integers.')
        ranges.append((lo, hi))
    merged = []
    for lo, hi in sorted(ranges):
        if merged and lo <= merged[-1][1] + 1:
            merged[-1][1] = max(merged[-1][1], hi)
        else:
            merged.append([lo, hi])
    return merged


def select_output_paths(work, spec, expected, attachment_names):
    inputs = {'reference.cub', *(name.lower() for name in attachment_names)}
    paths = {path.name.lower(): path for path in work.iterdir()
             if OUTPUT_NAME.fullmatch(path.name) and path.name.lower() not in inputs and path.is_file()
             and not path.is_symlink() and path.stat().st_size > 0}
    if expected is not None:
        return ([paths[name.lower()] for name in expected if name.lower() in paths],
                [name for name in expected if name.lower() not in paths])
    # Numeric batches may declare very long ranges. Enumerate actual files
    # and retain exact missing ranges without materializing nonexistent names.
    intervals = orbital_intervals(spec['options']['orbitals'])
    observed = {}
    for name, path in paths.items():
        match = ORB_CUBE.fullmatch(name)
        if match:
            index = int(match[1])
            if any(lo <= index <= hi for lo, hi in intervals):
                observed[index] = path
    missing = []
    ordered = sorted(observed)
    for lo, hi in intervals:
        cursor = lo
        for index in ordered:
            if lo <= index <= hi:
                if index > cursor:
                    count = index - cursor
                    missing.append(f'orb{cursor:06}.cub' if count == 1 else f'orb{cursor:06}.cub–orb{index-1:06}.cub')
                cursor = index + 1
        if cursor <= hi:
            missing.append(f'orb{cursor:06}.cub' if cursor == hi else f'orb{cursor:06}.cub–orb{hi:06}.cub')
    return [observed[index] for index in ordered], missing


def custom_answers(spec, attachment_names):
    before, after, outputs = spec.get('beforeGrid'), spec.get('afterGrid'), spec.get('outputs')
    work_files, catalogue_id = spec.get('workFiles', []), spec.get('catalogueId')
    expect(isinstance(outputs, list) and bool(outputs)
           and all(safe_name(row) and OUTPUT_NAME.fullmatch(row) for row in outputs), 'List the expected Cube basenames.')
    expect(isinstance(work_files, list) and all(safe_name(row) for row in work_files), 'List temporary native files as safe working basenames.')
    expect(catalogue_id is None or isinstance(catalogue_id, str) and re.fullmatch(r'[a-z0-9][a-z0-9-]*', catalogue_id),
           'The custom native route identifier is invalid.')
    files = [*outputs, *work_files, *attachment_names]
    expect(len({row.lower() for row in files}) == len(files), 'Inputs, outputs and temporary native names must be distinct.')
    named = {*files, '@source', '@reference'}
    def allowed(row):
        if not isinstance(row, str) or len(row) > 4096:
            return False
        if row in named or CUSTOM_ANSWER.fullmatch(row):
            return True
        predicate = DOMAIN_PREDICATE.fullmatch(row)
        if predicate:
            return math.isfinite(parse_number(predicate[1]))
        operation, separator, filename = row.partition(' ')
        return separator and operation in ('+', '-', '*', '/') and filename.strip() in named
    expect(isinstance(before, list) and bool(before) and isinstance(after, list)
           and all(allowed(row) for row in before + after), 'Use native menu answers, declared input/output names, @source or @reference.')
    return before, after, outputs


def recipe_attachment_target(entry):
    name, folder = entry['name'], entry.get('folder')
    if folder is None:
        return Path(name)
    atom = ATOM_WFN_NAME.fullmatch(name)
    expect(folder == 'atomwfn' and atom and atom[1] in SYMBOLS[1:], 'Atomic references require a real element.wfn name.')
    # Multiwfn looks up its fixed-width, two-character element name, including
    # the padding space for hydrogen, carbon and other one-letter symbols.
    return Path('atomwfn') / f'{atom[1]:<2}.wfn'


def stage_recipe_attachments(work, root, attachments, check_current):
    for entry in attachments:
        check_current()
        name, revision = entry['name'], entry['sourceRevision']
        location = Path(entry['sourcePath'])
        expect(safe_name(name) and isinstance(revision, str) and REVISION.fullmatch(revision)
               and location.is_file() and not location.is_symlink() and location.resolve().parent.parent == root
               and location.parent.name.startswith('grid-inputs-'), 'A native input must be an owned managed material.')
        target = recipe_attachment_target(entry)
        destination = work / target
        if target.parent != Path('.'):
            destination.parent.mkdir(exist_ok=True)
            expect(not destination.parent.is_symlink(), 'Owned atomwfn directory was replaced.')
        with location.open('rb') as source, destination.open('xb') as output:
            while True:
                check_current()
                content = source.read(1024 * 1024)
                if not content:
                    break
                output.write(content)
        expect(destination.stat().st_size == entry['bytes'] and sha256_file(destination) == revision,
               'The staged native input differs from the selected material.')
        if entry.get('folder') == 'atomwfn':
            with destination.open('rb') as reference:
                reference.readline()
                counts = reference.readline()
                atom = reference.readline().split()
            nuclei = re.search(rb'\b([0-9]+)\s+NUCLEI\b', counts, re.I)
            element = name.removesuffix('.wfn').encode('ascii')
            expect(nuclei and int(nuclei[1]) == 1 and atom and atom[0].lower() == element.lower(),
                   'The WFN must contain one nucleus of the selected atomic reference element.')


def native_recipe_plan(spec, structure_only):
    recipe, options = spec.get('recipe'), spec.get('options') or {}
    if recipe == 'dual-function':
        functions = [options.get('firstFunction'), options.get('secondFunction')]
        expect(all(type(number) is int and number in MAIN5 - {17, 19, 20, 21, 44} for number in functions),
               'Select two real-space functions supported by this native pair route.')
        expect(not structure_only or all(number in STRUCTURE_FUNCTIONS for number in functions),
               'The selected dual-function quantities require a wavefunction.')
        prefix = ['100', '1', answers(functions)]
        for number, slot in zip(functions, ('firstOrbital', 'secondOrbital')):
            if number == 4:
                orbital = options.get(slot)
                expect(type(orbital) is int and 1 <= orbital < 2**31, 'Select one positive native orbital index per orbital function.')
                prefix.append(str(orbital))
        return prefix, ['3', '0', '0', 'q'], {}, ['func1.cub', 'func2.cub']
    if recipe == 'surface-grid':
        expect(not structure_only, 'The native electron-density surface requires a wavefunction.')
        isovalue, spacing = options.get('isovalue'), options.get('spacingBohr')
        mapping = options.get('mapping')
        expect(finite(isovalue) and isovalue > 0 and finite(spacing) and spacing > 0,
               'A native surface requires positive finite density and Bohr spacing.')
        expect(mapping in ('none', 'esp', 'alie'), 'Choose a supported positive-density surface mapping.')
        prefix = ['12', '1', '1', str(isovalue), '3', str(spacing)]
        if mapping == 'none':
            return prefix + ['6', '-2', '-1', '-1', 'q'], [], {}, ['surf.cub']
        return prefix + ['2', '1' if mapping == 'esp' else '2', '0', '-2', '13', '-1', '-1', 'q'], [], {}, ['surf.cub', 'mapfunc.cub']
    if recipe == 'ow-fukui':
        delta = options.get('deltaHartree')
        expect(not structure_only and finite(delta) and delta > 0, 'Orbital-weighted Fukui needs a wavefunction and positive delta in Hartree.')
        return ['22', '4', str(delta), '7'], ['5', '6', '7', '8', '0', '0', 'q'], {}, ['OW_f+.cub', 'OW_f-.cub', 'OW_f0.cub', 'OW_DD.cub']
    if recipe == 'free-volume':
        origin, lengths = options.get('originAngstrom'), options.get('lengthsAngstrom')
        spacing, scale = options.get('spacingAngstrom'), options.get('radiusScale', 1.0)
        smooth, closed = options.get('smooth', True), options.get('closeBoundary', True)
        expect(vector(origin) and vector(lengths) and finite(spacing) and spacing > 0
               and all(length / spacing >= 1.5 for length in lengths)
               and finite(scale) and scale > 0 and type(smooth) is bool and type(closed) is bool,
               'Free-volume grids need finite origin, two or more native nodes per direction and positive radius scaling.')
        prefix, outputs = ['300', '1', '6', str(scale)], ['free_prim.cub']
        if not smooth:
            prefix += ['3']
        if not closed:
            prefix += ['5']
        prefix += ['1', answers(origin), answers(lengths), str(spacing), '2']
        if smooth:
            prefix += ['4']
            outputs.append('free_smooth.cub')
        return prefix + ['0', '0', '0', 'q'], [], {}, outputs
    expect(recipe == 'vdw-components', 'Unknown native Cube recipe.')
    probe = options.get('probeAtomicNumber')
    expect(type(probe) is int and 1 <= probe <= 103, 'Select a Multiwfn probe element in 1–103.')
    return ['20', '6'], ['4', '5', '6', '0', '0', 'q'], {'probeAtomicNumber': probe}, ['repul.cub', 'disp.cub', 'vdW.cub']


def build_plan(spec, grid, structure_only, attachment_names=()):
    route = spec.get('route')
    options = spec.get('options') or {}
    settings = {}
    expected = None
    if route == 'main5':
        number = spec.get('function')
        expect(type(number) is int and number in MAIN5, 'Unsupported main-5 function.')
        expect(not structure_only or number in STRUCTURE_FUNCTIONS, 'This function requires a wavefunction.')
        prefix, suffix = ['5', str(number)], ['2', '0', 'q']
        expected = [MAIN5_OUTPUT[number]]
        if number in (4, 44):
            orbital = options.get('orbital', '')
            expect(isinstance(orbital, str) and ORB.fullmatch(orbital), 'Provide a native orbital index or HOMO/LUMO expression.')
            prefix += [orbital.lower()]
        if number == 20:
            length = options.get('lengthBohr')
            expect(finite(length) and length > 0, 'EDR requires a positive length scale in Bohr.')
            prefix += [str(float(length))]
        if number == 21:
            expansion = options.get('edrExpansion')
            if expansion is None:
                prefix += ['2']
            else:
                expect(vector(expansion) and type(expansion[0]) is int and min(expansion) > 0, 'D(r) requires valid EDR exponent expansion parameters.')
                prefix += ['1', answers(expansion)]
        if number in (17, 19):
            point = options.get('referenceBohr', [0, 0, 0])
            expect(vector(point), 'The reference point needs three finite Bohr coordinates.')
            settings['referenceBohr'] = answers(point)
        if number == 19:
            mode = options.get('sourceMode', 1)
            expect(type(mode) is int and mode in (1, 2), 'Source function mode must be 1 or 2.')
            settings['sourceMode'] = mode
        if number == 25:
            probe = options.get('probeAtomicNumber', 6)
            expect(type(probe) is int and 1 <= probe <= 103, 'Select a Multiwfn probe element in 1–103.')
            settings['probeAtomicNumber'] = probe
        if number == 100:
            user_function = options.get('userFunction')
            expect(type(user_function) is int and -(2**31) <= user_function < 2**31, 'Choose a valid native iuserfunc index.')
            settings['userFunction'] = user_function
    elif route == 'interaction':
        number = spec.get('function')
        expect(type(number) is int and number in (1, 2, 4, 5, 10, -10, 11), 'Unsupported native interaction grid profile.')
        expect(not structure_only or number in (2, 10, -10), 'This interaction profile requires a wavefunction.')
        prefix, suffix = ['20', str(number)], ['3', '0', '0', 'q']
        expected = ['func1.cub', 'func2.cub']
        if number in (10, -10, 11):
            fragments = options.get('fragments')
            expect(isinstance(fragments, list) and len(fragments) >= 2 and
                   all(isinstance(fragment, list) and bool(fragment) and
                       all(type(index) is int and 1 <= index < 2**31 for index in fragment)
                       for fragment in fragments), 'Provide at least two nonempty native atom-index lists.')
            indices = [index for fragment in fragments for index in fragment]
            expect(len(indices) == len(set(indices)), 'An atom may appear in only one IGM fragment.')
            prefix += [str(len(fragments)), *(answers(fragment) for fragment in fragments)]
            if number != 11 and not structure_only:
                prefix += ['2']  # Promolecular signed density matches the IGM/mIGM definition.
            expected = ['sl2r.cub', 'dg_inter.cub', 'dg_intra.cub', 'dg.cub']
    elif route == 'orbitals':
        orbital_list = options.get('orbitals')
        output = options.get('output', 'separate')
        expect(not structure_only and isinstance(orbital_list, str)
               and output in ('separate', 'combined'), 'Provide the native list of orbital indices or ranges.')
        orbital_list = orbital_list.strip().lower()
        symbolic = bool(re.search(r'[hl]', orbital_list))
        expect(bool(ORB.fullmatch(orbital_list) if symbolic else ORB_INDEX_LIST.fullmatch(orbital_list)),
               'Provide numerical indices/ranges or one native HOMO/LUMO expression.')
        expect(not symbolic or output == 'separate', 'A single HOMO/LUMO label is exported directly. Use explicit indices for an interleaved MO Cube.')
        prefix = ['200', '3', orbital_list]
        suffix = ['0', 'q'] if symbolic else ['2' if output == 'combined' else '1', '0', 'q']
        if not symbolic:
            orbital_intervals(orbital_list)
        else:
            expected = [orbital_list + '.cub']
        if output == 'combined':
            expected = ['orbital.cub']
    elif route == 'native':
        prefix, suffix, settings, expected = native_recipe_plan(spec, structure_only)
        if not uses_shared_grid(spec):
            return prefix, settings, expected
    else:
        expect(route == 'custom', 'Unknown Cube generation route.')
        prefix, suffix, expected = custom_answers(spec, attachment_names)
        if not spec.get('useGrid', True):
            return prefix + suffix + ['q'], settings, expected

    mode = grid.get('mode')
    if mode in ('low', 'medium', 'high'):
        grid_input = [str({'low': 1, 'medium': 2, 'high': 3}[mode])]
    elif mode == 'spacing':
        spacing = grid.get('spacingBohr')
        expect(finite(spacing) and spacing > 0, 'Grid spacing must be positive and finite.')
        grid_input = ['4', f'{float(spacing):.17f}']
    elif mode == 'dimensions':
        dims = grid.get('dimensions')
        expect(vector(dims) and all(type(value) is int and 1 <= value < 2**31 for value in dims),
               'Three positive native grid counts are required.')
        grid_input = ['4', answers(dims)]
    elif mode == 'box':
        origin, spacing, dims = grid.get('originBohr'), grid.get('spacingBohr'), grid.get('dimensions')
        expect(vector(origin) and vector(spacing) and all(value > 0 for value in spacing)
               and vector(dims) and all(type(value) is int and 1 <= value < 2**31 for value in dims),
               'An explicit native box needs three Bohr origin coordinates, three positive steps and three positive integer counts.')
        grid_input = ['5', answers(origin), answers(spacing), answers(dims)]
    elif mode == 'reference':
        if grid.get('pointMode'):
            expect(route == 'main5', 'This native module cannot reuse this affine grid. Choose a main-5 field or an axis-aligned grid.')
            return ATOM_HEADER + prefix + POINT_MODE + ['q'], settings, ['affine.cub']
        grid_input = ['8', 'reference.cub']
    else:
        expect(mode == 'periodic-cell', 'Unknown native grid mode.')
        origin, spacing = grid.get('originBohr', [0, 0, 0]), grid.get('spacingBohr')
        expect(vector(origin) and finite(spacing) and spacing > 0, 'Periodic cells need a finite origin and positive native spacing.')
        grid_input = ['9', answers(origin), '0,0,0', f'{float(spacing):.17f}']
    return prefix + grid_input + suffix + (['q'] if route == 'custom' else []), settings, expected


def reference_header(grid):
    origin, axes, dims = grid.get('origin'), grid.get('axes'), grid.get('dimensions')
    unit = grid.get('coordinateUnit')
    expect(unit in ('bohr', 'angstrom') and vector(origin) and isinstance(axes, list) and len(axes) == 3
           and all(vector(axis) for axis in axes) and vector(dims) and
           all(type(value) is int and 1 <= value < 2**31 for value in dims), 'Invalid reference Cube grid.')
    factor = 1 / 0.529177210903 if unit == 'angstrom' else 1
    lines = ['ES Grid geometry reference', 'Coordinates in Bohr', '1 ' + ' '.join(f'{x * factor:.17g}' for x in origin)]
    lines += [str(n) + ' ' + ' '.join(f'{x * factor:.17g}' for x in axis) for n, axis in zip(dims, axes)]
    lines.append('1 1.0 0.0 0.0 0.0')
    return '\n'.join(lines) + '\n'


def affine_points(grid):
    factor = 1 / 0.529177210903 if grid['coordinateUnit'] == 'angstrom' else 1
    origin = [value * factor for value in grid['origin']]
    axes = [[value * factor for value in axis] for axis in grid['axes']]
    nx, ny, nz = grid['dimensions']
    for i in range(nx):
        for j in range(ny):
            for k in range(nz):
                yield [origin[axis] + i * axes[0][axis] + j * axes[1][axis] + k * axes[2][axis] for axis in range(3)]


def write_point_input(work, grid, check_current):
    with (work / 'points.txt').open('x', encoding='ascii') as stream:
        stream.write(str(math.prod(grid['dimensions'])) + '\n')
        for index, point in enumerate(affine_points(grid)):
            if index % 4096 == 0:
                check_current()
            stream.write(' '.join(f'{coord:.17g}' for coord in point) + '\n')


def write_affine_cube(work, grid, check_current):
    # The native 2x2x2 pass supplies the true atoms/effective nuclear charges.
    # The point evaluator supplies values in exactly the requested sample order.
    with (work / 'nucleiesp.cub').open(encoding='ascii') as atoms:
        lines = [atoms.readline() for _ in range(6)]
        atom_row = lines[2].split()
        expect(atom_row and atom_row[0].isdigit(), 'The native Cube atom header is absent.')
        atom_count = int(atom_row[0])
        atom_lines = [atoms.readline() for _ in range(atom_count)]
        expect(all(line.strip() for line in atom_lines), 'The native Cube atom header is incomplete.')
    factor = 1 / 0.529177210903 if grid['coordinateUnit'] == 'angstrom' else 1
    origin = ' '.join(f'{coord * factor:.16E}' for coord in grid['origin'])
    with (work / 'point-values.txt').open(encoding='ascii') as values, (work / 'affine.cub').open('x', encoding='ascii') as cube:
        count = math.prod(grid['dimensions'])
        expect(values.readline().strip() == str(count), 'The native point count differs from the grid.')
        cube.write('Sampled by Multiwfn at explicit Bohr points\nES affine grid CUBE encoding\n')
        cube.write(f'{atom_count} {origin}\n')
        for dimension, axis in zip(grid['dimensions'], grid['axes']):
            cube.write(str(dimension) + ' ' + ' '.join(f'{coord * factor:.16E}' for coord in axis) + '\n')
        cube.writelines(atom_lines)
        nz = grid['dimensions'][2]
        for index, point in enumerate(affine_points(grid)):
            if index % 4096 == 0:
                check_current()
            row = values.readline().replace('D', 'E').split()
            expect(len(row) == 4, 'The native point value table is incomplete.')
            coordinates = [float(item) for item in row[:3]]
            expect(all(math.isclose(actual, expected, abs_tol=5.1e-8, rel_tol=0) for actual, expected in zip(coordinates, point)) and
                   math.isfinite(float(row[3])), 'Native point coordinates or values are invalid.')
            cube.write(' ' + row[3])
            if (index + 1) % nz == 0 or (index % nz + 1) % 6 == 0:
                cube.write('\n')
        expect(not values.readline().strip(), 'The native point table contains unexpected trailing data.')


class GridGenerationSession:
    family = 'grid'

    def __init__(self, request):
        self.session_id = request['sessionId']
        self.source = request['source']
        self.context = self.source['context']
        self.root = Path(request['workspacePath']).resolve()
        self.executable = Path(request['executable']).resolve()
        self.native = None
        self.closed = False
        self.epoch = 0
        self.cancelled = threading.Event()
        self.lock = threading.RLock()
        self.progress_callback = None
        self.last_backend = None
        self.resources = None
        self.apply_resources(request.get('resources') or {})
        if self.source['kind'] in ('grid-wavefunction', 'grid-basin-cube'):
            self.source_path = Path(self.source['sourcePath'])
            expect(sha256_file(self.source_path) == self.source['sourceRevision'], 'Wavefunction snapshot revision changed.')
        else:
            self.source_path = self.root / 'source.xyz'
            atoms = self.source['atoms']
            expect(atoms and all(atom['element'] in SYMBOLS[1:] and vector(atom['position']) for atom in atoms),
                   'Structure snapshot has invalid elements or positions.')
            cell = self.source.get('cell')
            comment = 'ES structure snapshot in angstrom'
            if cell:
                vectors, pbc = cell.get('vectors'), cell.get('pbc')
                expect(isinstance(vectors, list) and len(vectors) == 3 and all(vector(v) for v in vectors) and
                       isinstance(pbc, list) and len(pbc) == 3 and all(type(axis) is bool for axis in pbc) and any(pbc),
                       'The periodic structure snapshot needs finite cell vectors and three explicit boundary flags.')
                a, b, c = vectors
                determinant = sum(a[i] * (b[(i+1)%3] * c[(i+2)%3] - b[(i+2)%3] * c[(i+1)%3]) for i in range(3))
                expect(math.isfinite(determinant) and abs(determinant) > 0, 'The periodic structure cell is singular.')
                lattice = ' '.join(f'{value:.17g}' for axis in vectors for value in axis)
                boundary = ' '.join('T' if axis else 'F' for axis in pbc)
                comment = f'Lattice="{lattice}" Properties=species:S:1:pos:R:3 pbc="{boundary}"'
            rows = [str(len(atoms)), comment]
            rows += [atom['element'] + ' ' + ' '.join(f'{coord:.17g}' for coord in atom['position']) for atom in atoms]
            self.source_path.write_text('\n'.join(rows) + '\n', encoding='ascii')

    def apply_resources(self, grant):
        resources, settings = resolve_resources(self.executable, grant.get('threads'), grant.get('memoryBudgetBytes'))
        require_native_binary_grant(resources, grant)
        expect(resources['settingsRevision'] == grant.get('settingsRevision', resources['settingsRevision']),
               'Multiwfn settings changed after resource planning.')
        if self.resources is not None:
            require_native_binary_grant(resources, self.resources)
        self.resources, self.settings = resources, settings

    def capabilities(self):
        return dict(sessionId=self.session_id, family=self.family, context=self.context, capabilities=[],
                    retainedMemoryBytes=self.retained_memory_bytes())

    def retained_memory_bytes(self):
        from surface_analysis import retained_size
        return retained_size(self.source)

    def evidence(self):
        return dict(backend=self.last_backend)

    def analyze_basins(self, request):
        from grid_native_analysis import analyze_basins
        return analyze_basins(self, request)

    def analyze_topology(self, request):
        from grid_native_analysis import analyze_topology
        return analyze_topology(self, request)

    def current(self):
        expect(not self.closed and not self.cancelled.is_set(), 'Grid generation was cancelled.')

    def generate(self, request):
        stamp, spec, grid = request['stamp'], request['function'], request['grid']
        expect(all(stamp.get(key) == value for key, value in self.context.items()), 'Grid generation source identity changed.')
        self.current()
        cell = self.source.get('cell')
        shared_grid = uses_shared_grid(spec)
        if cell and grid['mode'] == 'periodic-cell' and 'originBohr' not in grid and shared_grid:
            origin = cell.get('origin') or [0, 0, 0]
            expect(vector(origin), 'The periodic cell origin is invalid.')
            grid = {**grid, 'originBohr': [value / 0.529177210903 for value in origin]}
        if grid['mode'] == 'reference' and shared_grid:
            header = reference_header(grid['geometry'])
            axes = grid['geometry']['axes']
            factor = 1 / 0.529177210903 if grid['geometry']['coordinateUnit'] == 'angstrom' else 1
            # Option 8 takes the diagonal and prints at most six decimals.
            # A finer or rotated grid needs the native point evaluator.
            non_diagonal = any(axes[i][j] != 0 for i in range(3) for j in range(3) if i != j)
            fine_axis = any(abs(value * factor - round(value * factor, 6)) > 1e-10
                            for value in grid['geometry']['origin'] + [axes[i][i] for i in range(3)])
            if non_diagonal or fine_axis or any(axes[i][i] <= 0 for i in range(3)):
                grid = {**grid, 'pointMode': True}
        attachments = request.get('attachments') or []
        expect(not attachments or spec['route'] == 'custom', 'Only custom native recipes support additional materials.')
        attachment_names = [entry['name'] for entry in attachments if entry.get('folder') is None]
        expect(len({str(recipe_attachment_target(entry)).lower() for entry in attachments}) == len(attachments),
               'Duplicate native material names.')
        plan, options, expected = build_plan(spec, grid, self.source['kind'] == 'grid-structure', attachment_names)
        expect(not any(row.rstrip().endswith('@reference') for row in plan) or (grid['mode'] == 'reference' and shared_grid and not grid.get('pointMode')),
               '@reference requires a selected axis-aligned reference Cube.')
        settings = self.settings
        settings = _override(settings, 'iaddprefix', 0)
        for name, value in options.items():
            settings = _override(settings, SETTINGS[name], value)
        if cell:
            settings = _override(settings, 'ifdoPBCxyz', answers([int(axis) for axis in cell['pbc']]))
        work = Path(tempfile.mkdtemp(prefix='grid-', dir=self.root))
        extension = self.source_path.suffix.lower()
        if self.source['kind'] == 'grid-wavefunction':
            with self.source_path.open('rb') as stream:
                header_bytes = stream.read(4096).removeprefix(b'\xef\xbb\xbf').lstrip().lower()
            if header_bytes.startswith(b'[molden format]'):
                extension = '.molden'
            elif self.source.get('sourceName', '').lower().endswith(('.fch', '.fchk', '.wfn', '.wfx', '.mwfn')):
                extension = Path(self.source['sourceName']).suffix.lower()
            expect(extension in ('.molden', '.fch', '.fchk', '.wfn', '.wfx', '.mwfn'), 'Unsupported native wavefunction format.')
        source = work / ('source' + extension)
        shutil.copyfile(self.source_path, source)
        if self.source['kind'] == 'grid-wavefunction':
            expect(sha256_file(source) == self.source['sourceRevision'], 'Owned wavefunction snapshot changed.')
        if grid['mode'] == 'reference' and shared_grid:
            if grid.get('pointMode'):
                write_point_input(work, grid['geometry'], self.current)
            else:
                (work / 'reference.cub').write_text(header, encoding='ascii')
        if attachments:
            stage_recipe_attachments(work, self.root, attachments, self.current)
        plan = [row.replace('@source', source.name).replace('@reference', 'reference.cub') for row in plan]
        native = NativeSurfaceProcess(self.executable, source, work, self.resources, settings, self.progress_callback)
        with self.lock:
            self.current()
            self.native = native
        start = native.start()
        periodic = 'Vertex 1 of the cell' in start
        if grid['mode'] == 'periodic-cell' and shared_grid or cell:
            expect(periodic, 'The native source did not report a periodic cell.')
        if periodic and grid['mode'] in ('dimensions', 'box') and shared_grid:
            raise SurfaceError('grid-generation', 'Multiwfn periodic grids use native spacing. Choose spacing or an existing reference grid.')
        self.last_backend = native.backend
        native.send(plan)
        process = native.process
        process.stdin.close()
        tail = deque(maxlen=40)
        while True:
            line = native.queue.get()
            if line is None:
                break
            tail.append(line)
        code = process.wait()
        self.current()
        if grid.get('pointMode') and code == 0:
            write_affine_cube(work, grid['geometry'], self.current)
        paths, missing = select_output_paths(work, spec, expected, attachment_names)
        expect(paths, f'Multiwfn did not produce safe nonempty Cube outputs (exit {code}): ' + ', '.join(missing)
               + '\n' + ''.join(tail)[-2000:])
        report_progress(self.progress_callback, 'parse', stageId='grid-output')
        artifacts = []
        for path in paths:
            self.current()
            try:
                if not path.is_file() or path.is_symlink() or path.stat().st_size < 1:
                    missing.append(path.name)
                    continue
                artifacts.append(cube_export_file(path.name, path, sha256_file(path)))
            except OSError:
                missing.append(path.name)
        expect(artifacts, 'No declared native Cube could be read: ' + ', '.join(missing))
        parameters = dict(route=spec['route'], menu=' → '.join(plan), gridMode=grid['mode'] if shared_grid else 'native-options',
                          threads=native.backend['threads'], settingsRevision=self.resources['settingsRevision'])
        if 'function' in spec:
            parameters['nativeFunction'] = spec['function']
        if 'recipe' in spec:
            parameters['nativeRecipe'] = spec['recipe']
        if spec.get('catalogueId'):
            parameters['catalogueId'] = spec['catalogueId']
        for key, value in (spec.get('options') or {}).items():
            if value is not None:
                parameters[key] = ';'.join(answers(fragment) for fragment in value) if key == 'fragments' else value
        for key in ('RDG_maxrho', 'RDGprodens_maxrho', 'IRI_rhocut', 'IGMvdwscl', 'atomdenscut', 'expcutoff', 'uservar', 'ispecial'):
            configured = _values(settings.removeprefix(b'\xef\xbb\xbf'), key)
            if len(configured) == 1 and re.fullmatch(NUMBER.encode(), configured[0]):
                parameters[key] = parse_number(configured[0].decode('ascii'))
        if shared_grid:
            parameters.update({key: grid[key] for key in ('dimensions', 'spacingBohr', 'originBohr', 'fieldId') if key in grid})
        if cell:
            parameters.update(cellVectorsAngstrom=[value for axis in cell['vectors'] for value in axis],
                              cellPbc=[int(axis) for axis in cell['pbc']])
        if grid.get('pointMode'):
            parameters['sampling'] = 'native-explicit-points'
        elif grid['mode'] == 'reference' and shared_grid:
            parameters['sampling'] = 'native-reference-cube-grid'
        notices = [line.strip() for line in start.splitlines() if re.search(r'Warning:|EDF|inner-core', line, re.I)]
        if code:
            notices.append(f'Multiwfn exited with code {code}; existing declared outputs are returned for separate read-back.\n' + ''.join(tail)[-1200:])
        if missing:
            notices.append('Missing, empty or unsafe native Cube outputs: ' + ', '.join(missing))
        provenance = dict(backend=native.backend, sourceIds=[self.context['sourceId'], self.source.get('sourceId', self.context['sourceId']),
                                                            *(entry['sourceRevision'] for entry in attachments)],
                          parameters=parameters, rawArtifacts=[dict(role='cube', name=artifact['name']) for artifact in artifacts] +
                              [dict(role='native-input', name=recipe_attachment_target(entry).as_posix(), revision=entry['sourceRevision']) for entry in attachments],
                          notices=notices)
        return dict(stamp=stamp, artifacts=artifacts, provenance=provenance, missingOutputs=missing, nativeExitCode=code)

    def stop_native(self):
        with self.lock:
            if self.native:
                self.native.stop()
                self.native = None

    def cancel(self):
        self.cancelled.set()
        self.epoch += 1
        self.stop_native()

    def close(self):
        self.closed = True
        self.cancel()
