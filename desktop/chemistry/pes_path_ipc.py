"""Private PES path pipe using the A27 framed JSON metadata and float64 payload."""

import json
from math import prod

import numpy as np

from pes_delta_alpb_process import _HEADER


_ACTIONS = frozenset(('start', 'finish', 'evaluate', 'release', 'fsm', 'displace', 'displace-row'))
_DTYPE = np.dtype('<f8')


def _exact(stream, size, *, eof=False):
    # Don't allocate an advertised length up front. Read bounded blocks even
    # for the one startup packet carrying the full accepted request.
    data = bytearray()
    while len(data) < size:
        remaining = size - len(data)
        block = stream.read(min(remaining, 65536))
        if not block:
            if eof and not data:
                return None
            raise EOFError('Truncated PES path lane packet')
        data.extend(block)
    return data


def _metadata_value(value):
    if isinstance(value, np.generic):
        return value.item()
    if isinstance(value, np.ndarray):
        # Retain structured native diagnostics. Coordinates, energies and
        # gradients are lifted out before metadata is encoded.
        return value.tolist()
    raise TypeError(f'Unexpected PES lane metadata value {type(value).__name__}')


def _invalid_constant(value):
    raise ValueError(f'Invalid PES path lane metadata constant: {value}')


class _WriteNumbers:
    def __init__(self):
        self.parts = []

    def __call__(self, value, shape):
        array = np.asarray(value, dtype=_DTYPE, order='C')
        if array.shape != shape or not np.isfinite(array).all():
            raise ValueError('Invalid PES path lane numeric value')
        self.parts.append(array.tobytes())
        return None


class _ReadNumbers:
    def __init__(self, stream, size):
        self.stream, self.remaining = stream, size

    def __call__(self, marker, shape):
        count = prod(shape)
        size = count * _DTYPE.itemsize
        if marker is not None or size > self.remaining:
            raise ValueError('Invalid PES path lane numeric field or payload size')
        self.remaining -= size
        array = np.frombuffer(_exact(self.stream, size), dtype=_DTYPE).reshape(shape)
        if not np.isfinite(array).all():
            raise ValueError('Nonfinite PES path lane numeric value')
        if not shape:
            return float(array)
        array.flags.writeable = False
        return array


class _PayloadLength:
    def __init__(self):
        self.size = 0

    def __call__(self, marker, shape):
        if marker is not None:
            raise ValueError('Invalid PES path lane numeric field')
        self.size += prod(shape) * _DTYPE.itemsize


def _reply_size_limit(action, atom_count, expected_nodes):
    if action in ('start', 'finish', 'release', 'displace'):
        return 0
    if atom_count is None:
        return None
    energy_gradient_words = 1 + 3 * atom_count
    if action == 'fsm':
        row_words = 2 * energy_gradient_words
    else:
        row_words = energy_gradient_words + atom_count**2  # Optional bond orders.
        if action == 'displace-row':
            return 2 * row_words * _DTYPE.itemsize
    return None if expected_nodes is None else len(expected_nodes) * row_words * _DTYPE.itemsize


def _eg(value, numbers, shape):
    result = dict(value)
    result['energyHartree'] = numbers(result['energyHartree'], ())
    result['gradientHartreePerBohr'] = numbers(result['gradientHartreePerBohr'], shape)
    if 'bondOrders' in result:
        result['bondOrders'] = numbers(result['bondOrders'], (shape[0], shape[0]))
    return result


def _fsm_value(value, numbers, shape):
    xyz, energy, details = value
    return numbers(xyz, shape), numbers(energy, ()), details


