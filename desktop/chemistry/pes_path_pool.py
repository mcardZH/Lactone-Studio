"""Owned, one-thread electronic lanes for a path or independent Hessian probes."""
from __future__ import annotations

import sys

# CPython 3.12 platform queries can wait indefinitely on Windows WMI.
if sys.platform == 'win32':
    sys.modules.setdefault('_wmi', None)

from concurrent.futures import Future, TimeoutError
from contextlib import contextmanager
import math
import os
from pathlib import Path
from queue import Empty, Queue
import signal
import subprocess
import threading
from time import monotonic

import numpy as np

from pes_core import PesCancelled, PesError, default_path_beads, make_context
from pes_path_ipc import read_message, write_message

_COUNTS = ('physicalEvaluations', 'attemptedPhysicalEvaluations', 'libxtbEvaluations',
           'attemptedLibxtbEvaluations', 'coldStarts', 'warmStarts', 'nativeInvocations',
           'failedElectronicEvaluations', 'createdElectronicNodes', 'releasedElectronicNodes',
           'activeElectronicNodes')
_DISPLACEMENT_COUNTS = ('displacementCenterEvaluations', 'attemptedDisplacementCenterEvaluations',
                        'displacementEvaluations', 'attemptedDisplacementEvaluations',
                        'displacementPairsCompleted', 'attemptedDisplacementPairs')
_GRACE_SECONDS = 2.
_KILL_SECONDS = 5.
_COPIED_SEED = 'independent-copies-of-the-same-equilibrium-state'
_FIXED_MODEL = 'independent-fixed-model-evaluations'


def _lane_evidence(context):
    evidence = context.provenance()
    fields = ('engine', 'providerInterface', 'threads', 'ffModelRuntime', 'displacementProbePolicy', *_COUNTS)
    return {key: evidence[key] for key in fields if key in evidence}


def path_lane_count(request):
    if (request.get('operation') != 'path' or request.get('algorithm') not in ('ci-neb', 'fsm')
            or request.get('method') not in ('gfn0', 'gfn1', 'gfn2', 'gfnff')):
        return 1
    options = request.get('parameters', {})
    lanes, beads = options.get('xtbBatchParallelism', 1), options.get('beads', default_path_beads(request))
    if type(lanes) is not int or type(beads) is not int:
        return 1  # Domain/native request validation owns bad setting diagnostics.
    return max(1, min(lanes, beads))


def _displaced_pair(ctx, reference, column, delta, plus_node, minus_node, counts):
    plus, minus = reference.copy(), reference.copy()
    plus.flat[column] += delta
    minus.flat[column] -= delta
    evaluations, attempts = ctx.evaluations, ctx.evaluation_attempts
    try:
        positive = ctx.evaluate(plus, node_id=plus_node)
        negative = ctx.evaluate(minus, node_id=minus_node)
    finally:
        counts['displacementEvaluations'] += ctx.evaluations - evaluations
        counts['attemptedDisplacementEvaluations'] += ctx.evaluation_attempts - attempts
    counts['displacementPairsCompleted'] += 1
    return positive, negative


def _displace(ctx, row, reference, delta, seed, counts):
    column = row['column']
    if type(column) is not int or not 0 <= column < reference.size:
        raise PesError('Invalid Hessian displacement coordinate', 'PES_PATH_LANE')
    policy = getattr(ctx, 'displacement_probe_policy', None)
    if policy == _FIXED_MODEL:
        return _displaced_pair(ctx, reference, column, delta, seed, seed, counts)
    fork = getattr(ctx, 'fork_displacement_seed', None)
    if policy != _COPIED_SEED or not callable(fork):
        raise PesError('The evaluator has no independent Hessian seed copy', 'PES_HESSIAN_SEED_UNAVAILABLE')
    plus_node = ctx.new_node_id('hessian-plus')
    minus_node = ctx.new_node_id('hessian-minus')
    try:
        evaluations, attempts = ctx.evaluations, ctx.evaluation_attempts
        try:
            if not fork(reference, seed, plus_node, minus_node):
                raise PesError('The evaluator has no independent Hessian seed copy', 'PES_HESSIAN_SEED_UNAVAILABLE')
        finally:
            counts['displacementCenterEvaluations'] += ctx.evaluations - evaluations
            counts['attemptedDisplacementCenterEvaluations'] += ctx.evaluation_attempts - attempts

        return _displaced_pair(ctx, reference, column, delta, plus_node, minus_node, counts)
    finally:
        try:
            ctx.release_node(plus_node)
        finally:
            ctx.release_node(minus_node)


