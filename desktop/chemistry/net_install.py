"""Install pinned NET files with the PES embedded interpreter."""
import sys

# CPython 3.12 platform queries can wait indefinitely on Windows WMI.
if sys.platform == 'win32':
    sys.modules.setdefault('_wmi', None)

import hashlib
from concurrent.futures import ThreadPoolExecutor
import importlib.metadata
import importlib.util
import json
import marshal
import os
from pathlib import Path, PurePosixPath
import re
import stat
import tarfile
import threading
import time
import warnings
import zipfile


BACKEND_MODULES = {
    'aimnet': 'aimnet.calculators',
    'mace-torch': 'mace.calculators',
    'orb-models': 'orb_models.forcefield.inference.calculator',
    'upet': 'upet.ase',
    'anysolv': 'anysolv.model',
}


def ordinary(path, directory=False, *, managed=True):
    native = native_file(path)
    attributes = native.lstat()
    mode_ok = stat.S_ISDIR(attributes.st_mode) if directory else stat.S_ISREG(attributes.st_mode)
    junction = getattr(attributes, 'st_reparse_tag', 0) == getattr(stat, 'IO_REPARSE_TAG_MOUNT_POINT', -1)
    # Cloud files can have a reparse tag without redirecting to another path.
    # A user-selected input may have an aliased parent. Managed files may not.
    if not mode_ok or junction or (managed and plain_path(native.resolve(strict=True)) != plain_path(native)):
        raise ValueError('NET 安装路径包含链接或非普通文件。')
    return attributes


def member(root, name):
    parts = name.split('/')
    if any(not part or part in ('.', '..') or any(char in part for char in '\\:') for part in parts):
        raise ValueError('NET 文件路径无效。')
    return root.joinpath(*PurePosixPath(name).parts)


def plain_path(path):
    value = str(path)
    if os.name != 'nt':
        return Path(path)
    value = value.replace('/', '\\')
    if value[:8].lower() == '\\\\?\\unc\\':
        value = '\\\\' + value[8:]
    elif value.startswith('\\\\?\\'):
        value = value[4:]
    plain = Path(value)
    if value.startswith('\\\\.\\') or not plain.is_absolute() or '..' in plain.parts:
        raise ValueError('NET 安装路径必须是规范的绝对文件路径。')
    return Path(os.path.abspath(plain))


def native_path(path):
    value = str(plain_path(path))
    if os.name != 'nt':
        return value
    if value.startswith('\\\\'):
        return '\\\\?\\UNC\\' + value[2:]
    return '\\\\?\\' + value


def native_file(path):
    return Path(native_path(path))


def resolved_path(path):
    return plain_path(native_file(path).resolve(strict=True))


def publish(prepared, destination, key, receipt_name):
    """A completed component may already have been published by another ES process."""
    ordinary(destination.parent, directory=True)
    delays = (0, 0.05, 0.15, 0.4, 0.8, 1.4)
    for attempt, delay in enumerate(delays):
        if delay:
            time.sleep(delay)
        try:
            os.rename(native_path(prepared), native_path(destination))
            return
        except OSError as error:
            if destination.exists():
                ordinary(destination, directory=True)
                receipt = destination / receipt_name
                ordinary(receipt)
                if receipt.read_text(encoding='utf-8') != key:
                    raise ValueError('NET 安装位置与本次组件身份冲突。') from error
                return
            if getattr(error, 'winerror', None) not in (5, 32, 33) or attempt == len(delays) - 1:
                raise


def ensure_parent(root, target, checked):
    directory = root
    for part in target.relative_to(root).parts[:-1]:
        directory /= part
        if directory not in checked:
            directory.mkdir(exist_ok=True)
            ordinary(directory, directory=True)
            checked.add(directory)