def _convert(packet, atom_count, numbers, *, reply):
    if (not isinstance(packet, dict) or packet.get('action') not in _ACTIONS
            or type(packet.get('serial')) is not int or packet['serial'] < 1):
        raise ValueError('Invalid PES path lane message identity')
    action = packet['action']
    if action == 'displace-row' and not reply:
        raise ValueError('Hessian displacement rows can only be replies')
    if action in ('start', 'finish'):
        return packet
    if type(atom_count) is not int or atom_count < 1:
        raise ValueError('PES path lane missing accepted geometry shape')

    shape = atom_count, 3
    key = 'rows' if reply else 'nodes'
    if not isinstance(packet.get(key), list):
        raise ValueError('Invalid PES path lane rows')
    result = dict(packet)
    if not reply and action == 'displace':
        result['reference'] = numbers(result['reference'], shape)
        result['delta'] = numbers(result['delta'], ())
    transformed = []
    for item in packet[key]:
        if not isinstance(item, dict) or not isinstance(item.get('nodeId'), str) or not item['nodeId']:
            raise ValueError('Invalid PES path lane node identity')
        row = dict(item)
        if reply:
            if ('error' in row) == ('value' in row):
                raise ValueError('Invalid PES path lane outcome')
            if 'value' in row and action == 'evaluate':
                row['value'] = _eg(row['value'], numbers, shape)
            if 'value' in row and action in ('displace', 'displace-row'):
                plus, minus = row['value']
                row['value'] = _eg(plus, numbers, shape), _eg(minus, numbers, shape)
            if action == 'fsm':
                if 'value' in row:
                    row['value'] = _fsm_value(row['value'], numbers, shape)
                if row.get('partial') is not None:
                    xyz, energy = row['partial']
                    row['partial'] = numbers(xyz, shape), numbers(energy, ())
        elif action in ('evaluate', 'fsm'):
            row['xyz'] = numbers(row['xyz'], shape)
            if action == 'fsm':
                # The normal chart accepts either a flat vector or N×3.
                tangent = row['tangent']
                if isinstance(numbers, _WriteNumbers):
                    tangent = np.asarray(tangent, dtype=_DTYPE).reshape(shape)
                row['tangent'] = numbers(tangent, shape)
        transformed.append(row)
    result[key] = transformed
    return result


def write_message(stream, packet, atom_count, *, reply=False):
    numbers = _WriteNumbers()
    metadata = _convert(packet, atom_count, numbers, reply=reply)
    encoded = json.dumps(metadata, separators=(',', ':'), allow_nan=False,
                         default=_metadata_value).encode('utf-8')
    stream.write(_HEADER.pack(len(encoded), sum(map(len, numbers.parts))))
    stream.write(encoded)
    for part in numbers.parts:
        stream.write(part)
    stream.flush()


def read_message(stream, atom_count, *, reply=False, expected=None, expected_nodes=None):
    header = _exact(stream, _HEADER.size, eof=True)
    if header is None:
        return None
    metadata_size, payload_size = _HEADER.unpack(header)
    if not metadata_size or payload_size % _DTYPE.itemsize:
        raise ValueError('Invalid PES path lane frame length')
    if reply and expected:
        limit = _reply_size_limit(expected[0], atom_count, expected_nodes)
        if limit is not None and payload_size > limit:
            raise ValueError('PES path lane numeric payload exceeds the requested shape')
    metadata = json.loads(_exact(stream, metadata_size), parse_constant=_invalid_constant)
    if expected and (not isinstance(metadata, dict) or (metadata.get('action'), metadata.get('serial')) != expected):
        raise ValueError('PES path lane reply identity changed')
    if expected_nodes is not None:
        rows = metadata.get('rows') if isinstance(metadata, dict) else None
        if (not isinstance(rows, list) or len(rows) != len(expected_nodes)
                or any(not isinstance(row, dict) or row.get('nodeId') != node
                       for row, node in zip(rows, expected_nodes, strict=True))):
            raise ValueError('PES path lane returned a different set of scientific nodes')
    length = _PayloadLength()
    _convert(metadata, atom_count, length, reply=reply)
    if payload_size != length.size:
        raise ValueError('PES path lane numeric payload does not match its fields')
    if not payload_size:
        return metadata
    return _convert(metadata, atom_count, _ReadNumbers(stream, payload_size), reply=reply)
