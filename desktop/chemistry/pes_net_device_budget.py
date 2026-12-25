"""Actual device identity, portable Warp cache, and memory telemetry for a NET broker."""

from __future__ import annotations

import atexit
import ctypes
from dataclasses import dataclass
from hashlib import sha256
from importlib.machinery import PathFinder
import json
import os
from pathlib import Path
import re
import sys
from tempfile import TemporaryDirectory, TemporaryFile
from time import monotonic_ns
from typing import Literal
from uuid import UUID
from pes_net_cuda_failure import raise_if_cuda_context_lost


@dataclass(frozen=True)
class DeviceIdentity:
    backend: Literal['cpu', 'cuda', 'mps']
    ordinal: int | None = None
    capability: tuple[int, int] | None = None

    @property
    def cache_target(self) -> str:
        if self.backend in ('cpu', 'mps'):
            return self.backend
        if self.ordinal is None or self.capability is None:
            raise ValueError('CUDA cache identity requires the actual device and SM')
        major, minor = self.capability
        return f'sm{major}{minor}'


@dataclass(frozen=True)
class WarpCache:
    target: str
    path: str | None
    status: Literal['portable', 'temporary', 'unconfigured', 'already-loaded', 'unavailable']


@dataclass(frozen=True)
class VideoMemory:
    budget: int
    current_usage: int

    @property
    def headroom(self) -> int:
        return max(0, self.budget - self.current_usage)


@dataclass(frozen=True)
class WddmMemory:
    luid: str
    node: int
    local: VideoMemory
    nonlocal_memory: VideoMemory | None


@dataclass(frozen=True)
class DeviceMemory:
    device: DeviceIdentity
    sampled_ns: int
    cuda_free: int | None = None
    cuda_total: int | None = None
    torch_allocated: int | None = None
    torch_reserved: int | None = None
    wddm: WddmMemory | None = None
    telemetry_error: str | None = None

    @property
    def source(self) -> Literal['cpu', 'mps', 'cuda+dxgi', 'cuda-only', 'unavailable']:
        if self.device.backend in ('cpu', 'mps'):
            return self.device.backend
        if self.cuda_free is None:
            return 'unavailable'
        return 'cuda+dxgi' if self.wddm is not None else 'cuda-only'

    def headroom(self, guard_bytes: int = 0) -> int | None:
        if guard_bytes < 0:
            raise ValueError('Device memory guard must be nonnegative')
        if self.cuda_free is None:
            return None
        free = self.cuda_free
        if self.wddm is not None:
            free = min(free, self.wddm.local.headroom)
        return max(0, free - guard_bytes)

    @property
    def torch_idle_reserved(self) -> int | None:
        if self.torch_reserved is None or self.torch_allocated is None:
            return None
        return max(0, self.torch_reserved - self.torch_allocated)


_SYSTEM32 = 0x800
_DXGI_FACTORY4 = UUID('1bc6ea02-ef36-464f-bf0c-21ca39e5168a')
_DXGI_ADAPTER3 = UUID('645967a4-1392-4310-a798-8053ce3e93fd')
_COM_RELEASE = 2
_DXGI_ENUM_ADAPTER_BY_LUID = 26
_DXGI_QUERY_VIDEO_MEMORY_INFO = 14


class _Luid(ctypes.Structure):
    _fields_ = [('low', ctypes.c_uint32), ('high', ctypes.c_int32)]


class _Guid(ctypes.Structure):
    _fields_ = [('bytes', ctypes.c_uint8 * 16)]


class _MemoryInfo(ctypes.Structure):
    _fields_ = [('budget', ctypes.c_uint64), ('current_usage', ctypes.c_uint64),
                ('available_for_reservation', ctypes.c_uint64), ('current_reservation', ctypes.c_uint64)]


def _query_function(obj, slot, result, *args):
    table = ctypes.cast(obj, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
    return ctypes.WINFUNCTYPE(result, ctypes.c_void_p, *args)(table[slot])


def _release(obj):
    if obj.value:
        _query_function(obj, _COM_RELEASE, ctypes.c_uint32)(obj)
        obj.value = None


def _dxgi_check(result, name):
    if result < 0:
        raise OSError(f'{name} failed (HRESULT 0x{result & 0xffffffff:08x})')


def _cuda_luid(ordinal):
    driver = ctypes.WinDLL('nvcuda.dll', winmode=_SYSTEM32)
    device = ctypes.c_int()
    driver.cuDeviceGet.argtypes = [ctypes.POINTER(ctypes.c_int), ctypes.c_int]
    driver.cuDeviceGet.restype = ctypes.c_int
    result = driver.cuDeviceGet(ctypes.byref(device), ordinal)
    if result:
        raise OSError(f'cuDeviceGet({ordinal}) failed (CUDA {result})')
    get_luid = driver.cuDeviceGetLuid
    get_luid.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint), ctypes.c_int]
    get_luid.restype = ctypes.c_int
    raw_luid, node_mask = (ctypes.c_ubyte * 8)(), ctypes.c_uint()
    result = get_luid(raw_luid, ctypes.byref(node_mask), device)
    if result:
        raise OSError(f'cuDeviceGetLuid failed (CUDA {result})')
    mask = node_mask.value
    if not mask or mask & (mask - 1):
        raise OSError('The selected CUDA device does not identify a unique WDDM memory node')
    return bytes(raw_luid), mask.bit_length() - 1


