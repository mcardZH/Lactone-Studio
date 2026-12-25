"""Owned deformation runs and a same-potential lane for fingertip gestures."""

import sys

# CPython 3.12 platform queries can wait indefinitely on Windows WMI.
if sys.platform == 'win32':
    sys.modules.setdefault('_wmi', None)

from contextlib import ExitStack, contextmanager
import importlib
import json
import math
import os
from pathlib import Path
from queue import Queue
import stat
import threading
import time
import traceback

from native_stdin import control_blocks, route_native_output
from pes_worker import load_line, json_value, prepare_profile, read_request, resident_protocol, run_on_large_stack


SCHEMA = 'es-fingertip/v1'


class PointerInputWait:
    """Wake the owned Windows pipe reader when the canvas can send its next step."""

    def __init__(self, done):
        self.done = done
        self.wake = threading.Event()
        self.responsive_until = 0.

    def expect_step(self):
        # A held pointer can answer an accepted frame immediately. Outside
        # that short interaction window, use the normal idle pipe wait.
        self.responsive_until = time.monotonic() + .05
        self.wake.set()

    def is_set(self):
        return self.done.is_set()

    def wait(self, idle_seconds):
        if time.monotonic() < self.responsive_until:
            # On the bundled Windows Python, sleep uses a high-resolution timer.
            # The process keeps the existing PeekNamedPipe / bounded CRT read.
            time.sleep(.001)
        else:
            self.wake.wait(idle_seconds)
            self.wake.clear()


class Controls:
    def __init__(self, fd, pending, request, resident=False):
        self.request = request
        self.done = threading.Event()
        self.pointer_wait = PointerInputWait(self.done) if os.name == 'nt' and request['operation'] == 'finger' else None
        self.abort = threading.Event()
        self.stop = threading.Event()
        self.release = threading.Event()
        self.pointer_pending = threading.Event()
        self.steps = Queue()
        self.error = None
        self.resident = resident
        self.thread = threading.Thread(target=self.read, args=(fd, pending), name='fingertip-control', daemon=True)

    def read(self, fd, pending):
        def consume(data):
            while b'\n' in data:
                raw, data = data.split(b'\n', 1)
                packet = load_line(raw)
                if (packet.get('schema') != SCHEMA or any(
                        (key in packet or self.resident and key in self.request) and packet.get(key) != self.request.get(key)
                        for key in ('documentId', 'runId', 'trajectoryId', 'gestureId'))):
                    raise ValueError('Invalid fingertip command identity')
                command = packet.get('command')
                if command == 'stop':
                    drain = packet.get('drain', False)
                    if type(drain) is not bool:
                        raise ValueError('Invalid fingertip drain mode')
                    self.stop.set()
                    self.pointer_pending.clear()
                    if drain and self.request['operation'] == 'finger':
                        self.release.set()
                    else:
                        self.abort.set()
                    self.steps.put(None)
                    continue
                if self.request['operation'] != 'finger' or self.stop.is_set():
                    raise ValueError('Unexpected fingertip command')
                if command == 'pointer-pending':
                    self.pointer_pending.set()
                    continue
                if command != 'step':
                    raise ValueError('Unexpected fingertip command')
                self.pointer_pending.clear()
                self.steps.put(packet['step'])
            return data

        try:
            pending = consume(pending)
            blocks = self.resident_blocks(fd) if self.resident and os.name != 'nt' else control_blocks(fd, self.pointer_wait or self.done)
            for block in blocks:
                if self.abort.is_set():
                    return
                if not block:
                    if pending:
                        raise ValueError('Incomplete fingertip command')
                    if not self.stop.is_set():
                        self.stop.set()
                        self.abort.set()
                    return
                pending = consume(pending + block)
                if self.abort.is_set():
                    return
        except Exception as error:
            self.error = error
            self.stop.set()
            self.abort.set()
        finally:
            self.steps.put(None)

    def resident_blocks(self, fd):
        from select import select

        while not self.done.is_set():
            if select([fd], [], [], .01)[0]:
                block = os.read(fd, 65536)
                yield block
                if not block:
                    return

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *_):
        self.done.set()
        if self.pointer_wait is not None:
            self.pointer_wait.wake.set()
        self.thread.join(timeout=.2)
        if self.resident and self.thread.is_alive():
            raise RuntimeError('The resident fingertip control reader did not relinquish its input pipe')


