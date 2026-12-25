"""Task-scoped client of the disposable application-owned NET broker."""

import json
import math
import os
import socket
import time

import numpy as np

from pes_core import PesCancelled, PesError
from pes_net_identity import read_identity
from pes_net_protocol import (BATCH_EG, ERROR, LANE_ENTERED, MAX_BATCH_EG, REQUEST, RESPONSE, RESULT,
                              SESSION_ACTION, STARTED, TIMING_FIRST, TIMING_OPT, encode_json, read_into)
from pes_net_workload import gradient_workload, supports_analytic_hessian


_FP32_MOLECULAR_ENGINES = frozenset(('aimnet2', 'aimnet2-nse', 'aimnet2-rxn', 'orbmol-v2'))


def optimization_energy_resolution(model, device, precision, energy):
    """An optimizer observation scale in Eh for the actual NET arithmetic."""
    if precision is None:
        if model not in _FP32_MOLECULAR_ENGINES:
            return 0.
    elif not str(precision).removeprefix('torch.').startswith('float32'):
        return 0.
    if model == 'orbmol-v2' and device == 'gpu':
        # Repeated/direct probes on the native CUDA route show absolute
        # small-step variation even though the final sum has a float64 wire type.
        return 1.e-4
    _, exponent = math.frexp(abs(energy))
    return min(1.e-4, max(2.e-6, math.ldexp(1., exponent - 23)))