def write_member(root, row, source, checked):
    target = member(root, row['target'])
    if target.parent not in checked:
        ensure_parent(root, target, checked)
    checksum = hashlib.sha256()
    size = 0
    with target.open('xb') as output:
        while chunk := source.read(1024 * 1024):
            checksum.update(chunk)
            size += len(chunk)
            if size > row['bytes']:
                raise ValueError('NET 组件文件大于锁定字节数。')
            output.write(chunk)
    if size != row['bytes'] or checksum.hexdigest() != row['sha256']:
        raise ValueError('NET 组件文件与锁定身份不符。')


def publish_layer(prepared, root, spec, checked):
    """Publish ordinary files at a pinned layer revision before advertising it."""
    ordinary(root, directory=True)
    for row in spec['members']:
        target = member(root, row['target'])
        if target.parent not in checked:
            ensure_parent(root, target, checked)
        try:
            info = ordinary(target)
            if info.st_nlink == 1 and info.st_size == row['bytes']:
                with target.open('rb') as source:
                    if hashlib.file_digest(source, 'sha256').hexdigest() == row['sha256']:
                        continue
        except FileNotFoundError:
            pass
        os.replace(native_path(member(prepared, row['target'])), native_path(target))
    receipt = root / 'receipts' / spec['key']
    ordinary(receipt.parent, directory=True)
    try:
        ordinary(receipt)
    except FileNotFoundError:
        pass
    os.replace(native_path(prepared / '.component.json'), native_path(receipt))


def stage_component(request):
    local_files = request.get('localFiles')
    from_cache = request.get('fromCache', False)
    archive = None if local_files is not None else native_file(Path(request['source']))
    if archive is not None:
        ordinary(archive, directory=from_cache)
    transaction = native_file(Path(request['transaction']))
    ordinary(transaction, directory=True)
    spec = request['artifact']
    prepared = transaction / ('c-' + spec['key'][:16])
    prepared.mkdir()
    checked = {prepared}
    if local_files is not None:
        for row, location in zip(spec['members'], local_files, strict=True):
            file = native_file(Path(location))
            ordinary(file)
            with file.open('rb') as source:
                write_member(prepared, row, source, checked)
    elif from_cache:
        previous = spec['previous']
        receipt = archive / '.component.json'
        ordinary(receipt)
        if receipt.read_text(encoding='utf-8') != previous['key']:
            raise ValueError('NET 旧组件的来源与校验回执不符。')
        for row, old in zip(spec['members'], previous['members'], strict=True):
            file = member(archive, old['target'])
            ordinary(file)
            with file.open('rb') as source:
                write_member(prepared, row, source, checked)
    elif spec['kind'] == 'weight':
        with archive.open('rb') as source:
            write_member(prepared, spec['members'][0], source, checked)
    elif spec.get('format') in ('tar.gz', 'conda-zstd'):
        mode = 'r:gz' if spec['format'] == 'tar.gz' else 'r:'
        with tarfile.open(archive, mode) as zipped:
            names = {info.name: info for info in zipped.getmembers()}
            if len(names) != len(zipped.getmembers()):
                raise ValueError('NET 上游压缩包包含同名文件。')
            for row in spec['members']:
                info = names[row['path']]
                if not info.isfile() or info.size != row['bytes']:
                    raise ValueError('NET 上游压缩包文件身份无效。')
                with zipped.extractfile(info) as source:
                    write_member(prepared, row, source, checked)
    else:
        with zipfile.ZipFile(archive) as zipped:
            names = {info.filename: info for info in zipped.infolist()}
            if len(names) != len(zipped.infolist()):
                raise ValueError('NET 上游压缩包包含同名文件。')
            for row in spec['members']:
                info = names[row['path']]
                mode = info.external_attr >> 16
                if info.is_dir() or stat.S_ISLNK(mode) or info.file_size != row['bytes']:
                    raise ValueError('NET 上游压缩包文件身份无效。')
                with zipped.open(info) as source:
                    write_member(prepared, row, source, checked)
    (prepared / '.component.json').write_text(spec['key'], encoding='utf-8')
    return prepared