class RunContext:
    """Apply cancellation at safe scientific boundaries for the broker."""

    def __init__(self, context, controls):
        self.physical, self.controls = context, controls
        self.request, self.initial = context.request, context.initial
        self.atom_ids, self.geometry, self.constraints = context.atom_ids, context.geometry, context.constraints
        self.driver_evidence = {}
        self.frame_resources = ExitStack()
        self.eg_requests = 0
        self.exact_geometry_hits = 0
        self.eg_seconds = 0.

    def check_cancelled(self):
        from pes_core import PesCancelled
        if self.controls.abort.is_set():
            raise PesCancelled()

    def has_pending_pointer(self):
        """Whether a newer pointer target is waiting in the owning host."""
        return self.controls.pointer_pending.is_set()

    def optimization_point(self):
        from pes_opt_state import OptimizationPoint
        return self.frame_resources.enter_context(OptimizationPoint(self))

    def new_node_id(self, label):
        return self.physical.new_node_id(label)

    def seed_optimization_trial(self, accepted, trial):
        return self.physical.seed_optimization_trial(accepted, trial)

    def promote_optimization_trial(self, accepted, trial):
        return self.physical.promote_optimization_trial(accepted, trial)

    def release_node(self, node):
        self.physical.release_node(node)

    def evaluate(self, positions, *, node_id=None):
        self.check_cancelled()
        self.eg_requests += 1
        before = self.physical.evaluations
        start = time.perf_counter()
        try:
            result = self.physical.evaluate(positions) if node_id is None else self.physical.evaluate(positions, node_id=node_id)
        finally:
            self.eg_seconds += time.perf_counter() - start
        self.exact_geometry_hits += int(self.physical.evaluations == before)
        self.check_cancelled()
        return result


