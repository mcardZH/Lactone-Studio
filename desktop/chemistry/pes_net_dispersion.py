"""D3 functionals and cutoffs for sealed NET evaluations."""

import ctypes as ct
import ctypes.util
from concurrent.futures import wait
from dataclasses import dataclass
import math
import os
from pathlib import Path
import sys


BOHR_ANGSTROM = 0.529177210903
HARTREE_EV = 27.211386245988
S6, S8, S9, A1, A2 = 1., .7875, 0., .4289, 4.4407
PAIR_SMOOTHING_ANGSTROM = 2.
CUDA_D3_MAX_ELEMENT = 94
PBE_BJ = 'pbe-d3-bj'
RPBE_ZERO = 'rpbe-d3-zero'
R2SCAN_BJ = 'r2scan-d3-bj'

# Simple DFT-D3 1.4.0 assets/parameters.toml. S9 is zero: pairwise D3.
RATIONAL_PARAMETERS = {
    PBE_BJ: (S6, S8, S9, A1, A2, 14.),
    R2SCAN_BJ: (1., .78981345, 0., .49484001, 5.73083694, 14.),
}

# D3 is approved for these exact weights and reference heads. The broker also
# verifies file bytes and the specific NET runtime when loading the model.
_MH_WEIGHTS = frozenset({
    'a522eb7f59c7879963d41586528f4980baf33e086c94aa92e3eafdeccad3be47',
    'ec00a2705854622fbbd898ccfb7701072fcd674709102d009fb919c1b8cc5dde',
})
_ELIGIBLE = {
    'pet-mad-1.6-xs': ('pet-mad-1.6-xs', None, 'upet', frozenset({
        'd38a16b115f6f1f5a8e9d0f0aeed22272eea7f26b3773d46b052c970f58853a8',
    })),
    'pet-mad-1.6-s': ('pet-mad-1.6-s', None, 'upet', frozenset({
        '3f52e97c459b2a28a94fc49b8a2f9a92551231a0ea4f5b5db2396f12d8ffa1e9',
    })),
    'mace-mh1-omat-pbe': ('mace-mh-1', 'omat_pbe', 'mace-torch', _MH_WEIGHTS),
    'mace-mh1-oc20': ('mace-mh-1', 'oc20_usemppbe', 'mace-torch', _MH_WEIGHTS),
    'orb-v3-omat': ('orb-v3-omat', None, 'orb-models', frozenset({
        '0a41ef1132ad9c41ee0c7b9d855fccabfefb97abe04625c97ec0d07930b6c0f0',
    })),
}

# Cold one-shot CPU correction was compared with GPU D3 at 20/20 Å for
# these two model/size ranges. Bound the estimated periodic neighbor work
# by the tested dense-cell envelope (about 1675 neighbors per atom).
_COLD_SINGLEPOINT_PERIODIC = {
    'pet-mad-1.6-xs': (R2SCAN_BJ, 50),
    'orb-v3-omat': (PBE_BJ, 300),
}
_MAX_COLD_SINGLEPOINT_NEIGHBORS = 1700
# Width-one periodic neighbor list, equal cutoffs, 32-thread E kernel.
COLD_SINGLEPOINT_CUDA_KERNEL = (True, 1, 32)


@dataclass(frozen=True)
class Cutoffs:
    pair_angstrom: float
    coordination_angstrom: float
    method: str = PBE_BJ

    @classmethod
    def from_request(cls, value):
        if value is None:
            return None
        if not isinstance(value, dict):
            raise ValueError('无效的 NET 色散设置。')
        radii = []
        for name in ('pairCutoffAngstrom', 'coordinationCutoffAngstrom'):
            radius = value.get(name)
            try:
                converted = float(radius) if type(radius) in (int, float) else 0.
            except OverflowError:
                converted = math.inf
            if converted <= 0 or not math.isfinite(converted / BOHR_ANGSTROM):
                raise ValueError('NET 色散的两体截断和配位数截断须为有效的正数（Å）。')
            radii.append(converted)
        if radii[0] <= PAIR_SMOOTHING_ANGSTROM:
            raise ValueError('NET 色散的两体截断须大于平滑宽度 2 Å。')
        method = value.get('method', PBE_BJ)
        if not isinstance(method, str) or method not in (*RATIONAL_PARAMETERS, RPBE_ZERO):
            raise ValueError('未知的 NET 色散配方。')
        return cls(*radii, method)

    @property
    def smoothing_angstrom(self):
        return PAIR_SMOOTHING_ANGSTROM

    def identity(self):
        return dict(method=self.method, pairCutoffAngstrom=self.pair_angstrom,
                    coordinationCutoffAngstrom=self.coordination_angstrom,
                    pairSmoothingWidthAngstrom=self.smoothing_angstrom)