class NetEvaluator:
    def __init__(self, request, descriptor):
        self.descriptor = descriptor
        self.request = request
        self.ctx = None
        self.calls = dict(e=0, eg=0, hessian=0)
        self.last = {}
        self._first_evaluation_seen = False
        self._socket = None
        self._connections = 0
        self._round_trip_seconds = 0.
        self._broker_seconds = 0.
        self._optimization_observations = 0
        self._batch_width_counts = {}
        self._solvation_evaluation_counts = {}
        self._dispersion_prime_counts = dict(hits=0, fallbacks=0)
        self._last_batch = None
        self._gpu_batch_state = None
        self._reported_gpu_batch = None
        self._reported_gpu_memory = False
        self._wire_identity = None
        self._gradient_rows_dispatched = 0
        self._hessian_active = None

    def bind(self, context):
        self.ctx = context

    def _check(self):
        if self.ctx is not None:
            self.ctx.check_cancelled()

    def _free_dofs(self):
        space = getattr(self.ctx, 'constraints', None)
        return getattr(space, 'free', None)

    def _active_dofs(self):
        free = self._free_dofs()
        return tuple(range(3 * len(self.request['structure']['atoms']))) if free is None else tuple(map(int, free))

    def _workload(self):
        free = self._free_dofs()
        active_count = 3 * len(self.request['structure']['atoms']) if free is None else len(free)
        return gradient_workload(self.request, self.descriptor['model'], periodic=bool(self.descriptor.get('periodic')),
                                 active_dofs=active_count)

    def _hessian_capable(self):
        return supports_analytic_hessian(self.request, self.descriptor['model'],
                                         periodic=bool(self.descriptor.get('periodic')))

    def _connect(self):
        d = self.descriptor
        charge = int(self.request['charge'])
        mult = self.request.get('multiplicity')
        if mult is None:
            mult = int(self.request.get('uhf') or 0) + 1
        packet = dict(action=SESSION_ACTION, token=d['token'], model=d['model'], weightSha256=d['weightSha256'],
                      identityDeltaVersion=1,
                      charge=charge, multiplicity=mult, threads=self.request.get('threads', 1),
                      elements=[atom['element'] for atom in self.request['structure']['atoms']])
        if self.request.get('operation') == 'singlepoint' and self.request.get('algorithm') == 'energy':
            packet['singlepointEnergyOnly'] = True
        if 'dispersion' in self.request:
            packet['dispersion'] = self.request['dispersion']
        medium = self.request.get('solvation')
        if medium and medium.get('model') == 'anysolv':
            packet['solvation'] = medium
        workload = self._workload()
        packet['gradientCeiling'] = max(0, workload.ceiling - self._gradient_rows_dispatched)
        packet['gradientWorkHint'] = max(0, workload.hint - self._gradient_rows_dispatched)
        if d['device'] == 'gpu':
            packet['netGpuBatchLimit'] = self.request.get('parameters', {}).get('netGpuBatchLimit', 'auto')
        if self._hessian_capable():
            active = self._hessian_active = self._active_dofs()
            if len(active) != len(packet['elements']) * 3:
                packet['hessianActiveDofs'] = active
        if (self.request.get('cellOpt') or {}).get('enabled') is True:
            packet['cellStress'] = True
        if d.get('periodic'):
            cell = self.request['structure']['cell']
            if (cell.get('pbcProvenance') or {}).get('kind') == 'unconfirmed':
                raise PesError('周期 NET 需要已确认的周期方向。', 'PES_NET_INPUT')
            packet['cell'] = dict(vectors=cell['vectors'], pbc=cell['pbc'])
            if packet.get('cellStress') and not all(cell['pbc']):
                packet['slabCellOpt'] = self.request['cellOpt']
        connection = socket.create_connection(('127.0.0.1', d['port']), timeout=5)
        self._socket = connection
        self._connections += 1
        connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        connection.sendall(encode_json(packet) + b'\n')

    def _receive(self, order, shape, observation):
        connection = self._socket
        header = bytearray(RESPONSE.size)
        while True:
            read_into(connection, header, self._check)
            kind, count, value, seconds = RESPONSE.unpack(header)
            metadata = bytearray(count)
            read_into(connection, metadata, self._check)
            data = json.loads(metadata) if metadata else None
            if kind == LANE_ENTERED and observation is not None and isinstance(data, dict):
                self.ctx.emit('optimization-timing', dict(phase='net-lane-entered',
                              evaluation=observation['evaluation'], **data))
                continue
            if kind != STARTED:
                break
            if self.ctx is not None and not self._first_evaluation_seen:
                self._first_evaluation_seen = True
                self.ctx.emit('evaluation-started', dict(physicalEvaluationStartedAtMs=value,
                              backend=self.descriptor['model'], clockSource='native-boundary'))
            if observation is not None and isinstance(data, dict):
                observation['brokerSetupMs'] = data['brokerSetupMs']
                self.ctx.emit('optimization-timing', dict(phase='net-physical-started', evaluation=observation['evaluation'],
                              physicalEvaluationStartedAtMs=value, **data))
        if kind == ERROR and isinstance(data, dict):
            return data, seconds
        if kind != RESULT or (data is not None and not isinstance(data, dict)):
            raise ValueError('NET worker returned an invalid response')
        self._wire_identity = read_identity(connection, data, self._wire_identity, self._check)
        data = dict(self._wire_identity) if self._wire_identity is not None else None
        result = dict(energyHartree=value)
        if order:
            forces = np.empty(shape, dtype='<f8')
            read_into(connection, forces, self._check)
            if not np.isfinite(forces).all():
                raise ValueError('NET worker returned non-finite gradients')
            result['gradientHartreePerBohr'] = forces
        if order == 2:
            size = shape[0] * shape[1]
            returned = data.get('hessianActiveDofs') if data is not None else None
            if returned is not None:
                expected_active = self._hessian_active if self._hessian_active is not None else self._active_dofs()
                if (not isinstance(returned, list) or not all(type(axis) is int for axis in returned)
                        or tuple(returned) != expected_active):
                    raise ValueError('NET worker returned unexpected Hessian coordinate identities')
                size = len(returned)
                result['hessianActiveDofs'] = returned
            matrix = np.empty((size, size), dtype='<f8')
            read_into(connection, matrix, self._check)
            if not np.isfinite(matrix).all():
                raise ValueError('NET worker returned a non-finite Hessian')
            result['matrixHartreePerBohr2'] = matrix
            evidence = data.get('hessianEvidence') if data is not None else None
            if isinstance(evidence, dict):
                result['hessianEvidence'] = evidence
        if not np.isfinite(value):
            raise ValueError('NET worker returned a non-finite energy')
        dispersion = data.get('netDispersion') if data is not None else None
        solvation = data.get('netSolvation') if data is not None else None
        medium = self.request.get('solvation') or {}
        base_energy = value
        if medium.get('model') == 'anysolv':
            permitted_solvation_devices = ('cuda', 'mps') if self.descriptor['device'] == 'gpu' else ('cpu',)
            if (not isinstance(solvation, dict) or solvation.get('method') != 'anysolv'
                    or solvation.get('solvent') != medium['solvent']
                    or ('descriptors' in medium and solvation.get('descriptors') != medium['descriptors'])
                    or solvation.get('correctionDevice') not in permitted_solvation_devices
                    or not all(type(solvation.get(key)) in (float, int) and np.isfinite(solvation[key])
                               for key in ('baseEnergyHartree', 'correctionEnergyHartree'))
                    or not np.isclose(value, solvation['baseEnergyHartree'] + solvation['correctionEnergyHartree'],
                                      rtol=0., atol=1.e-10)):
                raise ValueError('NET worker did not return the requested AnySolv energy components')
            base_energy = solvation['baseEnergyHartree']
            result['netSolvation'] = solvation
        elif solvation is not None:
            raise ValueError('NET worker returned an unexpected solvation correction')
        expected = self.request.get('dispersion')
        if expected is not None:
            method = expected.get('method', 'pbe-d3-bj')
            permitted_primary = ('cuda', 'mps') if self.descriptor['device'] == 'gpu' else ('cpu',)
            primary = data.get('device') if data is not None else None
            correction = dispersion.get('device') if isinstance(dispersion, dict) else None
            permitted = ('cpu', 'cuda') if primary == 'cuda' and method != 'rpbe-d3-zero' else ('cpu',)
            library = {'cpu': ('simple-dftd3', '1.4.0'), 'cuda': ('nvalchemi-toolkit-ops', '0.5.0')}
            local_python = self.descriptor.get('localPython') is True or os.environ.get('ES_NET_LOCAL_PYTHON') == '1'
            lib = dispersion.get('library') if isinstance(dispersion, dict) else None
            lib_ver = dispersion.get('libraryVersion') if isinstance(dispersion, dict) else None
            valid_library = (
                lib == 'simple-dftd3' and isinstance(lib_ver, str) and bool(lib_ver.strip())
                if local_python and correction == 'cpu'
                else correction in library and (lib, lib_ver) == library[correction]
            )
            if (not isinstance(dispersion, dict) or dispersion.get('method') != expected.get('method', 'pbe-d3-bj')
                    or primary not in permitted_primary or correction not in permitted
                    or not valid_library
                    or any(dispersion.get(key) != expected[key] for key in ('pairCutoffAngstrom', 'coordinationCutoffAngstrom'))
                    or not all(type(dispersion.get(key)) in (float, int) and np.isfinite(dispersion[key])
                               for key in ('modelEnergyHartree', 'dispersionEnergyHartree'))
                    or not np.isclose(base_energy, dispersion['modelEnergyHartree'] + dispersion['dispersionEnergyHartree'],
                                      rtol=0., atol=1.e-10)):
                raise ValueError('NET worker did not return the requested D3 energy components')
            result['netDispersion'] = dispersion
            base_energy = dispersion['modelEnergyHartree']
        elif dispersion is not None:
            raise ValueError('NET worker returned an unexpected external D3 correction')
        if data is not None:
            solvent_mode = data.get('netSolvationEvaluationMode')
            if solvent_mode in ('eager', 'cuda-graph', 'batch-eager', 'batch-warp-eager', 'warp-eager'):
                counts = self._solvation_evaluation_counts
                counts[solvent_mode] = counts.get(solvent_mode, 0) + 1
            if solvation is not None:
                for key in ('netSolvationEvaluationMode', 'netSolvationExecutionMode'):
                    if key in data:
                        result[key] = data[key]
            d3_timing = data.get('netDispersionTiming') or {}
            for key, counter in (('coldPrimeHit', 'hits'), ('coldPrimeFallback', 'fallbacks')):
                if d3_timing.get(key) is True:
                    self._dispersion_prime_counts[counter] += 1
            self._last_batch = data.pop('microbatch', None)
            self._gpu_batch_state = data.pop('batchState', None)
            stress = data.pop('stressEvAng3', None)
            if stress is not None:
                stress = np.asarray(stress, dtype=float)
                if stress.shape != (3, 3) or not np.isfinite(stress).all():
                    raise ValueError('NET worker returned invalid stress')
                result['stressEvAng3'] = stress
            self.last = data
        if order == 1 and self._last_batch is not None:
            width = str(self._last_batch['size'])
            self._batch_width_counts[width] = self._batch_width_counts.get(width, 0) + 1
        if order == 1 and data is not None:
            resolution = optimization_energy_resolution(self.descriptor['model'], self.descriptor['device'],
                                                        data.get('precision'), base_energy)
            if resolution:
                result['energyResolutionHartree'] = resolution
        if order == 1 and self.ctx is not None and self.descriptor['device'] == 'gpu':
            observed = self._gpu_batch_state or dict(size=self._last_batch['size'] if self._last_batch is not None else 1)
            memory_limited = not self._reported_gpu_memory and (
                self.last.get('gpuMemoryLimited') is True
                or self._last_batch is not None and self._last_batch.get('memoryLimited') is True)
            if memory_limited:
                self._reported_gpu_memory = True
            if memory_limited or observed != self._reported_gpu_batch:
                self._reported_gpu_batch = observed
                self.ctx.emit('net-batch', {**observed, **({'memoryLimited': True} if memory_limited else {})})
        return result, seconds

    def _evaluate(self, positions, order, *, cell=None):
        xyz = np.asarray(positions, dtype='<f8', order='C')
        if xyz.shape != (len(self.request['structure']['atoms']), 3):
            raise PesError('无效的 NET 构型。', 'PES_NET_INPUT')
        start = time.perf_counter()
        observation = None
        try:
            self._check()
            timing = TIMING_FIRST if self.ctx is not None and not self._first_evaluation_seen else 0
            # Retain individual start-up observations for the first physical
            # call and the first subsequent call. The transport totals cover
            # the entire run without emitting an event for every trial.
            if (self.ctx is not None and self.request.get('operation') == 'opt'
                    and not self.request.get('parameters', {}).get('batchFinalOnly')
                    and self._optimization_observations < 2):
                self._optimization_observations += 1
                observation = dict(evaluation=self._optimization_observations)
                timing = TIMING_OPT
                self.ctx.emit('optimization-timing', dict(phase='net-dispatched', **observation))
            if self._socket is None:
                self._connect()
            connection = self._socket
            connection.settimeout(5)
            connection.sendall(REQUEST.pack(order, timing))
            connection.sendall(memoryview(xyz).cast('B'))
            if cell is not None:
                connection.sendall(memoryview(np.ascontiguousarray(cell, dtype='<f8')).cast('B'))
            if order == 1:
                self._gradient_rows_dispatched += 1
            connection.settimeout(.25)
            result, seconds = self._receive(order, xyz.shape, observation)
        except PesCancelled:
            self.close()
            raise
        except (OSError, ValueError) as error:
            self.close()
            raise PesError(f'NET 工作进程通信失败。{error}', 'PES_NET_TRANSPORT') from error
        round_trip = time.perf_counter() - start
        self._round_trip_seconds += round_trip
        self._broker_seconds += seconds
        if observation is not None:
            setup = observation.get('brokerSetupMs')
            self.ctx.emit('optimization-timing', dict(phase='net-returned', evaluation=observation['evaluation'],
                          roundTripMs=round_trip * 1000, brokerMs=seconds * 1000, ok=not result.get('error'),
                          **({'physicalMs': max(0., seconds * 1000 - setup)} if setup is not None else {})))
        if result.get('error'):
            raise PesError(result['error'], result.get('code', 'PES_NET_EVALUATION'))
        self.calls[['e', 'eg', 'hessian'][order]] += 1
        return result

    def evaluate_cell(self, positions, cell):
        result = self._evaluate(positions, 1, cell=cell)
        if 'stressEvAng3' not in result:
            raise PesError('NET 工作进程未返回变晶应力。', 'PES_NET_EVALUATION')
        return result

    def evaluate_energy(self, positions):
        return self._evaluate(positions, 0)['energyHartree']

    def evaluate_node(self, positions, node_id=None, need_bond_orders=False):
        if need_bond_orders:
            raise PesError('NET 不提供 Mayer 键级。', 'PES_NET_CAPABILITY')
        result = self._evaluate(positions, 1)
        fields = ('energyHartree', 'gradientHartreePerBohr', 'netDispersion', 'netSolvation',
                  'netSolvationEvaluationMode', 'netSolvationExecutionMode', 'energyResolutionHartree')
        return {key: result[key] for key in fields if key in result}

    def evaluate_many(self, positions):
        results = []
        for offset in range(0, len(positions), MAX_BATCH_EG):
            chunk = positions[offset:offset + MAX_BATCH_EG]
            if len(chunk) == 1:
                try:
                    results.append(self.evaluate_node(chunk[0]))
                except PesCancelled:
                    raise
                except PesError as error:
                    results.append(error)
                continue
            self._evaluate_many_chunk(chunk, results)
        return results

    def _evaluate_many_chunk(self, positions, results):
        xyz = np.asarray(positions, dtype='<f8', order='C')
        shape = (len(self.request['structure']['atoms']), 3)
        start, previous_count = time.perf_counter(), len(results)
        try:
            self._check()
            if self._socket is None:
                self._connect()
            connection = self._socket
            connection.settimeout(5)
            timing = TIMING_FIRST if self.ctx is not None and not self._first_evaluation_seen else 0
            connection.sendall(REQUEST.pack(BATCH_EG, timing) + bytes((len(xyz),)))
            connection.sendall(memoryview(xyz).cast('B'))
            self._gradient_rows_dispatched += len(xyz)
            connection.settimeout(.25)
            for _ in xyz:
                result, seconds = self._receive(1, shape, None)
                self._broker_seconds += seconds
                if result.get('error'):
                    results.append(PesError(result['error'], result.get('code', 'PES_NET_EVALUATION')))
                else:
                    self.calls['eg'] += 1
                    results.append(result)
        except PesCancelled:
            self.close()
            raise
        except (OSError, ValueError) as error:
            self.close()
            missing = len(xyz) - (len(results) - previous_count)
            results.extend(PesError(f'NET 工作进程通信失败。{error}', 'PES_NET_TRANSPORT') for _ in range(missing))
        finally:
            self._round_trip_seconds += time.perf_counter() - start

    def physical_hessian(self, positions, step):
        if not self._hessian_capable():
            return None  # The shared driver differences this model's physical gradients.
        active = self._active_dofs()
        if self._socket is not None and self._hessian_active != active:
            self.close()
        try:
            result = self._evaluate(positions, 2)
        except PesError as error:
            corrected = 'dispersion' in self.request or (self.request.get('solvation') or {}).get('model') == 'anysolv'
            if error.code != 'PES_NET_HESSIAN_UNSUPPORTED' and (corrected or error.code != 'PES_NET_HESSIAN_NUMERICAL'):
                raise
            return None
        matrix = np.asarray(result['matrixHartreePerBohr2'], dtype=float)
        full_size = np.size(positions)
        compact = result.get('hessianActiveDofs') is not None
        if matrix.shape != (len(active) if compact else full_size,) * 2 or not np.isfinite(matrix).all():
            raise PesError('NET Hessian 维度或数值无效。', 'PES_NET_HESSIAN')
        if not compact and len(active) != full_size:
            matrix = matrix[np.ix_(active, active)]
        asymmetry = float(np.max(np.abs(matrix - matrix.T), initial=0.))
        if self.ctx is not None:
            metadata = dict(derivativeMethod='net-autograd-active' if compact else 'net-autograd-full',
                            derivativeEvaluations=0, nativeHessianCalls=0)
            metadata.update(result.get('hessianEvidence', {}))
            self.ctx.last_hessian = dict(metadata, netHessianCalls=1, energyHartree=result['energyHartree'],
                                         maximumRawAntisymmetryHartreePerBohr2=asymmetry)
        return .5 * (matrix + matrix.T), asymmetry

    def evidence(self):
        d = self.descriptor
        runtime = dict(self.last)
        dispersion = runtime.pop('netDispersion', None)
        solvation = runtime.pop('netSolvation', None)
        workload = self._workload()
        runtime.pop('hessianActiveDofs', None)
        runtime.pop('hessianEvidence', None)
        if self._solvation_evaluation_counts:
            runtime['netSolvationEvaluationCounts'] = dict(self._solvation_evaluation_counts)
        if any(self._dispersion_prime_counts.values()):
            runtime['netDispersionPrimeCounts'] = dict(self._dispersion_prime_counts)
        return {**{key: d[key] for key in ('assetId', 'head', 'publisher', 'source', 'license', 'weightDistribution')
                   if d.get(key) is not None},
                'engine': d['model'], 'version': d['version'], 'weightSha256': d['weightSha256'],
                **({'netDispersion': dispersion} if dispersion is not None else {}),
                **({'netSolvation': solvation} if solvation is not None else {}),
                'device': d['device'], 'netCalls': dict(self.calls), 'netRuntime': runtime,
                'netGradientWorkload': dict(upperBound=workload.ceiling, plannedRowsHint=workload.hint,
                                            dispatched=self._gradient_rows_dispatched, source=workload.source),
                'netTransport': dict(protocol=SESSION_ACTION, connections=self._connections,
                                     roundTripSeconds=self._round_trip_seconds, brokerSeconds=self._broker_seconds,
                                     gradientBatchWidths=dict(self._batch_width_counts),
                                     lastGradientBatch=self._last_batch)}

    def close(self):
        self._wire_identity = None
        self._hessian_active = None
        if self._socket is not None:
            self._socket.close()
            self._socket = None