@contextmanager
def owned_context(request, calculation, runtime, workspace, controls, emit, *, borrowed=None):
    from copy import deepcopy
    from pes_coordinates import CoordinateSet, primitive
    from pes_core import NET_METHODS, PesContext, ResidentTblitePes, initial_positions, make_context
    from pes_periodic import FixedCellGeometry

    calculation = deepcopy(calculation)
    method, structure = calculation['method'], calculation['structure']
    geometry = FixedCellGeometry.from_structure(structure)
    definitions = calculation.get('constraints') or {}
    if definitions.get('coordinates'):
        positions = initial_positions(calculation)
        coordinates = CoordinateSet([atom['id'] for atom in structure['atoms']], geometry=geometry)
        for row in definitions.get('coordinates', []):
            indices, offsets = coordinates.resolve_endpoints(row)
            if geometry is not None and offsets is None:
                row['images'] = geometry.coordinate_images(positions[list(indices)]).tolist()
                indices, offsets = coordinates.resolve_endpoints(row)
            if row.get('value') is None:
                row['value'], _ = primitive(positions, row['type'], indices, offsets)

    net = method in NET_METHODS
    if net and 'dispersion' in request.get('level', {}):
        calculation.setdefault('dispersion', request['level']['dispersion'])
    if net:
        operation = request['operation']
        if operation == 'finger':
            calculation['_netWorkloadKind'] = 'finger'
        elif operation == 'optimize':
            from fingertip_fields import STAGED_SCHEDULE
            from fingertip_step_opt import DEFAULT_RELAX_STEPS

            card = request['card']
            calculation.update(_netWorkloadKind='fingertip-opt', _netFingertipStages=card['steps'],
                               _netFingertipRelaxSteps=card.get('relax',DEFAULT_RELAX_STEPS),
                               _netFingertipOptimizer=card.get('optimizer','lbfgs'),
                               _netProjectedFingertip=card.get('loadingSchedule') == STAGED_SCHEDULE or not card.get('walls'))
        elif operation == 'md':
            from ase_md import DT_FS
            from fingertip_fields import STAGED_SCHEDULE

            calculation['operation'] = 'md'
            card = request['card']
            duration = card.get('duration')
            staged = card.get('loadingSchedule') == STAGED_SCHEDULE
            legacy = not staged and card.get('legacyOutputAligned') is True
            interval = card.get('intervalFs') if legacy else card.get('integrationStepFs', DT_FS)
            if (type(duration) in (int, float) and math.isfinite(duration) and duration > 0
                    and type(interval) in (int, float) and math.isfinite(interval) and interval > 0):
                duration_fs = 1000. * duration
                interval = min(duration_fs, interval) if legacy else interval
                ratio = duration_fs / interval
                if math.isfinite(ratio):
                    # Only the fixed-grid route derives every integration
                    # interval from this single step size.
                    calculation['_netPlannedSteps'] = math.ceil(ratio) * (math.ceil(interval) if legacy else 1)
                    calculation['_netFixedMdPlan'] = not staged and not legacy
    # An abandoned NET socket does not interrupt an in-flight accelerator
    # kernel. RunContext applies cancellation at the surrounding E/G boundary.
    defer_cancellation = net

    def cancelled():
        return not defer_cancellation and controls.abort.is_set()
    if request['operation'] == 'md' and method in ('gfn0', 'gfn1', 'gfn2', 'gfnff'):
        from pes_libxtb import LibXtbEvaluator, TbliteEvaluator

        calculation['operation'] = 'md'
        calculation['structure'] = dict(structure, charge=request['charge'], multiplicity=request['multiplicity'])
        parameters = dict(calculation.get('parameters', {}), accuracy=2.0)
        parameters.pop('policyVersion', None)
        parameters.setdefault('maxSccIterations', 250)
        parameters.setdefault('electronicTemperatureK', 300.)
        calculation['parameters'] = parameters
        if geometry and method in ('gfn1', 'gfn2'):
            class MdTblite(ResidentTblitePes):
                def __init__(self):
                    self.settings = parameters
                    self.provider = TbliteEvaluator(calculation, runtime['tblite'])
                    self.native_invocations = 0

            evaluator = MdTblite()
        else:
            evaluator = LibXtbEvaluator(calculation, runtime, workspace)
        try:
            context = PesContext(calculation, evaluator, cancelled=cancelled, emit=emit)
            evaluator.bind(context)
        except BaseException:
            evaluator.close()
            raise
    elif borrowed is not None:
        context = PesContext(calculation, borrowed, cancelled=cancelled, emit=emit)
        context.runtime, context.workspace = runtime, Path(workspace)
        borrowed.bind(context)
    else:
        medium = calculation.get('solvation') or {}
        # A retained correction pair must stay alive across a cancelled gesture.
        # Its current E/G can finish before the new gesture owns the lane.
        correction = {'delta_correction_stop': controls.abort} if net and medium.get('model') == 'delta-alpb' and not controls.resident else {}
        context = make_context(calculation, runtime, workspace, cancelled=cancelled, emit=emit, **correction)
    try:
        if request['operation'] == 'finger' and controls.resident and not net and 'libxtbRoot' in runtime:
            from pes_libxtb import LibXtbEvaluator

            # The libxtb call cannot stop midway. Complete its state update
            # before RunContext discards the late E/G, keeping the warm SCC node.
            defer_cancellation = isinstance(context._evaluator, LibXtbEvaluator)
        owner = RunContext(context, controls)
        with owner.frame_resources:
            yield owner
    finally:
        if borrowed is None:
            context.close()


