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


_CUDA_DRIVER = re.compile(
    r'NVIDIA driver .*too old|(?:no|found no) NVIDIA driver|driver version is insufficient|'
    r'(?:CUDA|NVIDIA) driver.*(?:not found|incompatible|not installed)|CUDA driver version is too old', re.I)
_CUDA_JIT = re.compile(
    r'CUDA kernel build failed|\bNVRTC\b|\bNVRTC_ERROR_\w+|no kernel image is available|unsupported toolchain', re.I)
_CUDA_DEVICE = re.compile(
    r'CUDA (?:error:|driver\b|initialization\b|(?:is )?unavailable\b)|'
    r'CUBLAS_STATUS_\w+|CUDNN_STATUS_\w+|\bno CUDA (?:GPUs?|devices?)\b', re.I)


def classify_net_gpu_error(error, device, torch=None):
    """Return a bounded Chinese diagnostic and its existing NET protocol code."""
    code = getattr(error, 'code', None)
    if code == 'PES_NET_DEVICE_LOST':
        return code, 'GPU 计算上下文已丢失，工作进程将重建。请重试或手动选择 CPU。'
    if device not in ('cuda', 'gpu') and code != 'PES_NET_DEVICE':
        return None
    if is_cuda_context_lost(error):
        return 'PES_NET_DEVICE_LOST', 'GPU 计算上下文已丢失，工作进程将重建。请重试或手动选择 CPU。'
    seen = set()
    while isinstance(error, BaseException) and id(error) not in seen:
        seen.add(id(error))
        message = str(error).partition('\n')[0]
        if isinstance(error, WarpCudaUnavailable):
            return 'PES_NET_DEVICE', message.partition('（')[0]
        if isinstance(error, getattr(torch, 'OutOfMemoryError', ())) or 'cuda out of memory' in message.lower():
            return 'PES_NET_DEVICE', 'GPU 显存不足。可关闭其他占用显存的程序、缩小批量，或手动选择 CPU。'
        if _CUDA_DRIVER.search(message):
            return 'PES_NET_DEVICE', 'NVIDIA 驱动过旧或未安装。请更新驱动后重试，或手动选择 CPU。'
        if _CUDA_JIT.search(message) or type(error).__module__ == 'warp._src.codegen':
            return 'PES_NET_DEVICE', 'GPU 内核编译失败。请检查 NVIDIA 驱动与 NET 运行环境，或手动选择 CPU。'
        if getattr(error, 'code', None) == 'PES_NET_DEVICE' and re.search('[\u4e00-\u9fff]', message):
            return 'PES_NET_DEVICE', message[:512]
        if _CUDA_DEVICE.search(message):
            return 'PES_NET_DEVICE', 'CUDA 设备无法完成求值。请检查 NVIDIA 驱动和设备状态，或手动选择 CPU。'
        error = error.__cause__ or (error.__context__ if not error.__suppress_context__ else None)
    if code == 'PES_NET_DEVICE':
        return code, 'GPU 设备无法完成求值。请检查 NVIDIA 驱动和设备状态，或手动选择 CPU。'
    return None