def recipe(packet, assets):
    cutoffs = Cutoffs.from_request(packet.get('dispersion'))
    if cutoffs is not None:
        model = packet['model']
        asset = assets.get(model, {})
        identity = tuple(asset.get(key) for key in ('assetId', 'head', 'backend'))
        weight = asset.get('sha256')
        approved = _ELIGIBLE.get(model)
        if (approved is None or identity != approved[:3] or packet['weightSha256'] != weight
                or not isinstance(weight, str) or weight not in approved[3]):
            raise ValueError('此 NET 模型的实际权重或计算头不支持请求的外加色散。')
        expected = PBE_BJ
        if model in ('pet-mad-1.6-xs', 'pet-mad-1.6-s'):
            expected = R2SCAN_BJ
        elif model == 'mace-mh1-oc20' and 'method' in packet['dispersion']:
            expected = RPBE_ZERO
        if cutoffs.method != expected:
            raise ValueError('外加色散与此 NET 模型的计算头不匹配。')
    return cutoffs


def periodic_neighbor_estimate(atoms, cell, radius):
    import numpy as np

    volume = abs(np.linalg.det(cell))
    if not math.isfinite(volume) or volume <= 0:
        return math.inf
    estimate = atoms / volume * 4 / 3 * math.pi * radius ** 3
    face_areas = np.linalg.norm(np.cross(np.roll(cell, -1, axis=0), np.roll(cell, -2, axis=0)), axis=1)
    # A wide vacuum dimension can hide a dense planar neighbor list from
    # the three-dimensional density estimate.
    plane = max((math.pi * radius ** 2 * atoms / area for area in face_areas
                 if area > 0 and volume / area > 2 * radius), default=0.)
    return max(estimate, plane)


def supports_cold_singlepoint(model, count, cell, pbc, cutoffs):
    validated = _COLD_SINGLEPOINT_PERIODIC.get(model)
    if validated is None or not all(pbc):
        return False
    method, max_atoms = validated
    return (count <= max_atoms and cutoffs == Cutoffs(20., 20., method)
            and periodic_neighbor_estimate(count, cell, cutoffs.pair_angstrom) <= _MAX_COLD_SINGLEPOINT_NEIGHBORS)


class DispersionWork:
    """One geometry or same-owner batch. Its buffers remain leased until drain."""

    def __init__(self, mode, evaluate, submit_device=None):
        self.mode = mode
        self.evaluate = evaluate
        self.submit_device = submit_device
        self.future = None
        self.pending = self.retire = None

    def start(self, executor):
        self.future = executor.submit(self.evaluate, self.mode)

    def start_device(self):
        self.pending, self.retire = self.submit_device(self.mode)

    def result(self, check):
        check()
        if self.future is not None:
            while not self.future.done():
                wait((self.future,), timeout=.02)
                check()
            result = self.future.result()
        elif self.pending is not None:
            result = self.pending()
            self.pending = self.retire = None
        else:
            result = self.evaluate(self.mode)
        check()
        return result

    def drain(self):
        if self.retire is not None:
            self.retire()
        if self.future is not None:
            self.future.cancel()
            # Native CPU calls and CUDA kernel submissions may already be
            # underway. Never return a layout to its owner before they settle.
            if not self.future.cancelled():
                wait((self.future,))


def _find_dftd3_library_candidates(root, platform=sys.platform, executable=sys.executable, prefix=sys.prefix):
    if platform == 'darwin':
        lib_names = ('libs-dftd3.dylib', 'libs-dftd3.1.dylib', 'libs-dftd3.0.dylib', 'libs-dftd3-1.dylib')
    else:
        lib_names = ('libs-dftd3.so', 'libs-dftd3.so.1', 'libs-dftd3.so.0', 'libs-dftd3-1.so')
    search_dirs = [
        root / '_internal',
        root / 'deps' / 'lib',
        root / 'lib',
        Path(executable).resolve().parent.parent / 'lib',
    ]
    prefix_lib = Path(prefix) / 'lib'
    if prefix_lib not in search_dirs:
        search_dirs.append(prefix_lib)
    candidates = []
    for directory in search_dirs:
        for name in lib_names:
            candidate = directory / name
            if candidate.is_file():
                candidates.append(str(candidate))
    found = ctypes.util.find_library('s-dftd3')
    if found and found not in candidates:
        candidates.append(found)
    return candidates, lib_names