class RetainedPotential:
    def __init__(self, stack, workspace):
        self.stack, self.workspace = stack, workspace
        self.context, self.identity = None, None

    @contextmanager
    def run(self, request, calculation, runtime, workspace, controls, emit):
        # Cartesian positions and mechanical constraints are gesture-owned.
        # Stable elements, cell, electronic state and provider settings are not.
        structure = calculation['structure']
        identity = (request['documentId'], [(a['id'], a['element']) for a in structure['atoms']], structure.get('cell'),
                    *(calculation.get(key) for key in ('method', 'charge', 'uhf', 'solvation', 'dispersion', 'parameters', 'ffModel', 'threads')),
                    runtime)
        if self.context is None:
            self.context = self.stack.enter_context(owned_context(request, calculation, runtime, self.workspace, controls, emit))
            self.identity = identity
            yield self.context
        else:
            if identity != self.identity:
                raise ValueError('The retained fingertip potential does not match the new gesture')
            with owned_context(request, calculation, runtime, workspace, controls, emit,
                               borrowed=self.context.physical._evaluator) as context:
                yield context


def result_provenance(ctx, request, runtime, backend, prepared_profile=None):
    result = dict(sourceCharge=request['charge'], sourceMultiplicity=request['multiplicity'], backend=backend,
                  workerPrepared=prepared_profile is not None)
    if prepared_profile is not None:
        result['preparedProfile'] = prepared_profile
    if ctx is None:
        return result
    result.update(ctx.driver_evidence, egRequests=ctx.eg_requests, exactGeometryCacheHits=ctx.exact_geometry_hits,
                  egWallSeconds=ctx.eg_seconds)
    evidence = ctx.physical.provenance()
    keys = ('method', 'version', 'charge', 'uhf', 'solvation', 'threads', 'memoryBudgetBytes', 'accuracy',
            'electronicTemperatureK', 'maxSccIterations', 'settingsId', 'coldStarts', 'warmStarts',
            'physicalEvaluations', 'attemptedPhysicalEvaluations', 'activeElectronicNodes',
            'releasedElectronicNodes', 'librarySha256', 'providerInterface', 'head', 'assetId', 'device',
            'weightSha256', 'netCalls', 'netDispersion', 'netSolvation', 'deltaAlpbWork')
    result.update((key, evidence[key]) for key in keys if evidence.get(key) is not None)
    if 'providerSettings' in evidence and 'accuracy' in evidence['providerSettings']:
        result['accuracy'] = evidence['providerSettings']['accuracy']
    identity = evidence.get('engineIdentity', {})
    if identity.get('librarySha256'):
        result['librarySha256'] = identity['librarySha256']
    net = runtime.get('net')
    if net is not None:
        observed = evidence.get('netRuntime') or {}
        # Forward only the masks actually returned by this evaluation. Old
        # worker records carry no evidence of the effective boundary.
        boundaries = {}
        for key in ('sourcePeriodicBoundaryFlags', 'periodicBoundaryFlags'):
            flags = observed.get(key)
            if isinstance(flags, list) and len(flags) == 3 and all(type(axis) is bool for axis in flags):
                boundaries[key] = list(flags)
        if boundaries:
            result['netRuntime'] = boundaries
        state = observed.get('electronicStateMode')
        if state is None:
            if net.get('periodic') or net['model'] in ('orb-v3-omat', 'pet-mad-1.6-xs'):
                state = 'trained-state'
            else:
                state = 'charge-multiplicity'
        result['electronicStateMode'] = state
        transport = evidence.get('netTransport', {})
        result['netTransport'] = {key: transport[key] for key in
            ('protocol', 'connections', 'roundTripSeconds', 'brokerSeconds', 'gradientBatchWidths', 'lastGradientBatch')
            if transport.get(key) is not None}
        for key in ('model', 'backendVersion', 'torchVersion', 'precision', 'head', 'energyGradientMode'):
            if observed.get(key) is not None:
                result[key] = observed[key]
        if state in ('charge-multiplicity', 'charge-closed-shell') and evidence.get('physicalEvaluations'):
            result['effectiveCharge'] = observed.get('charge', request['charge'])
            result['effectiveMultiplicity'] = observed.get('multiplicity', request['multiplicity'])
    elif evidence.get('physicalEvaluations'):
        result.update(electronicStateMode='fixed-force-field' if ctx.request['method'] == 'gfnff' else 'charge-multiplicity',
                      effectiveCharge=ctx.request['charge'])
        if ctx.request['method'] != 'gfnff':
            result['effectiveMultiplicity'] = ctx.request['uhf'] + 1
    return result


