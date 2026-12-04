"""Add the physical GFN2-xTB ALPB minus gas correction to a molecular NET."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from pathlib import Path
import threading
from time import perf_counter

import numpy as np

from pes_core import PesCancelled, PesError, native_shared_failure, require
from pes_delta_alpb_process import DeltaAlpbLane
from pes_libxtb import LibXtbEvaluator


def delta_alpb_cpu_plan(total, atom_count, device, cpu_dispersion=False):
    require(type(total) is int and total > 0, 'Missing actual Δ-ALPB CPU grant')
    base_threads = max(1, total // 3) if device == 'cpu' else 1
    base_cpu = base_threads if device == 'cpu' or cpu_dispersion else 0
    plan = dict(totalThreads=total, baseThreads=base_threads, baseConcurrentCpuThreads=base_cpu,
                cpuDispersionReserved=bool(cpu_dispersion and device == 'gpu'))
    if total == 1:
        return dict(plan, gasThreads=1, alpbThreads=1, schedule='serial')
    remaining = total - base_cpu
    if remaining < 2:
        return dict(plan, gasThreads=1, alpbThreads=1, schedule='pair')
    gas = 1 if atom_count <= 100 else remaining // 2
    wet = 1 if atom_count <= 100 else remaining - gas
    return dict(plan, gasThreads=gas, alpbThreads=wet, schedule='concurrent')


class DeltaAlpbNetEvaluator:
    def __init__(self, base, request, runtime, workspace):
        self.base = base
        self.resources = ExitStack()
        state = dict(request, method='gfn2')
        self.geometry_shape = (len(request['structure']['atoms']), 3)
        self.solvent = request['solvation']['solvent']
        self.calls = 0
        self.reused_pairs = 0
        self.last_pair = None
        self.seconds = dict(gas=0., alpb=0.)
        self.last = None
        self.batch_widths = {}
        self.concurrent_batches = 0
        self._batch_sequence = 0
        self._batch_corrections = None
        self.diagnostic_runs = 0
        self.correction_stop = None
        self.correction_watcher = None
        self.correction_watcher_done = threading.Event()
        self.interrupted_lanes = []
        self.resident = runtime.get('deltaAlpbWorker') is not None
        total = request['threads']
        # Explicit external D3 may switch to CPU through the same-recipe
        # compatibility route. Reserve that lane for the entire run.
        cpu_dispersion = request.get('dispersion') is not None
        self.cpu_grant = (delta_alpb_cpu_plan(total, self.geometry_shape[0], runtime['net']['device'], cpu_dispersion)
                          if self.resident else dict(totalThreads=total, baseThreads=total, gasThreads=total,
                                                    alpbThreads=total, baseConcurrentCpuThreads=total,
                                                    cpuDispersionReserved=False, schedule='serial'))
        self.resources.callback(base.close)
        try:
            if self.resident:
                # NetEvaluator connects lazily; this is the immutable thread
                # grant actually transmitted to its base model session.
                base.request = {**request, 'threads': self.cpu_grant['baseThreads']}
            self.gas = self._calculator('gas', {**state, 'solvation': None}, runtime, workspace)
            self.wet = self._calculator('alpb', {**state, 'solvation': dict(model='alpb', solvent=self.solvent)},
                                        runtime, workspace)
            self.lanes = (self.gas, self.wet)
        except BaseException:
            self.resources.close()
            raise

    def _calculator(self, name, request, runtime, workspace):
        directory = Path(workspace) / f'net-solvation-{name}'
        directory.mkdir(exist_ok=True)
        if self.resident:
            assigned = dict(request, threads=self.cpu_grant[f'{name}Threads'])
            evaluator = DeltaAlpbLane(name, assigned, runtime, directory)
        else:
            evaluator = LibXtbEvaluator(request, runtime, directory)
        self.resources.callback(evaluator.close)
        return evaluator

    def bind(self, context):
        self.ctx = context
        self.base.bind(context)
        if not self.resident:
            for evaluator in self.lanes:
                evaluator.bind(context)

    def watch_correction_stop(self, event):
        if self.resident:
            self.correction_stop = event
            watcher = threading.Thread(target=self._watch_correction_stop, name='delta-alpb-stop', daemon=True)
            watcher.start()
            self.correction_watcher = watcher

    def _watch_correction_stop(self):
        while not self.correction_watcher_done.is_set():
            if self.correction_stop.wait(.02):
                for lane in self.lanes:
                    try:
                        if lane.interrupt():
                            self.interrupted_lanes.append(lane.name)
                    except OSError:
                        # The owner still closes the job and verifies each process exit.
                        pass
                return

    def _check(self):
        self.ctx.check_cancelled()
        if self.correction_stop is not None and self.correction_stop.is_set():
            raise PesCancelled()

    def _ready(self):
        for lane in self.lanes:
            if not lane.observed:
                lane.receive(self._check)

    def _diagnose(self, lane, positions, node_id, original):
        if original.code not in ('PES_XTB_SCC', 'PES_XTB_GEOMETRY', 'PES_XTB_EVALUATION', 'PES_LIBXTB_FAILED') \
                or native_shared_failure(str(original)):
            return
        self.diagnostic_runs += 1
        try:
            lane.submit('diagnose', positions, node=node_id)
            reply, _ = lane.receive(self._check)
            detail = reply['detail']
        except PesCancelled:
            raise
        except (OSError, ValueError, KeyError) as error:
            detail = dict(status='unavailable', message=str(error))
        original.diagnostics = dict(original.diagnostics or {}, deltaAlpbLane=lane.name, verboseDiagnostic=detail)

    def _evaluate_lanes(self, positions, node_id, base_call):
        self._ready()
        schedule = self.cpu_grant['schedule']
        raw = None
        base_error = None
        if schedule != 'concurrent':
            raw = base_call()
            self._check()
        submitted = []
        submit_error = None
        if schedule != 'serial':
            try:
                for lane in self.lanes:
                    lane.submit('evaluate', positions, node=node_id)
                    submitted.append(lane)
            except PesError as error:
                submit_error = error
        if schedule == 'concurrent' and submit_error is None:
            try:
                raw = base_call()
            except PesCancelled:
                raise
            except Exception as error:
                base_error = error
            self._check()
        results = []
        lane_error = None
        for lane in self.lanes if schedule == 'serial' else submitted:
            if schedule == 'serial':
                lane.submit('evaluate', positions, node=node_id)
            try:
                energy, gradient, seconds = lane.evaluate_result(self._check)
                results.append((energy, gradient))
                self.seconds[lane.name] += seconds
            except PesCancelled:
                raise
            except PesError as error:
                lane_error = lane_error or (lane, error)
                if schedule == 'serial':
                    break
        if base_error is not None:
            raise base_error
        if submit_error is not None:
            raise submit_error
        if lane_error is not None:
            lane, original = lane_error
            self._diagnose(lane, positions, node_id, original)
            raise original
        return raw, results

    def _correction(self, positions, node_id, base_call):
        if self.last_pair is not None:
            previous_node, previous_positions, previous_result = self.last_pair
            if previous_node == node_id and np.array_equal(previous_positions, positions):
                self.reused_pairs += 1
                return base_call(), previous_result
        self.last_pair = None
        if self.resident:
            raw, ((gas_e, gas_g), (wet_e, wet_g)) = self._evaluate_lanes(positions, node_id, base_call)
        else:
            raw = base_call()
            def calculate(lane, name):
                start = perf_counter()
                try:
                    value = lane.evaluate_node(positions, node_id=node_id)
                    return value['energyHartree'], value['gradientHartreePerBohr']
                finally:
                    self.seconds[name] += perf_counter() - start
            gas_e, gas_g = calculate(self.gas, 'gas')
            wet_e, wet_g = calculate(self.wet, 'alpb')
        gradient = np.subtract(wet_g, gas_g)
        require(np.isfinite(gradient).all(), 'Δ-ALPB returned a nonfinite gradient', 'PES_NET_SOLVATION')
        result = gas_e, wet_e, gradient
        self.calls += 1
        self.last_pair = node_id, np.asarray(positions).copy(), result
        return raw, result

    def _add(self, positions, node_id, base_call):
        try:
            self._check()
            base, (gas, alpb, gradient) = self._correction(positions, node_id, base_call)
            self._check()
        except PesCancelled as cancelled:
            self._close_cancelled(cancelled)
            raise
        return self._combine(base, (gas, alpb, gradient))

    def _close_cancelled(self, cancelled):
        try:
            self.close()
        except Exception as error:
            cancelled.diagnostics = dict(cancelled.diagnostics or {}, resourceCleanupError=str(error))

    def _combine(self, base, pair):
        gas, alpb, gradient = pair
        energy = base['energyHartree']
        corrected = energy + (alpb - gas)
        require(np.isfinite(corrected) and np.isfinite(gradient).all(), 'Δ-ALPB returned a nonfinite result',
                'PES_NET_SOLVATION')
        self.last = dict(method='delta-alpb', solvent=self.solvent, correctionDevice='cpu',
                         baseEnergyHartree=energy, gasEnergyHartree=gas, alpbEnergyHartree=alpb,
                         correctionEnergyHartree=alpb-gas)
        result = dict(base, energyHartree=corrected, netSolvation=self.last)
        if 'gradientHartreePerBohr' in base:
            result['gradientHartreePerBohr'] = base['gradientHartreePerBohr'] + gradient
        return result

    def evaluate_energy(self, positions):
        return self._add(positions, None, lambda: dict(energyHartree=self.base.evaluate_energy(positions)))['energyHartree']

    def evaluate_node(self, positions, *, node_id=None, need_bond_orders=False):
        return self._add(positions, node_id, lambda: self.base.evaluate_node(
            positions, node_id=node_id, need_bond_orders=need_bond_orders))

    def evaluate_many_nodes(self, nodes):
        nodes = list(nodes)
        return self.evaluate_many((positions for _, positions in nodes), node_ids=(node for node, _ in nodes))

    def evaluate_many(self, positions, *, node_ids=None):
        """Return an E/G result or an error for each input, in submission order.

        Named nodes retain their own SCC state as in evaluate_node. An anonymous
        batch owns temporary, independent states and releases them before return.
        """
        coordinates = list(positions)
        identities = [None] * len(coordinates) if node_ids is None else list(node_ids)
        require(len(coordinates) == len(identities), 'Δ-ALPB batch geometry and node counts differ')
        self._batch_sequence += 1
        results, pending = [None] * len(coordinates), []
        try:
            self._check()
            for index, (xyz, node_id) in enumerate(zip(coordinates, identities)):
                try:
                    require(node_id is None or isinstance(node_id, str) and node_id,
                            'Δ-ALPB batch node identity must be a nonempty string')
                    xyz = np.asarray(xyz, dtype=float)
                    require(xyz.shape == self.geometry_shape and np.isfinite(xyz).all(), 'Invalid Δ-ALPB geometry',
                            'PES_XTB_GEOMETRY')
                    temporary = node_id is None
                    if temporary:
                        node_id = ('delta-batch', self._batch_sequence, index)
                    pending.append((index, xyz.copy(), node_id, temporary))
                except PesError as error:
                    results[index] = error
                except (TypeError, ValueError, OverflowError) as error:
                    results[index] = PesError('Invalid Δ-ALPB geometry', 'PES_XTB_GEOMETRY',
                                              {'detail': str(error)})
            if not pending:
                return results
            width = len(pending)
            self.batch_widths[width] = self.batch_widths.get(width, 0) + 1
            base, corrections = self._evaluate_batch(pending)
            self._check()
            for (index, _, _, _), raw, correction in zip(pending, base, corrections):
                if isinstance(raw, Exception):
                    results[index] = raw
                elif isinstance(correction, Exception):
                    results[index] = correction
                else:
                    try:
                        results[index] = self._combine(raw, correction)
                    except PesCancelled:
                        raise
                    except PesError as error:
                        results[index] = error
            return results
        except PesCancelled as cancelled:
            self._close_cancelled(cancelled)
            raise

    def _evaluate_base_batch(self, pending):
        evaluate_many = getattr(self.base, 'evaluate_many', None)
        if not callable(evaluate_many):
            results = []
            for _, xyz, node_id, _ in pending:
                self._check()
                try:
                    results.append(self.base.evaluate_node(xyz, node_id=node_id))
                except PesCancelled:
                    raise
                except Exception as error:
                    results.append(error)
            return results
        try:
            results = evaluate_many([xyz for _, xyz, _, _ in pending])
            require(len(results) == len(pending), 'Δ-ALPB base batch result count differs from input',
                    'PES_EVALUATOR_INVALID')
            for result in results:
                if isinstance(result, PesCancelled):
                    raise result
            return results
        except PesCancelled:
            raise
        except Exception as error:
            return [error] * len(pending)

    def _evaluate_correction_batch(self, pending):
        results = []
        for _, xyz, node_id, temporary in pending:
            self._check()
            try:
                _, correction = self._correction(xyz, node_id, lambda: None)
            except PesCancelled:
                raise
            except PesError as error:
                if error.code == 'PES_SHARED_RUNTIME':
                    return results + [error] * (len(pending) - len(results))
                correction = error
            if temporary:
                try:
                    self.release_node(node_id)
                except PesCancelled:
                    raise
                except PesError as error:
                    if isinstance(correction, PesError):
                        correction.diagnostics = dict(correction.diagnostics or {},
                                                      resourceCleanupError=str(error))
                    else:
                        correction = error
                    return results + [correction] + [error] * (len(pending) - len(results) - 1)
            results.append(correction)
        return results

    def _evaluate_batch(self, pending):
        if not self.resident or self.cpu_grant['schedule'] != 'concurrent':
            base = self._evaluate_base_batch(pending)
            return base, self._evaluate_correction_batch(pending)
        if self._batch_corrections is None:
            self._batch_corrections = ThreadPoolExecutor(max_workers=1, thread_name_prefix='delta-alpb-batch')
        self.concurrent_batches += 1
        corrections = self._batch_corrections.submit(self._evaluate_correction_batch, pending)
        try:
            base = self._evaluate_base_batch(pending)
        except PesCancelled:
            # The native children can be waiting inside libxtb. Break their
            # pipes before closing or joining the correction coordinator.
            for lane in self.lanes:
                try:
                    lane.interrupt()
                except OSError:
                    pass
            try:
                corrections.result()
            except Exception:
                # The original cancellation is the terminal cause.
                pass
            raise
        return base, corrections.result()

    def release_node(self, node_id):
        if self.last_pair is not None and self.last_pair[0] == node_id:
            self.last_pair = None
        if self.resident:
            self._ready()
            for lane in self.lanes:
                lane.submit('release', node=node_id)
                lane.receive(self._check)
        else:
            for evaluator in self.lanes:
                evaluator.release_node(node_id)

    def evidence(self):
        stop = ({'correctionStop': dict(requested=self.correction_stop.is_set(), interruptedLanes=list(self.interrupted_lanes),
                                        allWorkersClosed=all(lane.closed and lane.child.poll() is not None for lane in self.lanes))}
                if self.correction_stop is not None else {})
        return dict(self.base.evidence(), **({'netSolvation': self.last} if self.last is not None else {}),
                    deltaAlpbWork=dict(completePairs=self.calls, reusedPairs=self.reused_pairs, seconds=dict(self.seconds),
                                       cpuGrant=dict(self.cpu_grant), diagnosticRuns=self.diagnostic_runs,
                                       **({'batches': dict(widths=dict(self.batch_widths), concurrent=self.concurrent_batches)}
                                          if self.batch_widths else {}),
                                       gas=dict(self.gas.observed) if self.resident else self.gas.evidence(),
                                       alpb=dict(self.wet.observed) if self.resident else self.wet.evidence(), **stop))

    def close(self):
        self.correction_watcher_done.set()
        if self.correction_watcher is not None:
            self.correction_watcher.join(timeout=.2)
        try:
            self.resources.close()
        finally:
            if self._batch_corrections is not None:
                self._batch_corrections.shutdown()