@contextmanager
def _displacement_seed(ctx, reference, delta):
    if reference is None or not math.isfinite(delta) or delta <= 0.:
        raise ValueError('Invalid Hessian reference or displacement step')
    namespace = 'hessian-fixed-model' if ctx.displacement_probe_policy == _FIXED_MODEL else 'hessian-center'
    seed = ctx.new_node_id(namespace)
    try:
        yield seed
    finally:
        ctx.release_node(seed)


def local_displacement_pairs(ctx, reference, jobs, delta, counts):
    """Use the same probe policy in the owner context when it has no child grant."""
    with _displacement_seed(ctx, reference, delta) as seed:
        for node_id, column in jobs:
            counts['attemptedDisplacementPairs'] += 1
            yield _displace(ctx, {'nodeId': node_id, 'column': int(column)}, reference, delta, seed, counts)


def _call(action, ctx, row, *, reference=None, delta=None, seed=None, counts=None):
    node_id = row['nodeId']
    partial = None
    try:
        if action == 'evaluate':
            return {'value': ctx.evaluate(row['xyz'], node_id=node_id)}
        if action == 'release':
            ctx.release_node(node_id)
            return {'value': None}
        if action == 'displace':
            counts['attemptedDisplacementPairs'] += 1
            return {'value': _displace(ctx, row, reference, delta, seed, counts)}
        from pes_strings import optimize_fsm_node

        def observe(xyz, energy):
            nonlocal partial
            partial = (xyz, energy)

        xyz, energy, details = optimize_fsm_node(np.asarray(row['xyz']), np.asarray(row['tangent']), ctx,
            row['nodeSteps'], row['lineSearch'], row['box'], node_id=node_id, observe=observe)
        return {'value': (xyz, energy, details)}
    except Exception as error:
        return {'localException': error, 'partial': partial,
                'error': {'code': getattr(error, 'code', 'PES_PATH_FAILED'), 'message': str(error),
                          'diagnostics': getattr(error, 'diagnostics', None)}}
    finally:
        if action == 'fsm':
            ctx.release_node(node_id)


def _execute(action, ctx, work, *, reference=None, delta=None, on_row=None):
    if action != 'displace':
        return [{'nodeId': item['nodeId'], **_call(action, ctx, item)} for item in work], {}
    rows, counts = [], dict.fromkeys(_DISPLACEMENT_COUNTS, 0)
    with _displacement_seed(ctx, reference, delta) as seed:
        for item in work:
            observed = _call(action, ctx, item, reference=reference, delta=delta, seed=seed, counts=counts)
            row = {'nodeId': item['nodeId'], **observed}
            if on_row is None:
                rows.append(row)
            else:
                on_row(row, counts)
    return rows, counts