def resident_evidence(result, before, calculation, reused):
    result.update(workerResident=True, workerReusedPotential=reused, workerProcessId=os.getpid(),
                  threads=calculation['threads'], memoryBudgetBytes=calculation.get('memoryBudgetBytes'))

    def differences(row, prior, keys):
        for key in keys:
            if isinstance(row.get(key), (int, float)):
                row[key] -= prior.get(key, 0)

    differences(result, before, ('coldStarts', 'warmStarts', 'releasedElectronicNodes'))
    for name, keys in (('netCalls', ('e', 'eg', 'hessian')),
                       ('netTransport', ('connections', 'roundTripSeconds', 'brokerSeconds')),
                       ('deltaAlpbWork', ('completePairs', 'reusedPairs', 'diagnosticRuns'))):
        if name in result:
            result[name] = dict(result[name])
            differences(result[name], before.get(name, {}), keys)
    if 'netTransport' in result:
        transport = result['netTransport']
        prior_widths = before.get('netTransport', {}).get('gradientBatchWidths', {})
        transport['gradientBatchWidths'] = {width: count - prior_widths.get(width, 0)
            for width, count in transport.get('gradientBatchWidths', {}).items() if count > prior_widths.get(width, 0)}
        if not transport['gradientBatchWidths']:
            transport.pop('lastGradientBatch', None)
    if 'deltaAlpbWork' in result and 'seconds' in result['deltaAlpbWork']:
        result['deltaAlpbWork']['seconds'] = dict(result['deltaAlpbWork']['seconds'])
        differences(result['deltaAlpbWork']['seconds'], before.get('deltaAlpbWork', {}).get('seconds', {}), ('gas', 'alpb'))
    if not result.get('physicalEvaluations'):
        for field in ('netDispersion', 'netSolvation', 'energyGradientMode'):
            result.pop(field, None)


@contextmanager
def evaluation_thread_limits(request, threads, prepared_threads):
    from threadpoolctl import threadpool_limits

    limits = prepared_threads.limit if prepared_threads is not None else threadpool_limits
    driver = None
    if request['operation'] == 'md':
        if prepared_threads is not None:
            driver = 'fingertip_dynamics'
    elif request['operation'] == 'optimize' or any(request.get(key) for key in ('walls', 'springs', 'restraints')):
        driver = 'fingertip_step_opt'
    else:
        finger = request['finger']
        if finger.get('motion') == 'turn' or finger.get('ccd') is True:
            driver = 'scipy.spatial.transform'
    if driver is not None and driver not in sys.modules:
        # Load the needed driver under the run grant, then discover any new
        # native pools before scientific evaluation.
        with limits(limits=threads):
            importlib.import_module(driver)
        limits = threadpool_limits
    with limits(limits=threads):
        yield