class _DxgiMemory:
    """Hold the matching adapter for the lifetime of the exclusive broker."""

    def __init__(self, ordinal):
        raw_luid, self.node = _cuda_luid(ordinal)
        self.luid = raw_luid.hex()
        self.adapter = ctypes.c_void_p()
        factory = ctypes.c_void_p()
        dxgi = ctypes.WinDLL('dxgi.dll', winmode=_SYSTEM32)
        create = dxgi.CreateDXGIFactory1
        create.argtypes = [ctypes.POINTER(_Guid), ctypes.POINTER(ctypes.c_void_p)]
        create.restype = ctypes.c_int32
        factory_id = _Guid.from_buffer_copy(_DXGI_FACTORY4.bytes_le)
        adapter_id = _Guid.from_buffer_copy(_DXGI_ADAPTER3.bytes_le)
        try:
            _dxgi_check(create(ctypes.byref(factory_id), ctypes.byref(factory)), 'CreateDXGIFactory1')
            enum = _query_function(factory, _DXGI_ENUM_ADAPTER_BY_LUID, ctypes.c_int32,
                                   _Luid, ctypes.POINTER(_Guid), ctypes.POINTER(ctypes.c_void_p))
            luid = _Luid.from_buffer_copy(raw_luid)
            _dxgi_check(enum(factory, luid, ctypes.byref(adapter_id), ctypes.byref(self.adapter)), 'EnumAdapterByLuid')
            self.query = _query_function(self.adapter, _DXGI_QUERY_VIDEO_MEMORY_INFO, ctypes.c_int32,
                                         ctypes.c_uint, ctypes.c_int, ctypes.POINTER(_MemoryInfo))
        except Exception:
            _release(self.adapter)
            raise
        finally:
            _release(factory)

    def _sample_group(self, group):
        info = _MemoryInfo()
        _dxgi_check(self.query(self.adapter, self.node, group, ctypes.byref(info)), 'QueryVideoMemoryInfo')
        return VideoMemory(info.budget, info.current_usage)

    def sample(self) -> WddmMemory:
        local = self._sample_group(0)
        if local.budget <= 0:
            raise OSError('DXGI did not report a local video memory budget for this device')
        try:
            nonlocal_memory = self._sample_group(1)
        except OSError:
            nonlocal_memory = None
        return WddmMemory(self.luid, self.node, local, nonlocal_memory)

    def close(self):
        _release(self.adapter)


class NetDeviceBudget:
    def __init__(self, torch, identity: DeviceIdentity, cache: WarpCache):
        self.torch = torch
        self.identity = identity
        self.cache = cache
        self._dxgi = None
        self._dxgi_error = None
        self._closed = False

    def sample(self) -> DeviceMemory:
        sampled_ns = monotonic_ns()
        if self._closed:
            return DeviceMemory(self.identity, sampled_ns, telemetry_error='The device monitor is closed')
        if self.identity.backend in ('cpu', 'mps'):
            return DeviceMemory(self.identity, sampled_ns)
        cuda, ordinal = self.torch.cuda, self.identity.ordinal
        try:
            free, total = cuda.mem_get_info(ordinal)
            if not 0 <= free <= total or total == 0:
                raise RuntimeError('CUDA memory telemetry is inconsistent')
        except (AttributeError, RuntimeError, ValueError) as error:
            raise_if_cuda_context_lost(error)
            return DeviceMemory(self.identity, sampled_ns, telemetry_error=str(error))
        try:
            allocated = cuda.memory_allocated(ordinal)
            reserved = cuda.memory_reserved(ordinal)
        except (AttributeError, RuntimeError, ValueError) as error:
            raise_if_cuda_context_lost(error)
            allocated = reserved = None
        wddm = None
        dxgi_error = self._dxgi_error
        if os.name == 'nt':
            if self._dxgi is None and self._dxgi_error is None:
                try:
                    self._dxgi = _DxgiMemory(ordinal)
                except (AttributeError, OSError) as error:
                    self._dxgi_error = dxgi_error = str(error)
            if self._dxgi is not None:
                try:
                    wddm = self._dxgi.sample()
                except OSError as error:
                    dxgi_error = str(error)
        return DeviceMemory(self.identity, sampled_ns, free, total, allocated, reserved, wddm, dxgi_error)

    def close(self):
        self._closed = True
        if self._dxgi is not None:
            self._dxgi.close()
            self._dxgi = None


def _legacy_warp_identity():
    """Identify the installed files without importing Warp or hashing a wheel."""
    spec = PathFinder.find_spec('warp')
    if spec is None or not spec.origin:
        return None
    package = Path(spec.origin).resolve(strict=True)
    fingerprints = [str(package)]
    for member in (package, package.parent, package.parent / 'bin',
                   package.parent / 'bin' / 'warp.dll', package.parent / 'bin' / 'warp-clang.dll',
                   package.parent / 'bin' / 'warp.so', package.parent / 'bin' / 'warp-clang.so'):
        try:
            stat = member.stat()
        except FileNotFoundError:
            continue
        fingerprints.append((str(member), stat.st_dev, stat.st_ino, stat.st_size,
                             stat.st_mtime_ns, stat.st_ctime_ns))
    return sha256(repr(fingerprints).encode('utf8')).hexdigest()


