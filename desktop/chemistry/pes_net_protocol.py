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