def execute(init, workspace, fd, pending, prepared_profile=None, prepared_threads=None, retained=None):
    from pes_core import PesCancelled

    request, calculation, runtime = (init[key] for key in ('request', 'calculation', 'runtime'))
    identity = {key: request[key] for key in ('documentId', 'runId', 'trajectoryId', 'gestureId') if key in request}
    mode = request['operation']
    backend = ('tblite' if 'tblite' in runtime else runtime['net']['model'] if 'net' in runtime
               else 'libxtb' if 'libxtbRoot' in runtime else calculation['method'])
    with route_native_output(workspace, restore=retained is not None) as protocol:
        def emit(event, **fields):
            if event == 'frame':
                from base64 import b64encode
                from numpy import asarray, isfinite

                frame = fields['frame'].copy()
                coordinates = asarray(frame.pop('coordinates'), dtype='<f8', order='C')
                if coordinates.ndim != 2 or coordinates.shape[1] != 3 or not isfinite(coordinates).all():
                    raise ValueError('Fingertip frame has invalid coordinates')
                # Keep the NDJSON envelope and all measurements. Only the
                # private coordinate payload uses little-endian float64.
                frame['coordinatesF64LE'] = b64encode(memoryview(coordinates).cast('B')).decode('ascii')
                fields['frame'] = frame
            packet = dict(schema=SCHEMA, event=event, **identity, **fields)
            encoded = json.dumps(packet, ensure_ascii=True, allow_nan=False, separators=(',', ':'), default=json_value)
            if event == 'frame' and controls.pointer_wait is not None:
                controls.pointer_wait.expect_step()
            protocol.write(encoded.encode('ascii') + b'\n')
            protocol.flush()

        status, message, error_code = 'completed', None, None
        controls = Controls(fd, pending, request, resident=retained is not None)
        ctx = None
        before, reused = {}, False
        try:
            with (workspace / 'fingertip-request.json').open('x', encoding='utf-8') as stream:
                json.dump(dict(request=request, calculation=calculation), stream, ensure_ascii=False, allow_nan=False)
            with controls, evaluation_thread_limits(request, calculation['threads'], prepared_threads):
                context = owned_context if retained is None else retained.run
                reused = retained is not None and retained.context is not None
                with context(request, calculation, runtime, workspace, controls, lambda *_: None) as ctx:
                    if reused:
                        before = result_provenance(ctx, request, runtime, backend)
                    ctx.check_cancelled()
                    emit('ready', backend=backend)
                    if mode == 'md':
                        from fingertip_dynamics import run_md
                        run_md(request, ctx, emit)
                        ctx.check_cancelled()
                    elif mode == 'optimize':
                        from fingertip_step_opt import run_optimize
                        run_optimize(request, ctx, emit)
                        ctx.check_cancelled()
                    else:
                        from fingertip_grab import GrabSession
                        session = GrabSession(request, ctx)
                        emit('frame', frame=session.first_frame())
                        while True:
                            step = controls.steps.get()
                            if step is None:
                                break
                            emit('frame', frame=session.step(step))
                        if controls.release.is_set():
                            settled = session.release()
                            ctx.check_cancelled()
                            if settled is not None:
                                emit('frame', frame=settled)
                        status = 'stopped'
        except PesCancelled:
            status = 'stopped'
        except Exception as error:
            from pes_net_cuda_failure import classify_net_gpu_error

            traceback.print_exc()
            status, message = 'failed', str(error)
            error_code = getattr(error, 'code', None)
            gpu_error = classify_net_gpu_error(error, runtime.get('net', {}).get('device'))
            if gpu_error is not None:
                error_code, message = gpu_error
        if controls.error is not None:
            status, message = 'failed', str(controls.error)
            error_code = getattr(controls.error, 'code', None)
        provenance = result_provenance(ctx, request, runtime, backend, prepared_profile)
        if retained is not None:
            resident_evidence(provenance, before, calculation, reused)
        restart = getattr(ctx, 'restart', None)
        optional = {'restart':restart} if restart is not None else {}
        if isinstance(error_code, str) and error_code and len(error_code) <= 128:
            optional['errorCode'] = error_code
        with (workspace / 'fingertip-terminal.json').open('x', encoding='utf-8') as stream:
            json.dump(dict(status=status, backend=backend, provenance=provenance, **optional),
                      stream, ensure_ascii=False, allow_nan=False, default=json_value)
        fields = dict(backend=backend, provenance=provenance, **optional, **({'message': message} if message is not None else {}))
        if retained is None:
            emit(status, **fields)
    if retained is not None:
        # The next gesture can start only after the old reader and output files
        # are closed. The worker's warm potential remains owned by the lane.
        os.chdir(retained.workspace)
        protocol = sys.stdout.buffer
        emit(status, residentIdle=status != 'failed', **fields)
    return int(status == 'failed')