def install_component(request, checked=None, allow_donor_failure=False):
    try:
        prepared = stage_component(request)
    except (OSError, ValueError):
        if request.get('localFiles') is not None and allow_donor_failure:
            return False
        raise
    spec = request['artifact']
    destination = native_file(Path(request['destination']))
    if spec.get('layer'):
        publish_layer(prepared, destination, spec, checked if checked is not None else {destination})
    else:
        publish(prepared, destination, spec['key'], '.component.json')
    return True


def progress(**update):
    print(json.dumps(update), flush=True)


def install_components(request):
    checked = set()
    for command in request['jobs']:
        progress(itemIndex=command['itemIndex'])
        if not install_component({**command, 'transaction': request['transaction']}, checked, allow_donor_failure=True):
            progress(fallbackIndex=command['itemIndex'])


def install_bytecode(request, on_progress=None):
    """Derive checked CPython cache files from the verified sources, once per shared layer."""
    root = Path(request['destination'])
    transaction = native_file(Path(request['transaction']))
    ordinary(root, directory=True)
    ordinary(transaction, directory=True)
    receipts = native_file(root / 'receipts')
    ordinary(receipts, directory=True)
    cache_tag = sys.implementation.cache_tag
    python = '.'.join(map(str, sys.version_info[:3]))
    if cache_tag != request['cacheTag'] or python != request['python'] or sys.flags.optimize:
        raise ValueError('NET 字节码与随包 Python 版本不匹配。')
    def compile_artifact(job):
        folders = set()
        key = job['key']
        if len(key) != 64 or any(value not in '0123456789abcdef' for value in key):
            raise ValueError('NET 字节码来源身份无效。')
        prepared = transaction / ('b-' + key[:16])
        prepared.mkdir()
        checksum = hashlib.sha256()
        count, byte_count, skipped = 0, 0, 0
        for row in job['members']:
            source = member(root, row['target'])
            cache_path = member(root, row['cache'])
            if str(cache_path) != importlib.util.cache_from_source(str(source)):
                raise ValueError('NET 字节码目标与源码不匹配。')
            cache = native_file(cache_path)
            ordinary(source)
            data = native_file(source).read_bytes()
            if len(data) != row['bytes'] or hashlib.sha256(data).hexdigest() != row['sha256']:
                raise ValueError('NET 字节码来源与锁定源码不符。')
            try:
                code = compile(data, str(source), 'exec', dont_inherit=True)
            except SyntaxError:
                # Optional upstream examples may target a different Python; normal imports see their source.
                skipped += 1
                if on_progress:
                    on_progress()
                continue
            # PEP 552 checked hash, with the original installed filename for tracebacks.
            encoded = importlib.util.MAGIC_NUMBER + b'\x03\0\0\0' + importlib.util.source_hash(data) + marshal.dumps(code)
            prior = None
            try:
                info = ordinary(cache)
                if info.st_nlink != 1:
                    raise ValueError('NET 字节码安装位置不是独立文件。')
                if info.st_size == len(encoded):
                    prior = cache.read_bytes()
                if not info.st_mode & stat.S_IWRITE:
                    cache.chmod(stat.S_IREAD | stat.S_IWRITE)
            except FileNotFoundError:
                pass
            if prior != encoded:
                if cache.parent not in folders:
                    cache.parent.mkdir(exist_ok=True)
                    ordinary(cache.parent, directory=True)
                    folders.add(cache.parent)
                staged = member(prepared, row['cache'])
                staged.parent.mkdir(parents=True, exist_ok=True)
                with staged.open('xb') as output:
                    output.write(encoded)
                try:
                    os.replace(native_path(staged), native_path(cache))
                except OSError:
                    # Another ES can publish the same derived bytes at the same time.
                    if ordinary(cache).st_nlink != 1 or cache.read_bytes() != encoded:
                        raise
            checksum.update(row['cache'].encode('utf-8') + b'\0' + hashlib.sha256(encoded).digest())
            count += 1
            byte_count += len(encoded)
            if on_progress:
                on_progress()
        record = prepared / '.bytecode.json'
        record.write_text(json.dumps(dict(key=key, cacheTag=cache_tag, python=python, files=count, bytes=byte_count,
                                          sha256=checksum.hexdigest(), skippedSyntax=skipped)), encoding='utf-8')
        receipt = receipts / ('.pyc-v1-' + key)
        try:
            ordinary(receipt)
        except FileNotFoundError:
            pass
        os.replace(native_path(record), native_path(receipt))

    jobs = request['jobs']
    # Each task owns an artifact's disjoint source/cache paths. Windows I/O can
    # run concurrently without spawning children that would outlive cancellation.
    with ThreadPoolExecutor(max_workers=min(4, len(jobs) or 1)) as pool:
        for _ in pool.map(compile_artifact, jobs):
            pass


