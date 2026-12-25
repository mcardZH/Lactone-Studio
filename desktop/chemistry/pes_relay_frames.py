"""Frame identity and ordered prefixes for in-process PES handoffs."""


class RelayTail:
    def __init__(self, request, prefix, emit, *, repeats_seed=False):
        self.run_id = request['runIdentity']['runId']
        self.prefix = prefix
        self.emit = emit
        self.repeats_seed = repeats_seed
        self.offset = prefix[-1]['step'] + (0 if repeats_seed else 1)

    def frame(self, item):
        step = self.offset + item['step']
        return {**item, 'step': step, 'id': f"{self.run_id}:{item['seriesId']}:{step}"}

    def observe(self, kind, payload):
        if kind == 'frame':
            if self.repeats_seed and payload['step'] == 0:
                return
            payload = self.frame(payload)
        elif kind == 'progress' and self.repeats_seed and payload.get('stage') == 'opt':
            payload = {**payload, **{key: value + self.offset for key, value in payload.items()
                                     if key in ('completed', 'total') and value is not None}}
        self.emit(kind, payload)

    def merge(self, result):
        ids = {}
        frames = list(self.prefix)
        for item in result.get('frames', ()):
            if self.repeats_seed and item['step'] == 0:
                ids[item['id']] = self.prefix[-1]['id']
                continue
            frame = self.frame(item)
            ids[item['id']] = frame['id']
            frames.append(frame)
        merged = {**result, 'frames': frames}
        if result.get('series'):
            merged['series'] = [
                ({**series, 'frameIds': [item['id'] for item in frames if item['seriesId'] == series['id']]}
                 if 'frameIds' in series else series) for series in result['series']
            ]
        hessian = result.get('hessian')
        if hessian and hessian.get('frameId') in ids:
            merged['hessian'] = {**hessian, 'frameId': ids[hessian['frameId']]}
        return merged
