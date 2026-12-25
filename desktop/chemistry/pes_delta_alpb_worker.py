"""Product-owned child entry point for one quiet GFN2 Δ-ALPB lane."""
import sys

# CPython 3.12 platform queries can wait indefinitely on Windows WMI.
if sys.platform == 'win32':
    sys.modules.setdefault('_wmi', None)

import ctypes
import os
from pathlib import Path
import signal
from time import perf_counter
from types import SimpleNamespace

import numpy as np

from pes_core import require
from pes_delta_alpb_process import read_packet, write_packet
from pes_libxtb import LibXtbEvaluator


def _parent_owned(parent):
    if sys.platform.startswith('linux'):
        libc = ctypes.CDLL(None, use_errno=True)
        require(libc.prctl(1, signal.SIGKILL, 0, 0, 0) == 0 and os.getppid() == parent,
                'Δ-ALPB parent exited before binding the child', 'PES_SHARED_RUNTIME')


def _node_key(value):
    if isinstance(value, list):
        return tuple(_node_key(item) for item in value)
    require(value is None or type(value) in (str, int), 'Invalid Δ-ALPB node identity')
    return value


def _observation(evaluator):
    return dict(libxtbEvaluations=evaluator.calls, coldStarts=evaluator.cold_starts,
                warmStarts=evaluator.warm_starts, attemptedLibxtbEvaluations=evaluator.invocations,
                createdElectronicNodes=evaluator.created_nodes, resetElectronicNodes=evaluator.reset_nodes,
                releasedElectronicNodes=evaluator.releases, activeElectronicNodes=len(evaluator.nodes),
                failedElectronicEvaluations=evaluator.failures, lastEvaluation=evaluator.last,
                lastElectronicFailure=evaluator.last_failure)


def _error(error):
    return dict(message=str(error), code=getattr(error, 'code', 'PES_SHARED_RUNTIME'),
                diagnostics=getattr(error, 'diagnostics', None))


def main():
    source = sys.stdin.buffer
    # Reserve a binary response stream even if the native runtime prints
    # something unexpected to its default stdout unit.
    with os.fdopen(os.dup(sys.stdout.fileno()), 'wb') as output:
        os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
        evaluator = None
        try:
            init, data = read_packet(source, 0)
            ack = dict(action=init.get('action'), serial=init.get('serial'))
            try:
                require(init.get('action') == 'init' and not data, 'Expected Δ-ALPB lane initialization')
                _parent_owned(init['parentPid'])
                request = init['request']
                evaluator = LibXtbEvaluator(request, init['runtime'], Path.cwd(), quiet_scc=True)
                evaluator.bind(SimpleNamespace(check_cancelled=lambda: None, emit=lambda *_args: None))
                write_packet(output, dict(ack, evidence=evaluator.evidence()))
            except Exception as error:
                write_packet(output, dict(ack, error=_error(error)))
                return
            shape = (len(request['structure']['atoms']), 3)
            coordinate_bytes = shape[0] * 24
            while True:
                packet, data = read_packet(source, coordinate_bytes)
                action = packet['action']
                reply = dict(action=action, serial=packet['serial'])
                if action == 'close':
                    try:
                        evaluator.close()
                        write_packet(output, dict(reply, evidence=_observation(evaluator)))
                    except Exception as error:
                        write_packet(output, dict(reply, error=_error(error)))
                    return
                try:
                    node = _node_key(packet.get('node'))
                    if action == 'release':
                        evaluator.release_node(node)
                        write_packet(output, dict(reply, evidence=_observation(evaluator)))
                        continue
                    require(action in ('evaluate', 'diagnose') and len(data) == coordinate_bytes,
                            'Invalid Δ-ALPB lane request')
                    coordinates = np.frombuffer(data, dtype='<f8').reshape(shape)
                    require(np.isfinite(coordinates).all(), 'Invalid Δ-ALPB lane geometry', 'PES_XTB_GEOMETRY')
                    if action == 'diagnose':
                        write_packet(output, dict(reply, detail=evaluator.verbose_diagnostic(coordinates, node)))
                        continue
                    started = perf_counter()
                    result = evaluator.evaluate_node(coordinates, node_id=node)
                    energy = np.asarray([result['energyHartree']], dtype='<f8')
                    gradient = np.asarray(result['gradientHartreePerBohr'], dtype='<f8', order='C')
                    write_packet(output, dict(reply, seconds=perf_counter()-started, evidence=_observation(evaluator)),
                                 energy.tobytes()+gradient.tobytes())
                except Exception as error:
                    write_packet(output, dict(reply, error=_error(error), evidence=_observation(evaluator)))
        except EOFError:
            pass
        finally:
            if evaluator is not None:
                evaluator.close()


if __name__ == '__main__':
    main()