def probe(root, config, device, layout=None):
    # Some Torch builds warn about the optional NumPy bridge at import time.
    # Keep other warnings, backend import errors, and the actual tensor probe.
    with warnings.catch_warnings():
        warnings.filterwarnings('ignore', message=r'^Failed to initialize NumPy\b', category=UserWarning)
        try:
            return _probe_environment(root, config, device, layout)
        except (RuntimeError, OSError) as error:
            detail = str(error)
            if device == 'gpu' and re.search(
                r'NVIDIA driver (?:on your system )?is too old\b|CUDA driver version is insufficient\b|cudaErrorInsufficientDriver\b',
                detail, re.IGNORECASE
            ):
                cuda = config.get('cuda') or '12.8'
                raise ValueError(f'当前 NVIDIA 驱动无法启动 CUDA {cuda} 运行环境。请升级 NVIDIA 驱动后重试，'
                                 f'或切换为 CPU 环境。\n{detail}') from error
            if device == 'gpu' and re.search(r'Found no NVIDIA driver|No CUDA GPUs are available', detail, re.IGNORECASE):
                raise ValueError(f'未检测到可用的 NVIDIA GPU 或驱动。请检查设备及驱动，或切换为 CPU 环境。\n{detail}') from error
            raise


def _probe_environment(root, config, device, layout):
    ordinary(root, directory=True)
    if '.'.join(map(str, sys.version_info[:3])) != config['python']:
        raise ValueError('PES 解释器与该 NET 环境要求的 Python 版本不匹配。')
    family = config['family']
    root = plain_path(root)
    if layout is None:
        lanes = config.get('lanes', [family, 'aimnet'] if family == 'pet' else [family])
        roots = {name: [root / name] for name in (*lanes, 'common')}
        solvent = root / 'solvent'
        search = [str(root / name) for name in (*lanes, 'common')]
    else:
        roots = {family: [plain_path(p) for p in values] for family, values in layout['roots'].items()}
        search = [str(plain_path(folder)) for folder in layout['pythonPaths']]
        solvent = plain_path(layout['solventRoot']) if family == 'solvent' else None
        for folder in map(Path, search):
            ordinary(folder, directory=True)
    sys.path[:0] = search
    import torch

    common = roots['common']
    if (str(torch.__version__) != config['torch'] or torch.version.cuda != config['cuda']
            or not any(resolved_path(torch.__file__).is_relative_to(directory / 'torch') for directory in common)):
        raise ValueError('实际加载的 Torch 或 CUDA 不符合锁定版本。')
    # is_available() can turn an initialization error into a warning and False.
    # The allocation below initializes the requested device and retains its diagnostic.
    target = 'cuda' if device == 'gpu' else 'cpu'
    sample = torch.ones(1, device=target)
    value = sample.item()
    if sample.device.type != target or value != 1:
        raise ValueError('NET 计算设备启动检查失败。')
    if family == 'common':
        progress(torchProbe={'version': str(torch.__version__), 'cuda': torch.version.cuda,
                             'device': str(sample.device),
                             'name': torch.cuda.get_device_name(sample.device) if device == 'gpu' else 'CPU',
                             'value': value})
        return

    expected_paths = set(map(Path, search))
    backend = importlib.metadata.distribution(config['backend'])
    if backend.version != config['version'] or resolved_path(backend.locate_file('')) not in expected_paths:
        raise ValueError('实际加载的 NET 后端不符合锁定版本。')
    expected_warp = config.get('warp') or config.get('warpCpu')
    if expected_warp:
        dist = importlib.metadata.distribution('warp-lang')
        if dist.version != expected_warp['version'] or resolved_path(dist.locate_file('')) not in expected_paths:
            raise ValueError('Warp 运行库版本或来源不符，请升级此 NET 环境到官方 CUDA 12 组件。')
    if config.get('warpCpu'):
        import warp as wp
        from warp._src import context
        wp.init()
        if (wp.__version__ != expected_warp['moduleVersion'] or context.runtime.is_cuda_enabled
                or resolved_path(wp.__file__).parent.parent != resolved_path(dist.locate_file(''))
                or wp.zeros(1, dtype=wp.float32, device='cpu').numpy()[0] != 0):
            raise ValueError('CPU Warp 未使用已校验的无 CUDA 运行库。')
    if device == 'gpu' and (expected_warp or config.get('sharedOps')):
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from pes_net_cuda_failure import require_warp_cuda
        warp_device = require_warp_cuda(0)
        import warp as wp
        if expected_warp and (wp.__version__ != expected_warp['moduleVersion']
                or resolved_path(wp.__file__).parent.parent != resolved_path(dist.locate_file(''))):
            raise ValueError('Warp Python 模块与已验证的 CUDA 12 安装身份不一致。')
        try:
            sample = wp.zeros(1, dtype=wp.float32, device=warp_device)
            wp.synchronize_device(warp_device)
            if sample.numpy()[0] != 0:
                raise ValueError('GPU 回读值异常')
        except (RuntimeError, ValueError, OSError) as error:
            raise ValueError(f'Warp CUDA 设备已识别，但显存自检失败。请检查可用显存，'
                             f'更新 NVIDIA 驱动或选择 CPU。（{error}）') from error
    if shared := config.get('sharedOps'):
        ops = importlib.metadata.distribution(shared['package'])
        import nvalchemiops
        from nvalchemiops.interactions.dispersion import _dftd3
        from nvalchemiops.torch.neighbors import prepare_neighbor_list

        if (ops.version != shared['version'] or resolved_path(ops.locate_file('')) not in common
                or not any(resolved_path(nvalchemiops.__file__).is_relative_to(directory / 'nvalchemiops') for directory in common)
                or not callable(prepare_neighbor_list) or not callable(_dftd3.dftd3_matrix)):
            raise ValueError('实际加载的共享 NET 求值库与锁定版本不符。')
    name = config['backend']
    if name not in BACKEND_MODULES:
        return
    module = __import__(BACKEND_MODULES[name], fromlist=['__file__'])
    if not any(resolved_path(module.__file__).is_relative_to(directory) for directory in roots[family]):
        raise ValueError('实际导入的 NET 求值模块不属于已安装环境。')
    if family == 'solvent':
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from pes_net_anysolv import AnySolvCompact

        checkpoint = solvent / 'anysolv' / 'models' / 'model_compact.pt'
        ordinary(checkpoint)
        runtime = AnySolvCompact(solvent)
        if plain_path(runtime.checkpoint) != checkpoint:
            raise ValueError('实际加载的 AnySolv 权重不属于已安装环境。')
        model = module.load_model(native_path(checkpoint), device=target)
        tensor = next(model.parameters())
        if tensor.device.type != target:
            raise ValueError('AnySolv 计算设备启动检查失败。')


