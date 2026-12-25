"""Wire format for one in-flight NET evaluation per task connection."""

import json
import struct


SESSION_ACTION = 'evaluate-binary-v1'
FLOAT_BYTES = 8
REQUEST = struct.Struct('<BB')  # Derivative order, timing request.
BATCH_EG, MAX_BATCH_EG = 3, 32  # Follow the header with a bounded one-byte geometry count.
TIMING_FIRST, TIMING_OPT = 1, 2
RESPONSE = struct.Struct('<BIdd')  # Type, JSON length, energy or epoch ms, evaluator seconds.
RESULT, ERROR, STARTED, LANE_ENTERED = range(4)
CELL_NET = frozenset(('pet-mad-1.6-xs', 'pet-mad-1.6-s', 'orb-v3-omat', 'mace-mh1-omat-pbe', 'mace-mh1-oc20'))


def valid_slab_cell(model, source, options, candidate=None):
    """Two source axes, fixed normal. NET and D3 still evaluate the supplied XYZ cell."""
    import numpy as np

    flags = source.get('pbc')
    if (model not in CELL_NET or not isinstance(flags, list) or len(flags) != 3
            or not all(type(v) is bool for v in flags) or sum(flags) != 2
            or (source.get('pbcProvenance') or {}).get('kind') == 'unconfirmed'
            or not isinstance(options, dict) or options.get('enabled') is not True
            or options.get('targetPressureGpa', 0) != 0 or options.get('fixAngles', []) != []):
        return False
    normal = flags.index(False)
    axis = 'abc'[normal]
    vacuum = options.get('vacuumAxis', 'auto')
    fixed = options.get('fixAxes', [])
    mode = options.get('preset')
    if not ((mode == 'slab_inplane' and vacuum == axis and fixed == [])
            or (mode == 'lengths_only' and fixed == [axis] and vacuum in ('auto', axis))):
        return False
    ref = np.asarray(source['vectors'], dtype=float)
    rows = ref if candidate is None else np.asarray(candidate, dtype=float)
    if (rows.shape != (3, 3) or not np.isfinite(rows).all()
            or not np.allclose(rows[normal], ref[normal], rtol=1e-10, atol=1e-8)
            or np.linalg.slogdet(rows)[0] == 0):
        return False
    unit = rows / np.linalg.norm(rows, axis=1)[:, None]
    if np.any(np.abs(unit[flags] @ unit[normal]) > (1e-8 if candidate is None else 1e-8 + 1e-14)):
        return False
    return (mode != 'lengths_only' or candidate is None
            or np.allclose(unit, ref / np.linalg.norm(ref, axis=1)[:, None], rtol=0., atol=1e-8))


def encode_json(data):
    return json.dumps(data, allow_nan=False, separators=(',', ':')).encode()


def read_into(connection, buffer, check):
    pending = memoryview(buffer).cast('B')
    while len(pending):
        check()
        try:
            received = connection.recv_into(pending)
        except TimeoutError:
            continue
        if not received:
            raise ConnectionError('NET worker closed its response stream')
        pending = pending[received:]


def send_response(stream, kind, value=0., seconds=0., metadata=None):
    encoded = b'' if metadata is None else encode_json(metadata)
    stream.write(RESPONSE.pack(kind, len(encoded), value, seconds) + encoded)