def prepare_worker(packet):
    """Prepare immutable program dependencies before accepting a single scientific task."""
    if (set(packet) - {'schema', 'command', 'profile', 'library', 'purpose'}
            or packet.get('profile') not in ('libxtb', 'tblite', 'net', 'external')
            or packet.get('purpose') not in (None, 'finger')):
        raise ValueError('Invalid fingertip preparation profile')
    profile = packet['profile']
    library = packet.get('library')
    if (profile == 'libxtb') != (library is not None):
        raise ValueError('Inconsistent fingertip library declaration')
    with resident_protocol() as protocol:
        prepare_profile(dict(operation='opt', algorithm='lbfgs', parameters={'executionProfile': 'pes-v222'}))
        importlib.import_module('threadpoolctl')
        if packet.get('purpose') != 'finger':
            importlib.import_module('fingertip_dynamics')
        importlib.import_module('fingertip_grab')
        if profile == 'libxtb':
            from pes_libxtb import prepare_resident_api
            if not isinstance(library, dict) or set(library) != {'libxtbRoot', 'libxtbManifestSha256'}:
                raise ValueError('Invalid fingertip library identity')
            prepare_resident_api(library)
        else:
            importlib.import_module({'tblite': 'pes_libxtb', 'net': 'pes_net', 'external': 'pes_opt_evaluator'}[profile])
        from threadpoolctl import ThreadpoolController
        threads = ThreadpoolController()
        protocol.write((json.dumps(dict(schema=SCHEMA, event='prepared')) + '\n').encode('ascii'))
    return profile, threads


def checked_start(packet):
    if (not isinstance(packet, dict) or packet.get('schema') != SCHEMA or packet.get('command') != 'init'
            or packet.get('request', {}).get('schemaVersion') != 1
            or packet['request'].get('operation') not in ('md', 'optimize', 'finger')):
        raise ValueError('Invalid fingertip start packet')
    return ordinary_workspace(packet['workspace'])


def ordinary_workspace(location):
    workspace = Path(location)
    if (not workspace.is_absolute() or not workspace.is_dir() or workspace.is_symlink()
            or getattr(workspace.lstat(), 'st_file_attributes', 0) & getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0)):
        raise ValueError('Fingertip workspace must be its owned ordinary directory')
    return workspace