def _legacy_warp_location(base, partition, target):
    location = Path(base)
    if location.resolve(strict=True) != location:
        return None
    for component in ('legacy-runtime', partition, target):
        location /= component
        location.mkdir(exist_ok=True)
        if location.resolve(strict=True) != location:
            return None
    with TemporaryFile(dir=location, prefix='.es-warp-write-') as probe:
        probe.write(b'cache')
        probe.flush()
    return location


def _previous_warp_location(base, archive_sha256, target):
    """Reuse a prior portable cache only within the same owned data root."""
    if (base / archive_sha256 / target).exists():
        return None
    if base.resolve(strict=True) != base:
        return None
    for version in sorted(base.iterdir()):
        if not re.fullmatch(r'v\d+\.\d+\.\d+(?:-(?:dev\.?\d+|r\d+))*', version.name):
            continue
        candidate = version / archive_sha256 / target
        receipt = candidate / '.es-warp-cache.json'
        try:
            if receipt.resolve(strict=True) != receipt or receipt.stat().st_size > 4096:
                continue
            value = json.loads(receipt.read_text(encoding='utf8'))
            if value == dict(schema=1, archiveSha256=archive_sha256, target=target):
                return candidate
        except (OSError, ValueError):
            continue
    return None


def _warp_cache(identity, archive_sha256):
    target = identity.cache_target
    base = os.environ.get('WARP_CACHE_PATH')
    if not base or not Path(base).is_absolute():
        return WarpCache(target, base, 'unconfigured')
    if 'warp' in sys.modules:
        return WarpCache(target, base, 'already-loaded')
    if archive_sha256 is not None and not re.fullmatch('[0-9a-f]{64}', archive_sha256):
        raise ValueError('Warp archive identity must be its locked SHA-256')
    temp = os.environ.get('TEMP')
    if archive_sha256 is None:
        try:
            legacy = _legacy_warp_identity()
            if legacy:
                location = _legacy_warp_location(base, legacy, target)
                if location is not None:
                    os.environ['WARP_CACHE_PATH'] = str(location)
                    return WarpCache(target, str(location), 'portable')
        except OSError:
            pass
        private = TemporaryDirectory(prefix='es-warp-', dir=temp if temp and Path(temp).is_absolute() else None)
        atexit.register(private.cleanup)
        os.environ['WARP_CACHE_PATH'] = private.name
        return WarpCache(target, private.name, 'temporary')
    try:
        previous = _previous_warp_location(Path(base), archive_sha256, target)
        if previous is not None:
            with TemporaryFile(dir=previous, prefix='.es-warp-write-') as probe:
                probe.write(b'cache')
                probe.flush()
            os.environ['WARP_CACHE_PATH'] = str(previous)
            return WarpCache(target, str(previous), 'portable')
    except OSError:
        pass
    choices = [('portable', Path(base))]
    if temp and Path(temp).is_absolute():
        choices.append(('temporary', Path(temp) / 'warp'))
    for status, parent in choices:
        path = parent / archive_sha256 / target
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            if path.parent.resolve(strict=True) != path.parent:
                continue
            try:
                path.mkdir()
                made = True
            except FileExistsError:
                made = False
            if path.resolve(strict=True) != path:
                continue
            with TemporaryFile(dir=path, prefix='.es-warp-write-') as probe:
                probe.write(b'cache')
                probe.flush()
            if made and status == 'portable':
                with (path / '.es-warp-cache.json').open('x', encoding='utf-8') as marker:
                    json.dump(dict(schema=1, archiveSha256=archive_sha256, target=target), marker)
        except OSError:
            continue
        os.environ['WARP_CACHE_PATH'] = str(path)
        return WarpCache(target, str(path), status)
    private = TemporaryDirectory(prefix='es-warp-')
    atexit.register(private.cleanup)
    os.environ['WARP_CACHE_PATH'] = private.name
    return WarpCache(target, private.name, 'temporary')


def prepare_net_device(torch, requested, *, warp_archive_sha256=None) -> NetDeviceBudget:
    """Bind a private broker's selected device before importing model providers."""
    device = torch.device(requested)
    if device.type == 'cpu':
        identity = DeviceIdentity('cpu')
    elif device.type == 'mps':
        identity = DeviceIdentity('mps')
    elif device.type == 'cuda':
        ordinal = torch.cuda.current_device() if device.index is None else device.index
        torch.cuda.set_device(ordinal)
        capability = tuple(torch.cuda.get_device_capability(ordinal))
        identity = DeviceIdentity('cuda', ordinal, capability)
    else:
        raise ValueError('NET requires a CPU, CUDA, or MPS device')
    return NetDeviceBudget(torch, identity, _warp_cache(identity, warp_archive_sha256))