def _serve_path_lane(init, stream, protocol, workspace):
    from threadpoolctl import threadpool_limits

    ctx = make_context(init['request'], init['runtime'], workspace)
    atom_count = len(ctx.atom_ids)
    serial = init['serial']

    def report_displacement(row, counts):
        row.pop('localException', None)
        reply = dict(action='displace-row', serial=serial, rows=[row],
                     evaluations=ctx.evaluations, attempts=ctx.evaluation_attempts,
                     displacements=counts, policy=ctx.displacement_probe_policy)
        write_message(protocol, reply, atom_count, reply=True)

    try:
        with threadpool_limits(limits=1):
            write_message(protocol, {'action': 'start', 'serial': serial, 'pid': os.getpid()}, atom_count, reply=True)
            while (packet := read_message(stream, atom_count)) is not None:
                serial += 1
                action = packet['action']
                if packet['serial'] != serial or action == 'start':
                    raise ValueError('Invalid PES path lane request sequence')
                if action == 'finish':
                    ctx.close()
                    write_message(protocol, {'action': action, 'serial': serial, 'evidence': _lane_evidence(ctx)},
                                  atom_count, reply=True)
                    return
                rows, _ = _execute(action, ctx, packet['nodes'], reference=packet.get('reference'),
                                   delta=packet.get('delta'), on_row=report_displacement if action == 'displace' else None)
                for row in rows:
                    row.pop('localException', None)
                reply = dict(action=action, serial=serial, rows=rows, evaluations=ctx.evaluations,
                             attempts=ctx.evaluation_attempts)
                write_message(protocol, reply, atom_count, reply=True)
    finally:
        ctx.close()


def run_path_lane():
    """Child owns exactly one task context. The parent owns command admission."""
    from native_stdin import route_native_output

    workspace = Path.cwd()
    with route_native_output(workspace, filename='lane-native.log', restore=False) as protocol:
        stream = sys.stdin.buffer
        init = read_message(stream, None)
        if init is None:
            return
        if (init['action'] != 'start' or init['serial'] != 1
                or type(init['request'].get('threads')) is not int or init['request']['threads'] != 1):
            raise ValueError('Invalid PES path lane startup')
        # Do not spawn evaluators or read scientific input before the parent has
        # attached the Windows lifetime guard and sent this private command.
        if os.name == 'nt':
            from pes_core import uses_resident_eg
            if uses_resident_eg(init['request']):
                from pes_worker import run_on_large_stack
                return run_on_large_stack(lambda: _serve_path_lane(init, stream, protocol, workspace))
        return _serve_path_lane(init, stream, protocol, workspace)


def _child_command():
    executable = Path(sys.executable).resolve()
    bootstrap = executable.parent.parent / 'bootstrap.py'
    if not bootstrap.is_file():
        raise PesError('PES path lanes require the bundled worker bootstrap', 'PES_PATH_LANE')
    return [str(executable), '-I', '-B', '-X', 'utf8', str(bootstrap), '--pes-path-lane']


