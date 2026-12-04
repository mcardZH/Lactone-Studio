"""Recognize definitive CUDA context failures without treating other GPU errors as fatal."""

import re
from functools import lru_cache
import sys


class WarpCudaUnavailable(RuntimeError):
    """The selected Warp build cannot run on the requested CUDA ordinal."""


def _driver_api_version():
    if sys.platform == 'darwin':
        return None
    import ctypes
    try:
        driver = ctypes.WinDLL('nvcuda.dll') if sys.platform == 'win32' else ctypes.CDLL('libcuda.so.1')
        version = ctypes.c_int()
        if driver.cuDriverGetVersion(ctypes.byref(version)) == 0 and version.value > 0:
            return version.value // 1000, (version.value % 1000) // 10
    except (OSError, AttributeError):
        pass
    return None


def _cuda_version_text(value):
    return '.'.join(map(str,value[:2])) if value else '未检测到'


@lru_cache(maxsize=16)
def _checked_warp_device(wp, index):
    try:
        wp.init()
        if not wp.is_cuda_available():
            raise RuntimeError('Warp 未注册 CUDA 设备')
        device = wp.get_cuda_device(index)
        if not device.is_cuda:
            raise RuntimeError('选定设备没有 Warp CUDA 后端')
        return device
    except (RuntimeError, ValueError, IndexError, OSError) as error:
        context = getattr(sys.modules.get('warp._src.context'), 'runtime', None)
        detected = getattr(context, 'driver_version', None) or _driver_api_version()
        required = getattr(context, 'min_driver_version', None)
        raise WarpCudaUnavailable(
            f'Warp 无法启用 CUDA 设备 {index}。驱动支持 CUDA {_cuda_version_text(detected)}，'
            f'Warp 最低要求 {_cuda_version_text(required)}。请更新 NVIDIA 驱动或选择 CPU。'
            f'（{error}）') from error


@lru_cache(maxsize=1)
def warp_distribution_version():
    from importlib.metadata import version
    return version('warp-lang')


def require_warp_cuda(device=0, wp=None):
    if wp is None:
        try:
            import warp as wp
        except (ImportError, OSError) as error:
            detected = _cuda_version_text(_driver_api_version())
            raise WarpCudaUnavailable(f'Warp CUDA 组件未能载入。驱动支持 CUDA {detected}，发行组件最低要求 12.0。'
                                      f'请重新安装 NET 运行环境、更新 NVIDIA 驱动或选择 CPU。（{error}）') from error
    token = str(device)
    index = int(token.split(':',1)[1]) if token.startswith('cuda:') else 0 if token == 'cuda' else int(device)
    return _checked_warp_device(wp,index)



_DRIVER_CODES = {'CUDA_ERROR_ILLEGAL_ADDRESS': 700, 'CUDA_ERROR_CONTEXT_IS_DESTROYED': 709,
                 'CUDA_ERROR_ASSERT': 710}
_RUNTIME_CODES = {'cudaErrorIllegalAddress': 700, 'cudaErrorContextIsDestroyed': 709, 'cudaErrorAssert': 710}
_CUDA_STATUS_TYPES = {'CUresult': _DRIVER_CODES, 'cudaError_t': _RUNTIME_CODES}
_CUDA_MESSAGES = re.compile(
    r'CUDA (?:error|runtime error|driver error): (?:an illegal memory access was encountered|'
    r'illegal memory access|(?:the )?context (?:is|has been) destroyed|device-side assert triggered|'
    r'(?:the )?device has been lost|CUDA_ERROR_ILLEGAL_ADDRESS|CUDA_ERROR_CONTEXT_IS_DESTROYED|CUDA_ERROR_ASSERT)\.?',
    re.IGNORECASE,
)
_WARP_MESSAGES = re.compile(
    r'Warp CUDA error (?:700: an illegal memory access was encountered|709: (?:the )?context is destroyed|'
    r'710: device-side assert triggered)(?: \(in function [^()\r\n]+\))?\.?',
    re.IGNORECASE,
)


def _known_cuda_status(status):
    status_type = type(status)
    if status_type.__module__ not in ('cuda.bindings.driver', 'cuda.bindings.runtime', 'cuda.cuda', 'cuda.cudart'):
        return False
    codes = _CUDA_STATUS_TYPES.get(status_type.__name__)
    expected = codes.get(getattr(status, 'name', None)) if codes else None
    return expected is not None and getattr(status, 'value', None) == expected


def is_cuda_context_lost(error, device='cuda'):
    """Accept only authoritative status codes or explicit runtime diagnostics."""
    if device != 'cuda':
        return False
    seen = set()
    while isinstance(error, BaseException) and id(error) not in seen:
        seen.add(id(error))
        error_type = type(error)
        trusted = (error_type is RuntimeError or error_type.__module__.split('.')[0] in ('torch', 'cuda', 'warp'))
        if trusted and isinstance(error, RuntimeError):
            if any(_known_cuda_status(status) for status in (*error.args, getattr(error, 'code', None))):
                return True
            line = str(error).partition('\n')[0].strip()
            if _CUDA_MESSAGES.fullmatch(line) or _WARP_MESSAGES.fullmatch(line):
                return True
        error = error.__cause__ or (error.__context__ if not error.__suppress_context__ else None)
    return False


def raise_if_cuda_context_lost(error, device='cuda'):
    if isinstance(error, WarpCudaUnavailable) or is_cuda_context_lost(error, device):
        raise error