class SimpleDftd3:
    library = 'simple-dftd3'

    def __init__(self, net_root, chemistry_root=None):
        root = Path(chemistry_root) if chemistry_root is not None else Path(net_root).resolve().parent / 'chemistry'
        if not root.is_absolute():
            raise ImportError('Simple DFT-D3 需要已核验的化学运行库目录。')
        if os.name == 'nt':
            directory = root / '_internal'
            path = directory / 'libs-dftd3-1.dll'
            try:
                with os.add_dll_directory(str(directory)):
                    self.dll = ct.CDLL(str(path))
            except (AttributeError, OSError) as error:
                raise ImportError(f'无法加载随包的 Simple DFT-D3 运行库。{error}') from error
        else:
            candidates, lib_names = _find_dftd3_library_candidates(root)
            loaded = None
            last_error = None
            for candidate in candidates:
                try:
                    loaded = ct.CDLL(candidate)
                    break
                except OSError as error:
                    last_error = error
            if loaded is None:
                detail = f'（{last_error}）' if last_error is not None else ''
                raise ImportError(
                    f'未找到 Simple DFT-D3 动态库（{", ".join(lib_names)}）。'
                    f'请在当前 Python 环境安装 simple-dftd3（例如: conda install -c conda-forge simple-dftd3）。{detail}'
                ) from last_error
            self.dll = loaded
        ptr, double, integer = ct.c_void_p, ct.c_double, ct.c_int
        signatures = {
            'get_version': (integer, []),
            'new_error': (ptr, []),
            'check_error': (integer, [ptr]),
            'get_error': (None, [ptr, ptr, ct.POINTER(integer)]),
            'new_structure': (ptr, [ptr, integer, ptr, ptr, ptr, ptr]),
            'update_structure': (None, [ptr, ptr, ptr, ptr]),
            'new_d3_model': (ptr, [ptr, ptr]),
            'set_model_realspace_cutoff_smooth': (None, [ptr, ptr, double, double, double, double, double]),
            'new_rational_damping': (ptr, [ptr, double, double, double, double, double, double]),
            'load_zero_damping': (ptr, [ptr, ct.c_char_p, ct.c_bool]),
            'get_dispersion': (None, [ptr, ptr, ptr, ptr, ct.POINTER(double), ptr, ptr]),
            **{f'delete_{key}': (None, [ct.POINTER(ptr)]) for key in ('param', 'model', 'structure', 'error')},
        }
        for name, (restype, argtypes) in signatures.items():
            try:
                function = getattr(self.dll, f'dftd3_{name}')
            except AttributeError as error:
                raise ImportError(f'随包 Simple DFT-D3 缺少 {name}。') from error
            function.restype, function.argtypes = restype, argtypes
            setattr(self, name, function)
        version = self.get_version()
        self.version = f'{version // 10000}.{version // 100 % 100}.{version % 100}'

    def create(self, numbers, positions, cell, pbc, cutoffs):
        return _SimpleDftd3Layout(self, numbers, positions, cell, pbc, cutoffs)

    def close(self):
        pass  # The loader and its dependencies live for the broker.


class _SimpleDftd3Layout:
    def __init__(self, api, numbers, positions, cell, pbc, cutoffs):
        import numpy as np

        self.api = api
        self.positions = np.empty_like(positions, dtype=np.float64, order='C')
        self.gradient = np.empty_like(self.positions)
        self.virial = np.empty((3, 3), dtype=np.float64)
        self.energy = ct.c_double()
        self.error = ct.c_void_p(api.new_error())
        self.structure, self.model, self.param = ct.c_void_p(), ct.c_void_p(), ct.c_void_p()
        try:
            species = np.ascontiguousarray(numbers, dtype=np.int32)
            periodic = np.ascontiguousarray(pbc, dtype=np.bool_)
            lattice = np.ascontiguousarray(cell / BOHR_ANGSTROM, dtype=np.float64)
            np.multiply(positions, 1 / BOHR_ANGSTROM, out=self.positions)
            self.structure = ct.c_void_p(api.new_structure(
                self.error, len(species), species.ctypes.data, self.positions.ctypes.data,
                lattice.ctypes.data, periodic.ctypes.data))
            self._check()
            self.model = ct.c_void_p(api.new_d3_model(self.error, self.structure))
            self._check()
            pair = cutoffs.pair_angstrom / BOHR_ANGSTROM
            coordination = cutoffs.coordination_angstrom / BOHR_ANGSTROM
            width = cutoffs.smoothing_angstrom / BOHR_ANGSTROM
            api.set_model_realspace_cutoff_smooth(self.error, self.model, pair, pair, coordination, width, 0.)
            self._check()
            if cutoffs.method == RPBE_ZERO:
                param = api.load_zero_damping(self.error, b'rpbe', False)
            else:
                param = api.new_rational_damping(self.error, *RATIONAL_PARAMETERS[cutoffs.method])
            self.param = ct.c_void_p(param)
            self._check()
        except BaseException:
            self.close()
            raise

    def _check(self):
        if self.api.check_error(self.error):
            message = ct.create_string_buffer(1024)
            limit = ct.c_int(len(message))
            self.api.get_error(self.error, message, ct.byref(limit))
            raise RuntimeError(f'Simple DFT-D3 求值失败。{message.value.decode("utf-8", errors="replace")}')

    def evaluate(self, positions, gradient):
        import numpy as np

        np.multiply(positions, 1 / BOHR_ANGSTROM, out=self.positions)
        self.api.update_structure(self.error, self.structure, self.positions.ctypes.data, None)
        self._check()
        self.api.get_dispersion(self.error, self.structure, self.model, self.param, ct.byref(self.energy),
                                self.gradient.ctypes.data if gradient else None,
                                self.virial.ctypes.data if gradient else None)
        self._check()
        return self.energy.value, self.gradient if gradient else None

    def close(self):
        for name in ('param', 'model', 'structure', 'error'):
            handle = getattr(self, name)
            if handle:
                getattr(self.api, f'delete_{name}')(ct.byref(handle))

    def evaluate_many(self, positions):
        results = []
        for row in positions:
            energy, gradient = self.evaluate(row, gradient=True)
            results.append((energy, gradient.copy()))
        return results