class _PathLane:
    def __init__(self, command, directory, request, runtime):
        from orbitals import _windows_owned_job

        directory.mkdir()
        env = dict(os.environ, OMP_NUM_THREADS='1', OMP_MAX_ACTIVE_LEVELS='1', OMP_DYNAMIC='FALSE',
                   MKL_NUM_THREADS='1', OPENBLAS_NUM_THREADS='1', BLIS_NUM_THREADS='1')
        self.directory, self.evaluations, self.attempts = directory, 0, 0
        self.atom_count = len(request['structure']['atoms'])
        self.displacements, self.displacement_policy = {}, None
        self.requests, self.pending, self.current = Queue(), None, None
        self.serial, self.closed = 0, False
        self.job = self.reader = None
        with (directory / 'lane-stderr.log').open('xb') as stderr:
            self.child = subprocess.Popen(command, cwd=directory, env=env, stdin=subprocess.PIPE,
                stdout=subprocess.PIPE, stderr=stderr, creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0,
                start_new_session=os.name != 'nt')
        try:
            self.job = _windows_owned_job(self.child)
            reader = threading.Thread(target=self._io, name=f'pes-path-lane-{self.child.pid}', daemon=True)
            reader.start()
            self.reader = reader
            self.send('start', request=request, runtime=runtime)
        except BaseException:
            self.close()
            raise

    def _transport_failure(self, detail):
        return PesError(f'PES path lane {self.child.pid} closed or returned an invalid response',
                        'PES_PATH_LANE', {'directory': str(self.directory), 'detail': str(detail)})

    def _io(self):
        while (request := self.requests.get()) is not None:
            future, packet, observations = request
            try:
                write_message(self.child.stdin, packet, self.atom_count)
                if packet['action'] == 'displace':
                    counts = dict.fromkeys(_DISPLACEMENT_COUNTS, 0)
                    for item in packet['nodes']:
                        reply = read_message(self.child.stdout, self.atom_count, reply=True,
                                             expected=('displace-row', packet['serial']),
                                             expected_nodes=(item['nodeId'],))
                        if reply is None:
                            raise EOFError('PES path lane closed during displacement results')
                        rows, updated = reply.get('rows'), reply.get('displacements', {})
                        if (set(updated) != set(counts)
                                or any(type(updated[key]) is not int or updated[key] < count
                                       for key, count in counts.items())):
                            raise ValueError('PES path lane returned an invalid displacement row')
                        increments = {key: value - counts[key] for key, value in updated.items()}
                        success = 'value' in rows[0]
                        if (increments['attemptedDisplacementPairs'] != 1
                                or increments['displacementPairsCompleted'] != int(success)
                                or (success and reply.get('policy') not in (_COPIED_SEED, _FIXED_MODEL))):
                            raise ValueError('PES path lane displacement progress identity changed')
                        observations.put((self, reply, increments))
                        counts = updated
                expected = packet['action'], packet['serial']
                expected_nodes = None
                if packet['action'] == 'displace':
                    expected_nodes = ()
                elif 'nodes' in packet:
                    expected_nodes = tuple(node['nodeId'] for node in packet['nodes'])
                reply = read_message(self.child.stdout, self.atom_count, reply=True, expected=expected,
                                     expected_nodes=expected_nodes)
                if reply is None:
                    raise EOFError('PES path lane closed its reply stream')
            except Exception as error:
                future.set_exception(self._transport_failure(error))
                return
            future.set_result(reply)

    def send(self, action, *, observations=None, **fields):
        if self.closed or self.child.poll() is not None or self.reader is None or not self.reader.is_alive():
            raise self._transport_failure('The process or its pipe is closed')
        if self.current is not None:
            raise self._transport_failure('The previous request is still pending')
        if action == 'displace' and observations is None:
            raise self._transport_failure('The displacement request needs an owned result queue')
        self.serial += 1
        self.pending = action
        self.current = Future()
        self.requests.put((self.current, dict(action=action, serial=self.serial, **fields), observations))

    def receive(self, ctx, *, timeout=None, on_wait=None):
        if self.current is None:
            raise self._transport_failure('No matching request is pending')
        deadline = None if timeout is None else monotonic() + timeout
        while True:
            ctx.check_cancelled()
            if on_wait is not None:
                on_wait()
            if self.current.done():
                reply = self.current.result()
                break
            remaining = .05 if deadline is None else min(.05, deadline - monotonic())
            if remaining <= 0.:
                raise self._transport_failure(f'Timed out waiting for {self.pending}')
            try:
                reply = self.current.result(timeout=remaining)
                break
            except TimeoutError:
                continue
        ctx.check_cancelled()
        self.pending = self.current = None
        self.evaluations = reply.get('evaluations', self.evaluations)
        self.attempts = reply.get('attempts', self.attempts)
        return reply

    def close(self, *, graceful=False):
        if self.closed:
            return
        self.closed = True
        if graceful and self.child.poll() is None:
            try:
                self.child.wait(timeout=_GRACE_SECONDS)
            except subprocess.TimeoutExpired:
                pass
        if self.job is not None:
            kernel, handle = self.job
            kernel.CloseHandle(handle)
            self.job = None
        if self.child.poll() is None:
            if os.name == 'nt':
                try:
                    self.child.kill()
                except PermissionError:
                    # Closing the job may terminate the process before the
                    # Popen handle notices its final status.
                    if self.child.poll() is None:
                        raise
            else:
                try:
                    os.killpg(self.child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
        try:
            self.child.wait(timeout=_KILL_SECONDS)
        except subprocess.TimeoutExpired as error:
            raise PesError(f'PES path lane {self.child.pid} did not exit after closing its job',
                           'PES_RESOURCE_CLEANUP') from error
        finally:
            self.requests.put(None)
            if self.reader is not None:
                self.reader.join(timeout=_GRACE_SECONDS)
        if self.reader is not None and self.reader.is_alive():
            raise PesError(f'PES path lane {self.child.pid} pipe did not close', 'PES_RESOURCE_CLEANUP')
        try:
            self.child.stdin.close()
        except BrokenPipeError:
            pass
        finally:
            self.child.stdout.close()


class PathPool:
    supports_evaluation_batch = True

    def __init__(self, request, ctx, lanes, *, child_only=False):
        if type(lanes) is not int or lanes < 1:
            raise ValueError('PES path pool requires a positive lane grant')
        self.request, self.base, self.count = request, ctx, lanes
        self.child_only = child_only
        self.remote, self.lane_by_node = {}, {}
        self.closed, self.healthy = False, True
        self.statistics = self.last_displacement_policy = self.cleanup_failure = None

    def __getattr__(self, name):
        return getattr(self.base, name)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def pin_node(self, node_id, bead_index):
        self.lane_by_node[node_id] = bead_index % self.count

    def _lane(self, lane):
        if lane not in self.remote:
            self.base.check_cancelled()
            process = _PathLane(_child_command(), self.workspace / f'path-lane-{lane + 1:03d}',
                                {**self.request, 'threads': 1}, self.runtime)
            self.remote[lane] = process
        return self.remote[lane]

    def _dispatch(self, action, nodes, *, bindings=None, on_progress=None, **fields):
        self.base.check_cancelled()
        work, observed = {}, {}
        assignment = self.lane_by_node if bindings is None else bindings
        for row in nodes:
            lane = assignment[row['nodeId']]
            work.setdefault(lane, []).append(row)
        running = {}
        for lane in work:
            if self.child_only or lane != 0:
                try:
                    running[lane] = self._lane(lane)
                except PesCancelled:
                    raise
                except Exception as error:
                    self.healthy = False
                    for row in work[lane]:
                        observed[row['nodeId']] = {'localException': error}
        sent, displacement_rows = {}, Queue() if action == 'displace' else None
        policies = set()
        completed = 0

        def drain_displacements(notify=True):
            nonlocal completed
            while True:
                try:
                    process, reply, delta = displacement_rows.get_nowait()
                except Empty:
                    return
                for key, count in delta.items():
                    process.displacements[key] = process.displacements.get(key, 0) + count
                process.evaluations = reply['evaluations']
                process.attempts = reply['attempts']
                row = reply['rows'][0]
                observed[row['nodeId']] = row
                if 'value' in row:
                    process.displacement_policy = reply['policy']
                    policies.add(process.displacement_policy)
                    completed += 1
                    if notify and on_progress is not None:
                        on_progress(completed, len(nodes))

        for lane, process in running.items():
            try:
                if process.pending == 'start' and process.receive(self.base)['pid'] != process.child.pid:
                    raise PesError('PES path lane process identity changed', 'PES_PATH_LANE')
                process.send(action, nodes=work[lane], observations=displacement_rows, **fields)
                sent[lane] = process
            except PesCancelled:
                raise
            except Exception as error:
                self.healthy = False
                for row in work[lane]:
                    observed[row['nodeId']] = {'localException': error}
        if not self.child_only and 0 in work:
            rows, _ = _execute(action, self.base, work[0])
            observed.update((row['nodeId'], row) for row in rows)
        try:
            for lane, process in sent.items():
                try:
                    reply = process.receive(self.base, on_wait=drain_displacements if displacement_rows is not None else None)
                    rows = reply['rows']
                    if displacement_rows is not None:
                        drain_displacements()
                        if rows or any(row['nodeId'] not in observed for row in work[lane]):
                            raise PesError('PES path lane returned incomplete Hessian displacement results', 'PES_PATH_LANE')
                    else:
                        if [row['nodeId'] for row in rows] != [row['nodeId'] for row in work[lane]]:
                            raise PesError('PES path lane returned a different set of scientific nodes', 'PES_PATH_LANE')
                        observed.update((row['nodeId'], row) for row in rows)
                except PesCancelled:
                    raise
                except Exception as error:
                    self.healthy = False
                    if displacement_rows is not None:
                        drain_displacements()
                    missing = [row for row in work[lane] if row['nodeId'] not in observed]
                    # Preserve the validated prefix, but a lane that lost its
                    # final acknowledgement must still fail its batch.
                    for row in missing or work[lane][-1:]:
                        observed[row['nodeId']] = {'localException': error}
        finally:
            if displacement_rows is not None:
                drain_displacements(notify=False)
        if displacement_rows is not None and completed == len(nodes) and self.healthy:
            if len(policies) != 1 or not policies <= {_COPIED_SEED, _FIXED_MODEL}:
                raise PesError('Hessian lane probe policies differ', 'PES_PATH_LANE')
            self.last_displacement_policy = policies.pop()
        return [observed[row['nodeId']] for row in nodes]

    @staticmethod
    def _error(outcome):
        if 'localException' in outcome:
            return outcome['localException']
        if 'error' in outcome:
            error = outcome['error']
            if error['code'] == 'PES_STOPPED':
                return PesCancelled()
            return PesError(error['message'], error['code'], error.get('diagnostics'))
        return None

    def evaluate_many(self, nodes):
        outcomes = self._dispatch('evaluate', [{'nodeId': node_id, 'xyz': xyz} for node_id, xyz in nodes])
        return [self._error(outcome) or outcome['value'] for outcome in outcomes]

    def evaluate_displacements(self, reference, jobs, delta, *, on_progress=None):
        """Evaluate ordered, independent central-difference pairs on child lanes."""
        if not self.child_only or self.closed:
            raise PesError('Hessian displacement work requires its own open child pool', 'PES_PATH_LANE')
        self.last_displacement_policy = None
        xyz = np.asarray(reference, dtype=float)
        if (xyz.shape != (len(self.request['structure']['atoms']), 3) or not np.isfinite(xyz).all()
                or not math.isfinite(delta) or delta <= 0.):
            raise PesError('Invalid Hessian reference or displacement step', 'PES_PATH_LANE')
        work, assignment = [], {}
        for index, (node_id, column) in enumerate(jobs):
            if (not isinstance(node_id, str) or not node_id or node_id in assignment
                    or not isinstance(column, (int, np.integer)) or isinstance(column, bool)
                    or not 0 <= column < xyz.size):
                raise PesError('Invalid Hessian displacement identity or coordinate', 'PES_PATH_LANE')
            assignment[node_id] = index % self.count
            work.append(dict(nodeId=node_id, column=int(column)))
        if not work:
            return []
        outcomes = self._dispatch('displace', work, bindings=assignment, reference=xyz, delta=delta,
                                  on_progress=on_progress)
        self.base.check_cancelled()
        return [self._error(outcome) or outcome['value'] for outcome in outcomes]

    def optimize_fsm_nodes(self, jobs):
        try:
            outcomes = self._dispatch('fsm', jobs)
            return [(self._error(row) or row['value'], row.get('partial')) for row in outcomes]
        finally:
            for job in jobs:
                self.lane_by_node.pop(job['nodeId'], None)

    def release_nodes(self, node_ids):
        remote_nodes = []
        for node_id in node_ids:
            lane = self.lane_by_node.get(node_id)
            if lane == 0:
                self.base.release_node(node_id)
            elif lane is not None:
                remote_nodes.append({'nodeId': node_id})
        if remote_nodes and self.healthy and not self.base.cancelled():
            for outcome in self._dispatch('release', remote_nodes):
                if self._error(outcome) is not None:
                    self.healthy = False  # Closing the lane still releases the provider.
        for node_id in node_ids:
            self.lane_by_node.pop(node_id, None)

    def close(self):
        if self.closed:
            if self.cleanup_failure is not None:
                raise self.cleanup_failure
            return
        self.closed = True
        evidence = {}
        errors, finished, finishing = [], set(), {}
        parent = {'pid': os.getpid()}
        try:
            parent.update(_lane_evidence(self.base))
            if not self.child_only:
                evidence['0'] = parent
            for lane, remote in self.remote.items():
                row = evidence[str(lane)] = {'pid': remote.child.pid, 'physicalEvaluations': remote.evaluations,
                                             'attemptedPhysicalEvaluations': remote.attempts, **remote.displacements}
                if remote.displacement_policy:
                    row['displacementProbePolicy'] = remote.displacement_policy
                if remote.pending is None and remote.child.poll() is None and not self.base.cancelled():
                    try:
                        remote.send('finish')
                        finishing[lane] = remote
                    except (PesCancelled, OSError, PesError) as error:
                        if not self.base.cancelled():
                            row['cleanupError'] = str(error)
                            errors.append(str(error))
            deadline = monotonic() + _GRACE_SECONDS
            for lane, remote in finishing.items():
                try:
                    evidence[str(lane)].update(remote.receive(self.base, timeout=deadline - monotonic())['evidence'])
                    finished.add(lane)
                except (PesCancelled, OSError, PesError) as error:
                    if not self.base.cancelled():
                        evidence[str(lane)]['cleanupError'] = str(error)
                        errors.append(str(error))
        finally:
            unsettled = []
            for lane, remote in self.remote.items():
                row = evidence.setdefault(str(lane), {'pid': remote.child.pid})
                released = False
                try:
                    remote.close(graceful=lane in finished)
                    released = True
                except (OSError, RuntimeError, PesError) as error:
                    row['cleanupError'] = str(error)
                    errors.append(str(error))
                row['exitCode'] = remote.child.poll()
                row['resourcesReleased'] = released and row['exitCode'] is not None
                if not row['resourcesReleased']:
                    unsettled.append(remote.child.pid)
            self.statistics = dict(lanes=self.count, threadsPerLane=1, actualLanes=len(evidence),
                distribution=('zero-based displacement pair index modulo granted lane count' if self.child_only
                              else 'zero-based bead index modulo granted lane count'),
                transport='binary-float64', workers=evidence, transportHealthy=self.healthy,
                evaluationCountsComplete=len(finished) == len(self.remote),
                **({'cleanupErrors': errors} if errors else {}))
            if self.child_only:
                self.statistics['parent'] = parent
            if unsettled:
                self.cleanup_failure = PesError(f'PES path lane resources did not close: {unsettled}',
                                                'PES_RESOURCE_CLEANUP', {'workers': evidence})
                raise self.cleanup_failure

    def result_evidence(self):
        workers = tuple(self.statistics['workers'].values())
        participants = workers + (self.statistics['parent'],) if self.child_only else workers
        summed = {}
        for key in (*_COUNTS, *_DISPLACEMENT_COUNTS):
            values = [row[key] for row in participants if type(row.get(key)) is int]
            if values:
                summed[key] = sum(values)
        return {('hessianParallelism' if self.child_only else 'pathParallelism'): self.statistics, **summed}


if __name__ == '__main__':
    run_path_lane()
