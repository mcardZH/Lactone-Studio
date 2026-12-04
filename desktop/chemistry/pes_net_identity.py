"""Per-connection result identity and binary per-geometry energy components."""

from struct import Struct

from pes_net_protocol import read_into


_COMPONENTS = (
    ('netDispersion', ('modelEnergyHartree', 'dispersionEnergyHartree')),
    ('netSolvation', ('baseEnergyHartree', 'correctionEnergyHartree')),
)
_PAIR = Struct('<dd')


def encode_identity(current, previous):
    if previous is None:
        return current, b''
    static = dict(current)
    prior = dict(previous)
    mask = 0
    values = bytearray()
    for bit, (section, fields) in enumerate(_COMPONENTS):
        if section not in current:
            continue
        source = current[section]
        static[section] = {k: v for k, v in source.items() if k not in fields}
        if section in previous:
            prior[section] = {k: v for k, v in previous[section].items() if k not in fields}
        mask |= 1 << bit
        values.extend(_PAIR.pack(*(source[k] for k in fields)))
    changed = {k: v for k, v in static.items() if k not in prior or prior[k] != v}
    removed = [k for k in prior if k not in static]
    if not (mask or changed or removed):
        return None, b''
    delta = {'identityDelta': 1}
    if mask:
        delta['components'] = mask
    if changed:
        delta['set'] = changed
    if removed:
        delta['remove'] = removed
    return delta, values


def read_identity(connection, metadata, previous, check):
    if metadata is None:
        return previous
    if 'identityDelta' not in metadata:
        return metadata
    mask = metadata.get('components', 0)
    if (metadata['identityDelta'] != 1 or previous is None or type(mask) is not int
            or not 0 <= mask < (1 << len(_COMPONENTS))):
        raise ValueError('Invalid NET result identity delta')
    current = dict(previous)
    for key in metadata.get('remove', ()):
        current.pop(key, None)
    current.update(metadata.get('set', {}))
    for bit, (section, fields) in enumerate(_COMPONENTS):
        if mask & (1 << bit):
            pair = bytearray(_PAIR.size)
            read_into(connection, pair, check)
            current[section] = {**current[section], **dict(zip(fields, _PAIR.unpack(pair), strict=True))}
    return current