def guard_resident_parent(parent_pid):
    if type(parent_pid) is not int or parent_pid != os.getppid():
        raise ValueError('The retained fingertip worker must identify its parent')
    if os.name != 'nt':
        return
    import ctypes as c
    from ctypes import wintypes as w

    class Basic(c.Structure):
        _fields_ = [('processTime', c.c_longlong), ('jobTime', c.c_longlong), ('flags', w.DWORD),
                    ('minWorkingSet', c.c_size_t), ('maxWorkingSet', c.c_size_t), ('activeProcesses', w.DWORD),
                    ('affinity', c.c_size_t), ('priority', w.DWORD), ('scheduling', w.DWORD)]

    class Extended(c.Structure):
        _fields_ = [('basic', Basic), ('io', c.c_ulonglong * 6), ('memory', c.c_size_t * 4)]

    kernel = c.WinDLL('kernel32', use_last_error=True)
    signatures = {
        'OpenProcess': ([w.DWORD, w.BOOL, w.DWORD], w.HANDLE),
        'CreateJobObjectW': ([c.c_void_p, w.LPCWSTR], w.HANDLE),
        'SetInformationJobObject': ([w.HANDLE, c.c_int, c.c_void_p, w.DWORD], w.BOOL),
        'GetCurrentProcess': ([], w.HANDLE),
        'AssignProcessToJobObject': ([w.HANDLE, w.HANDLE], w.BOOL),
        'WaitForSingleObject': ([w.HANDLE, w.DWORD], w.DWORD),
        'CloseHandle': ([w.HANDLE], w.BOOL),
    }
    for name, (args, result) in signatures.items():
        function = getattr(kernel, name)
        function.argtypes, function.restype = args, result
    parent = kernel.OpenProcess(0x00100000, False, parent_pid)  # SYNCHRONIZE
    if not parent:
        raise c.WinError(c.get_last_error())
    job = kernel.CreateJobObjectW(None, None)
    limits = Extended()
    limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (not job or not kernel.SetInformationJobObject(job, 9, c.byref(limits), c.sizeof(limits))
            or not kernel.AssignProcessToJobObject(job, kernel.GetCurrentProcess())):
        failure = c.WinError(c.get_last_error())
        if job:
            kernel.CloseHandle(job)
        kernel.CloseHandle(parent)
        raise failure

    def watch():
        # This handle is held for the process lifetime. On a normal exit the
        # OS closes it after solver cleanup; a dead parent closes the live job.
        kernel.WaitForSingleObject(parent, 0xFFFFFFFF)
        kernel.CloseHandle(parent)
        kernel.CloseHandle(job)

    threading.Thread(target=watch, name='fingertip-parent-job', daemon=True).start()


def resident_loop(packet, fd, pending, prepared_profile, prepared_threads):
    lease = packet['resident']
    if not isinstance(lease, dict) or set(lease) != {'workspace', 'parentPid'}:
        raise ValueError('Invalid retained fingertip lane declaration')
    home = ordinary_workspace(lease['workspace'])
    if home != Path.cwd():
        raise ValueError('The retained fingertip lane requires its own working directory')
    guard_resident_parent(lease['parentPid'])
    with ExitStack() as resources:
        retained = RetainedPotential(resources, home)
        while True:
            workspace = checked_start(packet)
            if (packet.get('resident') != lease or packet['request']['operation'] != 'finger'
                    or workspace.parent != home.parent or workspace == home):
                raise ValueError('The retained fingertip lane received a foreign gesture')
            try:
                os.chdir(workspace)
                code = execute(packet, workspace, fd, pending, prepared_profile, prepared_threads, retained)
            finally:
                os.chdir(home)
            if code:
                return code
            packet, pending = read_request(fd)
            if packet == dict(schema=SCHEMA, command='discard'):
                return 0


def main():
    fd = sys.stdin.fileno()
    prepared_profile = prepared_threads = None
    try:
        packet, pending = read_request(fd)
        if isinstance(packet, dict) and packet.get('schema') == SCHEMA and packet.get('command') == 'prepare':
            prepared_profile, prepared_threads = prepare_worker(packet)
            packet, pending = read_request(fd, pending)
            if packet == dict(schema=SCHEMA, command='discard'):
                return 0
        workspace = checked_start(packet)
        if 'resident' in packet:
            return run_on_large_stack(lambda: resident_loop(packet, fd, pending, prepared_profile, prepared_threads))
        os.chdir(workspace)
        return run_on_large_stack(lambda: execute(packet, workspace, fd, pending, prepared_profile, prepared_threads))
    except Exception:
        traceback.print_exc()
        return 1
    finally:
        if prepared_profile == 'libxtb':
            from pes_libxtb import close_resident_api
            close_resident_api()


if __name__ == '__main__':
    raise SystemExit(main())