def install_view(request):
    transaction = native_file(Path(request['transaction']))
    ordinary(transaction, directory=True)
    prepared = transaction / ('model-' + request['key'][:20])
    prepared.mkdir()
    (prepared / 'runtime.json').write_text(json.dumps(request['runtime'], ensure_ascii=False), encoding='utf-8')
    (prepared / '.installed.json').write_text(request['key'], encoding='utf-8')
    destination = native_file(Path(request['destination']))
    probe(prepared, request['config'], request['device'], request['layout'])
    publish(prepared, destination, request['key'], '.installed.json')


def stage_offline_bundle(request):
    source = native_file(Path(request['source']))
    transaction = native_file(Path(request['transaction']))
    ordinary(source, managed=False)
    ordinary(transaction, directory=True)
    with zipfile.ZipFile(source) as bundle:
        entries = bundle.infolist()
        files = {entry.filename: entry for entry in entries}
        manifest = files.get('net-offline.json')
        if len(files) != len(entries) or not manifest or manifest.file_size > 64 * 1024:
            raise ValueError('NET 离线包清单缺失、重复或过大。')
        if any(entry.is_dir() or entry.flag_bits & 1 or stat.S_IFMT(entry.external_attr >> 16) not in (0, stat.S_IFREG)
               for entry in entries):
            raise ValueError('NET 离线包只能包含普通文件。')
        record = json.loads(bundle.read(manifest).decode('utf-8'))
        if not isinstance(record, dict) or record.get('schema') != 1 or not isinstance(record.get('device'), str):
            raise ValueError('NET 离线包清单格式无效。')
        device = record['device']
        allowed = request['allowed'].get(device)
        if not allowed:
            raise ValueError('NET 离线包设备与当前选择或发行配方不匹配。')
        rows = record.get('artifacts')
        if not isinstance(rows, list) or not rows or len(rows) > len(allowed):
            raise ValueError('NET 离线包没有可导入的发行组件。')
        expected = set()
        selected = []
        for row in rows:
            if not isinstance(row, dict) or not isinstance(row.get('sha256'), str) or type(row.get('bytes')) is not int:
                raise ValueError('NET 离线包组件身份无效。')
            digest, size = row['sha256'], row['bytes']
            name = 'sha256/' + digest
            if allowed.get(digest) != size or name in expected or name not in files or files[name].file_size != size:
                raise ValueError('NET 离线包组件与发行清单不符。')
            expected.add(name)
            selected.append((digest, size, files[name]))
        if set(files) != expected | {'net-offline.json'}:
            raise ValueError('NET 离线包含有清单之外的文件。')
        total = sum(size for _, size, _ in selected)
        received = 0
        last = float('-inf')
        for index, (digest, size, entry) in enumerate(selected, 1):
            count = 0
            sha = hashlib.sha256()
            with bundle.open(entry) as infile, (transaction / (digest + '.offline')).open('xb') as outfile:
                while chunk := infile.read(1024 * 1024):
                    count += len(chunk)
                    if count > size:
                        raise ValueError('NET 离线包组件超过锁定文件大小。')
                    outfile.write(chunk)
                    sha.update(chunk)
                    received += len(chunk)
                    now = time.monotonic()
                    if now - last >= 0.25 or received == total:
                        progress(device=device, itemIndex=index, itemTotal=len(selected), receivedBytes=received, totalBytes=total)
                        last = now
            if count != size or sha.hexdigest() != digest:
                raise ValueError('NET 离线包组件的 SHA-256 或字节数与发行清单不符。')
        progress(device=device, digests=[row[0] for row in selected])


def main():
    request = json.load(sys.stdin)
    if request['action'] == 'component':
        install_component(request)
    elif request['action'] == 'components':
        install_components(request)
    elif request['action'] == 'bytecode':
        total = sum(len(job['members']) for job in request['jobs'])
        count = 0
        last = float('-inf')
        lock = threading.Lock()

        def completed():
            nonlocal count, last
            with lock:
                count += 1
                now = time.monotonic()
                if count == total or now - last >= 0.25:
                    last = now
                    progress(itemIndex=count)

        install_bytecode(request, completed)
    elif request['action'] == 'view':
        install_view(request)
    elif request['action'] == 'probe':
        probe(Path(request['view']), request['config'], request['device'], request.get('layout'))
    elif request['action'] == 'offline':
        stage_offline_bundle(request)
    else:
        raise ValueError('未知的 NET 安装操作。')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        sys.stderr.write(f'{error}\n')
        sys.exit(1)
