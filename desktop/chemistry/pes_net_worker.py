"""Model cache scoped to one ES application, library family and device."""

import sys

# CPython 3.12 platform queries can wait indefinitely on Windows WMI.
if sys.platform == 'win32':
    sys.modules.setdefault('_wmi', None)

from collections import deque
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import nullcontext
from dataclasses import dataclass
import hashlib
import hmac
import importlib.util
import importlib.metadata
import io
import json
import os
from pathlib import Path
import select
import socket
import socketserver
import threading
import time

# The host starts this script with Python's isolated flag.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from net_install import native_file, ordinary, plain_path, resolved_path
from pes_net_batch import GradientBatches, MACE_MH, SAME_REQUEST_MODELS, out_of_memory, predictions, signature
from pes_net_identity import encode_identity
from pes_net_cuda_failure import classify_net_gpu_error, is_cuda_context_lost, raise_if_cuda_context_lost
from pes_net_dispersion import (BOHR_ANGSTROM, COLD_SINGLEPOINT_CUDA_KERNEL, CUDA_D3_MAX_ELEMENT, HARTREE_EV,
                                RATIONAL_PARAMETERS, DispersionWork, recipe, supports_cold_singlepoint)
from pes_net_protocol import (BATCH_EG, ERROR, LANE_ENTERED, MAX_BATCH_EG, REQUEST, RESULT,
                              SESSION_ACTION, STARTED, TIMING_OPT, encode_json, send_response)


_ACCELERATOR_PENDING = object()
_WEIGHT_FIELDS = ('assetId', 'family', 'sha256', 'weightPath', 'bytes', 'distribution', 'backend', 'backendVersion')
_PET = 'pet-mad-1.6-xs'
_PET_MAD = frozenset((_PET, 'pet-mad-1.6-s'))
_PET_OMOL = 'pet-omol-s'
_MACE_RECOMPUTE = MACE_MH | {'mace-polar-1-m'}
_ONE_GIB = 2 ** 30
_THREE_GIB = 3 * _ONE_GIB
_FIVE_GIB = 5 * 2 ** 30
_BROKER_CANCEL_GRACE_SECONDS = 1.5


class Cancelled(Exception):
    pass


class PredictionError(ValueError):
    def __init__(self, message, code):
        super().__init__(message)
        self.code = code


def net_failure(error, device, torch):
    classified = classify_net_gpu_error(error, device, torch)
    if classified is not None:
        code, message = classified
        return dict(error=message, code=code)
    if isinstance(error, PredictionError):
        code = error.code
    elif isinstance(error, FloatingPointError):
        code = 'PES_NET_GEOMETRY'
    elif device == 'mps' and isinstance(error, (RuntimeError, NotImplementedError, TypeError)) and 'mps' in str(error).lower():
        return dict(error=f'Apple Silicon MPS 不支持当前计算操作，请手动切换设备为 CPU。{error}', code='PES_NET_DEVICE')
    elif isinstance(error, ImportError):
        code = 'PES_NET_RUNTIME'
    else:
        code = 'PES_NET_EVALUATION'
    return dict(error=str(error), code=code)


def validate_prediction(energy, gradient, hessian, positions, *, hessian_size=None):
    import numpy as np

    if gradient is not None and np.shape(gradient) != positions.shape:
        raise ValueError('NET 返回的梯度维度与输入结构不符。')
    size = positions.size if hessian_size is None else hessian_size
    if hessian is not None and np.shape(hessian) != (size, size):
        raise ValueError('NET 返回的 Hessian 维度与输入结构不符。')
    if not np.isfinite(energy) or (gradient is not None and not np.isfinite(gradient).all()):
        raise PredictionError('当前构型的 NET 能量或梯度为非有限值。', 'PES_NET_GEOMETRY')
    if hessian is not None and not np.isfinite(hessian).all():
        raise PredictionError('当前构型的 NET Hessian 含非有限值。', 'PES_NET_HESSIAN_NUMERICAL')


def release_aimnet_gradients(calc):
    # The bundled AIMNet calculator saves its last input tensors for the
    # derivative call. They are scratch state, even when the model stays warm.
    saved = getattr(calc, '_saved_for_grad', None)
    if saved is not None:
        saved.clear()


class Broker:
    def __init__(self, root, family, device):
        self.root = root
        self.family = family
        self.local_python = os.environ.get('ES_NET_LOCAL_PYTHON') == '1'
        self.requested_device = device
        self.device = ('mps' if sys.platform == 'darwin' else 'cuda') if device == 'gpu' else 'cpu'
        self.emulated = os.environ.get('SCIYUE_WINDOWS_X64_ON_ARM64') == '1'
        if sys.platform == 'win32' and not (os.environ.get('PROCESSOR_ARCHITEW6432') or os.environ.get('PROCESSOR_ARCHITECTURE')):
            # Job-launched Python may lack the Windows fallback used by platform.machine().
            from sysconfig import get_platform
            architecture = {'win-amd64':'AMD64', 'win-arm64':'ARM64', 'win32':'x86'}.get(get_platform())
            if architecture is not None:
                os.environ['PROCESSOR_ARCHITECTURE'] = architecture
        self.token = os.environ.pop('ES_NET_TOKEN')
        self.owned_model = os.environ.pop('ES_NET_MODEL', None)
        self.owned_weight = os.environ.pop('ES_NET_WEIGHT_SHA256', None)
        self.weight_path = os.environ.pop('ES_NET_WEIGHT_PATH', None) or None
        self.d3_table_path = os.environ.pop('ES_NET_D3_TABLE', None) or None
        self.warp_archive_sha256 = os.environ.pop('ES_NET_WARP_ARCHIVE_SHA256', None) or None
        self.chemistry_root = os.environ.pop('ES_NET_CHEMISTRY_ROOT', None)
        if self.owned_model == 'orbmol-v2' and self.device == 'cuda':
            # This private worker sets CUDA workspace policy before Torch loads.
            os.environ['CUBLAS_WORKSPACE_CONFIG'] = ':4096:8'
        self.periodic_assets = json.loads(os.environ.pop('ES_NET_PERIODIC_MODELS', '{}'))
        models_env = os.environ.pop('ES_NET_MODELS', '')
        manifest_file = root / 'runtime.json'
        if manifest_file.is_file():
            self.manifest = json.loads(native_file(manifest_file).read_text(encoding='utf-8'))
        elif self.local_python:
            self.manifest = {'models': json.loads(models_env or '{}')}
        else:
            raise FileNotFoundError(f'Missing NET runtime manifest: {manifest_file}')
        self.calculators = {}
        self.stress_calculators = {}
        self.retained_aimnet_graph = None
        self.mace_networks = {}
        self.mace_energy_forces = {}
        self.backend_versions = {}
        self.torch = None
        self.device_budget = None
        self.periodic_adapter = None
        self.dispersion_runtimes = {}
        self.dispersion_lane = ThreadPoolExecutor(max_workers=1, thread_name_prefix='net-dispersion')
        self.cuda_d3_available = None
        self.warm_cuda_d3_energy_kernels = set()
        self.net_stream = self.solvent_stream = self.d3_stream = None
        self.anysolv = None
        self.windows_net_graph_pool = {}
        self.net_parity = set()
        self.gradient_batches = GradientBatches(self)
        families = [family, 'aimnet'] if family == 'pet' else [family]
        self.solvent_root = plain_path(os.environ.pop('ES_NET_SOLVENT_ROOT', None) or root / 'solvent')
        shared_paths = os.environ.pop('ES_NET_PYTHON_PATHS', '')
        if shared_paths:
            self.python_paths = [str(plain_path(folder)) for folder in json.loads(shared_paths)]
        elif self.local_python:
            self.python_paths = []
        else:
            self.python_paths = [str(plain_path(root / name)) for name in (*families, 'common') if (root / name).is_dir()]
        self.solvent_paths = [str(self.solvent_root)] if self.solvent_root.is_dir() else []
        sys.path[:0] = [*self.python_paths, *self.solvent_paths]
        aimnet_cache = root / 'weights' / 'aimnet'
        if aimnet_cache.is_dir():
            os.environ['AIMNET_CACHE_DIR'] = str(aimnet_cache)
        elif self.weight_path:
            os.environ['AIMNET_CACHE_DIR'] = str(Path(self.weight_path).parent)

    def mace_network_key(self, model):
        if model not in MACE_MH or model not in self.periodic_assets:
            return None
        asset = self.periodic_assets[model]
        if asset.get('assetId') == 'mace-mh-1':
            return tuple(asset[field] for field in _WEIGHT_FIELDS)
        return None

    def weights_cached(self, model, sha256):
        if model in self.periodic_assets:
            asset = self.periodic_assets[model]
        else:
            asset = self.manifest['models'].get(model)
        return (asset is not None and asset['sha256'] == sha256
                and (model in self.calculators or self.mace_network_key(model) in self.mace_networks))

    def ensure_device(self, timing=None):
        started = time.perf_counter()
        import torch

        if timing is not None:
            timing['torchImportMs'] = (time.perf_counter() - started) * 1000
        self.torch = torch
        if self.device_budget is None:
            requested = getattr(self, 'requested_device', 'gpu' if self.device in ('gpu', 'cuda', 'mps') else 'cpu')
            if requested == 'gpu':
                if torch.cuda.is_available():
                    self.device = 'cuda'
                elif (sys.platform == 'darwin'
                      and getattr(torch.backends, 'mps', None) is not None
                      and torch.backends.mps.is_available()):
                    self.device = 'mps'
                else:
                    raise PredictionError(
                        '未检测到可用的 GPU 加速设备（NVIDIA CUDA 或 Apple Silicon MPS）。请检查驱动/PyTorch 安装或手动选择 CPU。',
                        'PES_NET_DEVICE',
                    )
            else:
                self.device = 'cpu'
            from pes_net_device_budget import prepare_net_device
            self.device_budget = prepare_net_device(torch, self.device, warp_archive_sha256=self.warp_archive_sha256)

    def calculator(self, model, sha256, *, stress=False, timing=None):
        key = None if stress else self.mace_network_key(model)
        cache = self.stress_calculators if stress else self.calculators
        sibling = self.mace_network_key(model) is not None and self.mace_network_key(model) == self.mace_network_key(self.owned_model)
        if self.owned_model is not None and (sha256 != self.owned_weight or model != self.owned_model and not sibling):
            raise PredictionError('该进程仅服务其已登记的 NET 模型和权重。', 'PES_NET_ASSET')
        periodic = model in self.periodic_assets
        asset = self.periodic_assets[model] if periodic else self.manifest['models'].get(model)
        if asset is None or asset['family'] != self.family or sha256 != asset['sha256']:
            raise PredictionError('NET 模型或权重身份不匹配。', 'PES_NET_ASSET')
        if model in cache:
            return cache[model]
        resident_network = self.mace_networks.get(key)
        if periodic:
            weights = native_file(asset['weightPath'])
            try:
                installed_version = importlib.metadata.version(asset['backend'])
            except importlib.metadata.PackageNotFoundError as error:
                raise PredictionError(f'当前 Python 环境缺少 {asset["backend"]} 运行库。', 'PES_NET_RUNTIME') from error
            if not self.local_python and installed_version != asset['backendVersion']:
                raise PredictionError('NET 运行库版本与权重配置不符。', 'PES_NET_RUNTIME')
        else:
            weights = native_file(self.weight_path or self.root / 'weights' / asset['file'])
        if resident_network is None:
            verification_started = time.perf_counter()
            try:
                with weights.open('rb') as stream:
                    if periodic and self.family == 'aimnet':
                        # Load the exact SHA-verified bytes for full-model checkpoints.
                        data = stream.read(asset['bytes'] + 1)
                        if len(data) != asset['bytes'] or hashlib.sha256(data).hexdigest() != sha256:
                            raise PredictionError('NET 权重文件校验失败。', 'PES_NET_ASSET')
                        weights = io.BytesIO(data)
                        del data
                    elif (asset.get('bytes') is not None and os.fstat(stream.fileno()).st_size != asset['bytes']
                          or hashlib.file_digest(stream, 'sha256').hexdigest() != sha256):
                        raise PredictionError('NET 权重文件校验失败。', 'PES_NET_ASSET')
            except OSError as error:
                raise PredictionError(f'无法读取 {asset.get("label", model)} 权重。{error}', 'PES_NET_ASSET') from error
            if timing is not None:
                timing['weightVerificationMs'] = (time.perf_counter() - verification_started) * 1000
        device_started = time.perf_counter()
        self.ensure_device(timing)
        load_started = time.perf_counter()
        if timing is not None:
            timing['deviceSetupMs'] = (load_started - device_started) * 1000 - timing['torchImportMs']
        if model in _PET_MAD or model == _PET_OMOL:
            from pes_net_pet import load_pet

            calculator = load_pet(weights, self.device, memory_budget=self.device_budget)
        elif periodic:
            if self.periodic_adapter is None:
                source = Path(__file__).with_name('pes_net_periodic.py')
                spec = importlib.util.spec_from_file_location('pes_net_periodic', source)
                adapter = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(adapter)
                self.periodic_adapter = adapter
            calculator = self.periodic_adapter.load_calculator(
                model, weights if resident_network is None else None, self.device, asset.get('head'), resident_network,
                **({'emulated': True} if getattr(self, 'emulated', False) else {}),
                **({'stress': True} if stress else {}))
            if key is not None and resident_network is None:
                self.mace_networks[key] = calculator.models[0]
        elif self.family == 'aimnet':
            from aimnet.calculators import AIMNet2Calculator
            from aimnet.calculators import derivatives
            derivatives.calculate_hessian = self.aim_hessian
            calculator = AIMNet2Calculator(str(weights), device=self.device, compile_model=False)
        else:
            from orb_models.forcefield import pretrained
            from orb_models.forcefield.inference.calculator import ORBCalculator
            # TF32 amplifies tiny first-call differences in the message-passing
            # layers. Use full FP32 products in the model's private CUDA worker.
            module, adapter = pretrained.orbmol_v2(
                weights_path=str(weights), device=self.device, compile=False,
                precision='float32-highest' if self.device == 'cuda' else 'float32-high')
            # This adapter is molecular. Direct distances keep zero-cell inputs
            # out of periodic image enumeration, including on the GPU.
            calculator = ORBCalculator(module, atoms_adapter=adapter, device=self.device,
                                       edge_method='knn_brute_force')
        if timing is not None:
            timing['providerLoadMs'] = (time.perf_counter() - load_started) * 1000
        cache[model] = calculator
        return calculator

    def aim_hessian(self, forces, coord, real_atom_mask=None):
        from pes_net_curvature import aimnet_hessian
        return aimnet_hessian(self.torch, forces, coord, self.check_live, real_atom_mask=real_atom_mask,
                              active_dofs=self.hessian_active_dofs, memory_budget=self.device_budget,
                              evidence=self.hessian_kernel_evidence)

    def orb_hessian(self, calc, atoms, check, active_dofs=None):
        from pes_net_curvature import orbmol_hessian
        batch = calc.adapter.from_ase_atoms(atoms=atoms, max_num_neighbors=calc.max_num_neighbors,
                                           edge_method=calc.edge_method, half_supercell=calc.half_supercell,
                                           device=self.device).to(self.device)
        module = calc.model
        training = module.training
        module.training = True  # Retain the gradient graph for exact second derivatives.
        try:
            result = module(batch)
            positions = batch.node_features['positions']
            gradient = -result[module.grad_forces_name].reshape(-1)
            return orbmol_hessian(self.torch, gradient, positions, check, active_dofs=active_dofs)
        finally:
            module.training = training

    def verify_owner(self, packet):
        token = packet.get('token')
        if not isinstance(token, str) or not hmac.compare_digest(token, self.token):
            raise PermissionError('Unrecognized NET request owner')

    def prepare(self, packet, check):
        self.verify_owner(packet)
        check()
        model, sha256 = packet['model'], packet['weightSha256']
        weight_cached = self.weights_cached(model, sha256)
        timing = {}
        self.calculator(model, sha256, timing=timing)
        check()
        return dict(ready=True, weightCached=weight_cached, timing=timing)

    def prewarm_weights(self, packet, check):
        """Speculative GPU loads require both CUDA and WDDM memory headroom."""
        self.verify_owner(packet)
        check()
        model, sha256 = packet['model'], packet['weightSha256']
        asset = self.periodic_assets.get(model) or self.manifest['models'].get(model)
        if (self.device != 'cuda' or model != self.owned_model or sha256 != self.owned_weight
                or not asset or asset['sha256'] != sha256):
            raise PredictionError('NET 预热与当前权重或设备不匹配。', 'PES_NET_ASSET')
        if self.weights_cached(model, sha256):
            return dict(ready=True, weightCached=True)
        self.ensure_device()
        memory = self.device_budget.sample()
        available = memory.headroom()
        required = _THREE_GIB + 3 * asset['bytes']
        if available is None or os.name == 'nt' and memory.wddm is None:
            return dict(ready=False, reason='memory-telemetry', requiredBytes=required)
        if available < required:
            return dict(ready=False, reason='gpu-memory', headroomBytes=available, requiredBytes=required)
        result = self.prepare(packet, check)
        return dict(result, headroomBytes=available)

    def configure_solvent(self, packet, check):
        from pes_net_anysolv import COMPACT_SHA256

        self.verify_owner(packet)
        check()
        value = packet.get('solventRoot')
        if not isinstance(value, str) or not Path(value).is_absolute():
            raise PredictionError('AnySolv 安装目录无效。', 'PES_NET_SOLVATION')
        try:
            root = resolved_path(value)
            ordinary(root / 'anysolv' / 'models' / 'model_compact.pt')
        except (OSError, ValueError) as error:
            raise PredictionError('AnySolv 安装缺少可用的 Compact 权重。', 'PES_NET_SOLVATION') from error
        if self.anysolv is None and root != self.solvent_root:
            paths = packet.get('solventPaths') or [str(root)]
            try:
                if not isinstance(paths, list) or any(not isinstance(folder, str) or not Path(folder).is_absolute() for folder in paths):
                    raise ValueError('Invalid AnySolv search paths')
                normalized = [plain_path(folder) for folder in paths]
                if root not in normalized:
                    raise ValueError('Missing AnySolv source root')
                for folder in normalized:
                    ordinary(folder, directory=True)
                paths = list(map(str, normalized))
            except (OSError, ValueError) as error:
                raise PredictionError('AnySolv 共享层路径无效。', 'PES_NET_SOLVATION') from error
            old = self.solvent_paths if hasattr(self, 'solvent_paths') else []
            additions = [folder for folder in paths if folder not in sys.path or folder in old]
            if old and old[0] in sys.path:
                index = sys.path.index(old[0])
                sys.path[index:index + len(old)] = additions
            else:
                sys.path[:0] = additions
            self.solvent_paths = additions
            self.solvent_root = root
        return dict(ready=True, solventRoot=str(self.solvent_root), weightSha256=COMPACT_SHA256)

    def create_atoms(self, packet, positions):
        model = packet['model']
        elements = packet['elements']
        cell = packet.get('cell')
        periodic = model in self.periodic_assets and model != _PET_OMOL and (model not in _PET_MAD or cell is not None)
        if model in _PET_MAD or model == _PET_OMOL:
            from ase.data import atomic_numbers

            maximum = 83 if model == _PET_OMOL else 102
            if any(not 1 <= atomic_numbers.get(symbol, 0) <= maximum for symbol in elements):
                raise PredictionError('输入元素超出该 PET 权重的拟合范围。', 'PES_NET_INPUT')
            if model in _PET_MAD and not periodic and (packet['charge'] != 0 or packet['multiplicity'] != 1
                                 or sum(atomic_numbers[symbol] for symbol in elements) % 2):
                raise PredictionError('PET-MAD-1.6 的孤立分子入口使用中性闭壳层训练态。', 'PES_NET_INPUT')
        if model == 'aimnet2-rxn' and (set(elements) - {'H', 'C', 'N', 'O'} or
                                       packet['charge'] != 0 or packet['multiplicity'] != 1):
            raise PredictionError('AIMNet2-rxn 用于 H/C/N/O 中性闭壳层结构。', 'PES_NET_INPUT')
        if model in ('aimnet2', 'aimnet2-nse') and set(elements) - set('H B C N O F Si P S Cl As Se Br I'.split()):
            raise PredictionError('当前 AIMNet2 权重不支持输入的元素。', 'PES_NET_INPUT')
        import numpy as np
        if not len(positions):
            raise PredictionError('无效的 NET 构型。', 'PES_NET_INPUT')
        if periodic:
            pbc = cell.get('pbc') if isinstance(cell, dict) else None
            valid = isinstance(pbc,list) and len(pbc)==3 and all(type(v) is bool for v in pbc)
            if not valid or not any(pbc) or (cell.get('pbcProvenance') or {}).get('kind') == 'unconfirmed':
                raise PredictionError('周期 NET 需要已确认的周期方向。', 'PES_NET_INPUT')
            vectors = np.asarray(cell['vectors'], dtype=float)
            if vectors.shape != (3, 3) or not np.isfinite(vectors).all() or np.linalg.slogdet(vectors)[0] == 0:
                raise PredictionError('固定晶胞 NET 的晶胞矢量无效。', 'PES_NET_INPUT')
            if packet.get('cellStress') and not all(pbc):
                from pes_net_protocol import valid_slab_cell
                if not valid_slab_cell(model, cell, packet.get('slabCellOpt')):
                    raise PredictionError('二维变晶需固定垂直真空轴且外压为零。', 'PES_NET_INPUT')
        elif cell is not None:
            raise PredictionError('当前分子 NET 模型不采用周期晶胞。', 'PES_NET_INPUT')
        from ase import Atoms
        # Only the private evaluation geometry uses XYZ. Both the NET and its
        # dispersion read these same Atoms. Keep packet.cell for source identity,
        # batch isolation, path images and all user-facing geometry.
        atoms = Atoms(elements, positions=positions, **(dict(cell=vectors, pbc=True) if periodic else {}))
        atoms.info.update(charge=packet['charge'], spin=packet['multiplicity'])
        if model == _PET_OMOL:
            atoms.info['spin_multiplicity'] = packet['multiplicity']
        return atoms

    def accelerated_eg(self, session, calc, aimnet_inputs=None, *, order=1):
        import numpy as np

        packet = session.packet
        model = packet['model']
        if (self.device != 'cuda' or session.eg_accelerator is None
                or (model != 'orbmol-v2' and getattr(calc, 'edge_method', None) == 'knn_brute_force')
                or order == 1 and aimnet_inputs is not None and not session.eg_eager_complete
                or order == 0 and model != 'orbmol-v2'):
            return None
        layout = session.aimnet_scalar_layout if aimnet_inputs is not None else None
        accelerator = session.eg_accelerator
        optional_output = False
        try:
            if accelerator is _ACCELERATOR_PENDING:
                retained = self.retained_aimnet_graph if layout is not None else None
                if retained is not None and retained[0] is calc and retained[1] == layout:
                    accelerator = retained[2]
                    if not accelerator.compatible_context():
                        accelerator = _ACCELERATOR_PENDING
                if accelerator is _ACCELERATOR_PENDING:
                    if aimnet_inputs is not None:
                        from pes_net_accelerator_aimnet import make_accelerator
                        accelerator = make_accelerator(calc, model=model, torch=self.torch,
                                                       weight_sha256=packet['weightSha256'])
                    else:
                        from pes_net_accelerator_periodic import make_accelerator
                        shared = dict(shared_mace=self.mace_energy_forces) if model in MACE_MH else {}
                        budget = getattr(self, 'device_budget', None)
                        if budget is not None:
                            shared['memory_budget'] = budget
                        accelerator = make_accelerator(calc, model=model, device=self.device, atoms=session.atoms,
                                                       windows_graph_pool=self.windows_net_graph_pool,
                                                       gradient_ceiling=packet.get('gradientWorkHint', packet.get('gradientCeiling')),
                                                       **shared)
                        if accelerator is not None:
                            accelerator.parity = self.net_parity
                            package = self.periodic_assets.get(model, {}).get('backend', 'orb-models')
                            if package not in self.backend_versions:
                                self.backend_versions[package] = importlib.metadata.version(package)
                            accelerator.weight_identity = (packet['weightSha256'], self.backend_versions[package])
                session.eg_accelerator = accelerator
            if order == 1 and not session.eg_eager_complete:
                verified = getattr(accelerator, 'first_gradient_verified', None)
                if verified is None or not verified():
                    return None
            if order == 0:
                energy_prediction = getattr(accelerator, 'energy', None)
                energy = energy_prediction(session.atoms) if energy_prediction is not None else None
                if energy is not None:
                    optional_output = getattr(accelerator, 'energy_mode', '') != 'eager'
                    validate_prediction(energy, None, None, session.positions)
                    return energy, None, accelerator.energy_mode
                return None
            result = None if accelerator is None else accelerator(session.atoms if aimnet_inputs is None else aimnet_inputs)
            if result is not None:
                energy, forces = result
                gradient = -np.asarray(forces)
                mode = getattr(accelerator, 'mode', 'accelerated')
                optional_output = mode != 'eager'
                validate_prediction(energy, gradient, None, session.positions)
                if layout is not None and mode == 'aimnet-native-graph':
                    # Carry only a verified replay across sequential sessions. The
                    # eager first E/G and vendor model/layout checks remain in force.
                    self.retained_aimnet_graph = (calc, layout, accelerator)
                elif layout is not None:
                    self.forget_aimnet_graph(accelerator)
                return energy, gradient, mode
            if layout is not None:
                self.forget_aimnet_graph(accelerator)
        except Cancelled:
            raise
        except Exception as error:
            # Only the optional path is disabled. The real request still runs
            # through the existing evaluator with its normal error semantics.
            raise_if_cuda_context_lost(error, self.device)
            if isinstance(error, (FloatingPointError, PredictionError)) and not optional_output:
                raise
            if out_of_memory(error, self.torch):
                session.note_gpu_memory_pressure()
            if layout is not None and accelerator is not None and accelerator is not _ACCELERATOR_PENDING:
                self.forget_aimnet_graph(accelerator)
                self.retire_aimnet_accelerator(accelerator)
            invalidate = getattr(accelerator, 'invalidate_parity', None)
            if invalidate is not None:
                invalidate()
            session.release_accelerator()
            print(f'NET {model} using eager E/G: {error}', file=sys.stderr, flush=True)
        return None

    def forget_aimnet_graph(self, accelerator):
        retained = self.retained_aimnet_graph
        if retained is not None and retained[2] is accelerator:
            self.retained_aimnet_graph = None

    @staticmethod
    def retire_aimnet_accelerator(accelerator):
        try:
            accelerator.retire()
        except Exception as error:
            print(f'NET AIMNet2 graph retirement: {error}', file=sys.stderr, flush=True)

    def retire_aimnet_graph(self):
        retained, self.retained_aimnet_graph = self.retained_aimnet_graph, None
        if retained is not None:
            self.retire_aimnet_accelerator(retained[2])

    def periodic_prediction(self, session, calc, order, check, mark_start):
        packet = session.packet
        model = packet['model']

        def evaluate(try_eg=None):
            return self.periodic_adapter.evaluate(calc, session.atoms, model, packet['charge'],
                                                  packet['multiplicity'], order, check, mark_start, try_eg)

        recompute = session.mace_recompute
        budget = getattr(self, 'device_budget', None) if self.device == 'cuda' and model in _MACE_RECOMPUTE else None
        demand = session.mace_peak_bytes.get(order) if budget is not None else None
        estimated = demand
        if not estimated and budget is not None and model == 'mace-polar-1-m' and order == 1:
            # The 480-/800-atom fixed-cell probes used up to 16 MiB of
            # allocator reserve per atom. Until this session has measured its
            # own peak, avoid taking the eager path into WDDM paging.
            estimated = len(session.positions) * (16 * 1024**2)
        if recompute is None and estimated:
            memory = budget.sample()
            guard = (memory.cuda_total or 0) // 10
            available = memory.headroom(guard)
            if memory.source == 'cuda+dxgi' and available is not None and available < estimated:
                self.release_windows_graph_pool()
                session.release_accelerator()
                self.torch.cuda.empty_cache()
                available = budget.sample().headroom(guard)
                if available is not None and available < estimated:
                    from pes_net_mace_recompute import MaceRecompute
                    recompute = MaceRecompute.create(self.torch, calc.models[0])
                    if recompute is not None:
                        session.note_gpu_memory_pressure()
        if recompute is None:
            try_eg = (lambda: self.accelerated_eg(session, calc)) if order == 1 else None
            try:
                if budget is None or demand is not None:
                    return evaluate(try_eg)
                cuda = self.torch.cuda
                initial_allocated, initial_reserved = cuda.memory_allocated(), cuda.memory_reserved()
                cuda.reset_peak_memory_stats()
                value = evaluate(try_eg)
                session.mace_peak_bytes[order] = max(0, cuda.max_memory_allocated() - initial_allocated,
                                                     cuda.max_memory_reserved() - initial_reserved)
                return value
            except RuntimeError as error:
                raise_if_cuda_context_lost(error, self.device)
                if self.device != 'cuda' or model not in _MACE_RECOMPUTE or not out_of_memory(error, self.torch):
                    raise
                from pes_net_mace_recompute import MaceRecompute

                recompute = MaceRecompute.create(self.torch, calc.models[0])
                if recompute is None:
                    raise
                session.note_gpu_memory_pressure()
            check()
            session.release_accelerator()
            self.torch.cuda.empty_cache()
        with recompute.applied():
            energy, gradient, details = evaluate()
        session.mace_recompute = recompute
        return energy, gradient, {**details, 'activationRecompute': True}

    def dispersion_recipe(self, packet):
        try:
            return recipe(packet, self.periodic_assets)
        except ValueError as error:
            raise PredictionError(str(error), 'PES_NET_DISPERSION') from error

    def model_context(self):
        if self.device != 'cuda':
            return nullcontext()
        cuda = self.torch.cuda
        if self.net_stream is None:
            device = cuda.current_device()
            self.net_stream, self.d3_stream, self.solvent_stream = (cuda.Stream(device=device) for _ in range(3))
        # Calculators are loaded outside this scope. Their initial tensors may
        # have been published on the caller's current stream.
        self.net_stream.wait_stream(cuda.current_stream())
        return cuda.stream(self.net_stream)

    def dispersion_mode(self, model, numbers, pbc, cutoffs):
        if self.device == 'cpu':
            return 'cpu-serial'
        if cutoffs.method not in RATIONAL_PARAMETERS or min(numbers) < 1 or max(numbers) > CUDA_D3_MAX_ELEMENT:
            return 'cpu-overlap'
        if self.device != 'cuda':
            return 'cpu-overlap'
        limit = (30 if model in _PET_MAD else 100) if any(pbc) else 800
        if len(numbers) <= limit:
            return 'cpu-overlap'
        if self.cuda_d3_available is None:
            try:
                self.cuda_d3_available = importlib.metadata.version('nvalchemi-toolkit-ops') == '0.5.0'
            except importlib.metadata.PackageNotFoundError:
                self.cuda_d3_available = False
        if not self.cuda_d3_available:
            # A previously installed ORB/PET environment may predate the
            # unified CUDA lane. Apply the same D3 recipe through the CPU DLL.
            return 'cpu-compatible'
        return 'cuda-staggered' if model in MACE_MH and len(numbers) >= 1000 else 'cuda-overlap'

    def dispersion_layout(self, owner, geometry, cutoffs, device):
        runtime = self.dispersion_runtimes.get(device)
        if runtime is None and device == 'cpu':
            from pes_net_dispersion import SimpleDftd3

            runtime = SimpleDftd3(self.root, self.chemistry_root)
        elif runtime is None:
            from pes_net_dispersion_cuda import CudaD3

            runtime = CudaD3(self.root, self.d3_stream.device.index, table_path=getattr(self, 'd3_table_path', None))
        self.dispersion_runtimes[device] = runtime
        if owner.dispersion_device != device:
            owner.release_dispersion()
            owner.dispersion_layout = runtime.create(*geometry, cutoffs)
            owner.dispersion_device = device
        return runtime, owner.dispersion_layout

    def cuda_dispersion_fallback(self, owner, error):
        raise_if_cuda_context_lost(error, self.device)
        try:
            self.d3_stream.synchronize()
        except RuntimeError as wait_error:
            raise_if_cuda_context_lost(wait_error, self.device)
            print(f'NET CUDA D3 wait: {wait_error}', file=sys.stderr, flush=True)
            raise PredictionError(f'外加色散求值失败。{error}', 'PES_NET_DISPERSION') from error
        owner.release_dispersion()
        if not (isinstance(error, (ImportError, OSError)) or out_of_memory(error, self.torch)):
            raise PredictionError(f'外加色散求值失败。{error}', 'PES_NET_DISPERSION') from error

    @staticmethod
    def dispersion_result(runtime, device, cutoffs, values, mode, started, submitted=None):
        identity = dict(cutoffs.identity(), library=runtime.library, libraryVersion=runtime.version, device=device)
        elapsed = time.perf_counter() - started
        timing = dict(dispersionSeconds=elapsed) if submitted is None else dict(
            dispersionSubmitSeconds=submitted - started, dispersionOverlapWallSeconds=elapsed)
        return [(energy, slope, identity) for energy, slope in values], dict(timing, route=mode, batchSize=len(values))

    def dispersion_rows(self, owner, geometry, cutoffs, positions, gradient, batch, mode):
        device = 'cuda' if mode.startswith('cuda') else 'cpu'
        started = time.perf_counter()
        scope = self.torch.cuda.stream(self.d3_stream) if device == 'cuda' else nullcontext()
        try:
            with scope:
                runtime, layout = self.dispersion_layout(owner, geometry, cutoffs, device)
                values = layout.evaluate_many(positions) if batch else [layout.evaluate(positions[0], gradient)]
        except Cancelled:
            raise
        except (ImportError, OSError, RuntimeError, ValueError) as error:
            if device != 'cuda':
                raise PredictionError(f'外加色散求值失败。{error}', 'PES_NET_DISPERSION') from error
            self.cuda_dispersion_fallback(owner, error)
            rows, timing = self.dispersion_rows(owner, geometry, cutoffs, positions, gradient, batch, 'cpu-fallback')
            timing['dispersionSeconds'] = time.perf_counter() - started
            return rows, timing
        return self.dispersion_result(runtime, device, cutoffs, values, mode, started)

    def submit_cuda_dispersion(self, owner, geometry, cutoffs, positions, gradient, batch, mode):
        started = time.perf_counter()
        stream = self.d3_stream

        def fallback():
            rows, timing = self.dispersion_rows(owner, geometry, cutoffs, positions, gradient, batch, 'cpu-fallback')
            timing['dispersionOverlapWallSeconds'] = time.perf_counter() - started
            return rows, timing

        def retire():
            try:
                stream.synchronize()
            except RuntimeError as error:
                raise_if_cuda_context_lost(error, self.device)
                print(f'NET CUDA D3 wait: {error}', file=sys.stderr, flush=True)

        # Warp's current stream belongs to its device context. Submit and
        # restore scope on the NET lane, then let the two hardware streams run
        # concurrently before collecting D3. This also serializes lazy init.
        try:
            with self.torch.cuda.stream(stream):
                runtime, layout = self.dispersion_layout(owner, geometry, cutoffs, 'cuda')
                ticket = layout.launch_rows(positions, gradient)
        except (ImportError, OSError, RuntimeError, ValueError) as error:
            self.cuda_dispersion_fallback(owner, error)
            return fallback, retire
        submitted = time.perf_counter()

        def collect():
            try:
                with self.torch.cuda.stream(stream):
                    values = layout.collect(ticket)
            except (ImportError, OSError, RuntimeError, ValueError) as error:
                self.cuda_dispersion_fallback(owner, error)
                return fallback()
            return self.dispersion_result(runtime, 'cuda', cutoffs, values, mode, started, submitted)

        return collect, retire

    def make_dispersion_work(self, owner, session, cutoffs, geometries, gradient, *, batch=False, pure_energy=False):
        if cutoffs is None:
            return None
        atoms = session.atoms
        if owner.dispersion_layout is None:
            geometry = (atoms.numbers.copy(), atoms.positions.copy(), atoms.cell.array.copy(), atoms.pbc.copy())
            owner.dispersion_geometry = geometry
        else:
            geometry = owner.dispersion_geometry
        mode = self.dispersion_mode(session.packet['model'], atoms.numbers, atoms.pbc, cutoffs)
        if (mode == 'cuda-overlap' and pure_energy and session.packet.get('singlepointEnergyOnly') is True
                and COLD_SINGLEPOINT_CUDA_KERNEL not in self.warm_cuda_d3_energy_kernels
                and supports_cold_singlepoint(session.packet['model'], len(atoms.numbers),
                                              atoms.cell.array, atoms.pbc, cutoffs)):
            mode = 'cpu-singlepoint-cold'
        positions = [positions.copy() for positions in geometries]
        work = DispersionWork(
            mode,
            lambda route: self.dispersion_rows(owner, geometry, cutoffs, positions, gradient, batch, route),
            lambda route: self.submit_cuda_dispersion(owner, geometry, cutoffs, positions, gradient, batch, route))
        if mode in ('cpu-overlap', 'cpu-compatible', 'cpu-singlepoint-cold'):
            work.start(self.dispersion_lane)
        return work

    def start_cuda_dispersion(self, work, model, total_atoms):
        if work is None or work.mode != 'cuda-overlap':
            return
        free = self.concurrency_headroom()
        if free is None or free < _THREE_GIB or model in MACE_MH and (total_atoms >= 1000 or free < _FIVE_GIB):
            work.mode = 'cuda-staggered'
        else:
            work.start_device()

    def close(self):
        self.dispersion_lane.shutdown(cancel_futures=True)
        self.retire_aimnet_graph()
        self.release_windows_graph_pool()
        for model in _PET_MAD:
            pet = getattr(self.calculators.get(model), '_es_fast_pet', None)
            if pet is not None:
                pet.release_graph()
        for runtime in self.dispersion_runtimes.values():
            runtime.close()
        if self.device_budget is not None:
            self.device_budget.close()

    def release_windows_graph_pool(self):
        if self.windows_net_graph_pool:
            from pes_net_accelerator_periodic import release_windows_graph_pool

            release_windows_graph_pool(self.windows_net_graph_pool)

    def evaluate(self, session, order, check, mark_start):
        import numpy as np
        packet = session.packet
        threads, model = packet['threads'], packet['model']
        if order not in (0, 1, 2) or type(threads) is not int or threads < 1:
            raise PredictionError('无效的 NET 请求参数。', 'PES_NET_INPUT')
        periodic = model in self.periodic_assets
        cutoffs = self.dispersion_recipe(packet)
        if order == 2 and (periodic or self.family == 'pet' or cutoffs is not None or packet.get('solvation')):
            raise PredictionError('当前 NET 模型的 Hessian 使用物理梯度差分。', 'PES_NET_HESSIAN_UNSUPPORTED')
        xyz = session.positions
        if not np.isfinite(xyz).all():
            raise PredictionError('无效的 NET 构型。', 'PES_NET_INPUT')
        if session.atoms is None:
            session.atoms = self.create_atoms(packet, xyz)
        else:
            session.atoms.positions[:] = xyz
        check()
        if packet.get('cellStress') is True:
            from pes_net_cell_stress import evaluate_cell_stress
            return evaluate_cell_stress(self, session, order, cutoffs, check, mark_start)
        work = self.make_dispersion_work(session, session, cutoffs, [xyz], order == 1, pure_energy=order == 0)
        try:
            result = self.evaluate_prediction(session, order, check, mark_start, work)
            if order == 0 and result[1].get('netDispersion', {}).get('device') == 'cuda':
                kernel = session.dispersion_layout.energy_kernel_key
                if kernel is not None:
                    self.warm_cuda_d3_energy_kernels.add(kernel)
            return result
        finally:
            if work is not None:
                work.drain()

    def evaluate_prediction(self, session, order, check, mark_start, dispersion_work):
        packet = session.packet
        threads, model = packet['threads'], packet['model']
        xyz = session.positions
        medium = packet.get('solvation')
        periodic = model in self.periodic_assets and model != _PET_OMOL and (model not in _PET_MAD or packet.get('cell') is not None)
        if medium is not None and (periodic or not isinstance(medium, dict) or medium.get('model') != 'anysolv'):
            raise PredictionError('此 NET 构型不支持所选隐式溶剂。', 'PES_NET_SOLVATION')
        if session.observe_timing:
            model_cached = model in self.calculators
            weight_cached = self.weights_cached(model, packet['weightSha256'])
            model_started = time.perf_counter()
        calc = self.calculator(model, packet['weightSha256'])
        if session.observe_timing:
            session.model_timing = dict(modelCached=model_cached, weightCached=weight_cached,
                                        modelLookupMs=(time.perf_counter() - model_started) * 1000)
        if threads != self.torch.get_num_threads():
            self.torch.set_num_threads(threads)
        correction = solvent_correction = ticket = None
        with self.model_context():
            self.start_cuda_dispersion(dispersion_work, model, len(xyz))
            try:
                if medium is not None:
                    allow_solvent_graph = self.solvent_overlap_allowed(model, len(xyz))
                    self.prepare_solvent(session, medium)
                    if self.device == 'cuda' and allow_solvent_graph:
                        solvent_at = time.perf_counter()
                        ticket = self.solvent_call(session.anysolv_layout.launch_async, xyz, gradient=order == 1,
                                                   stream=self.solvent_stream)
                model_at = time.perf_counter()
                if model in ('orbmol-v2', 'orb-v3-omat'):
                    from pes_net_accelerator_orb import with_orb_neighbor_fallback

                    def orb_prediction():
                        return self.model_prediction(session, calc, order, check, mark_start)

                    energy, g, h, details = with_orb_neighbor_fallback(calc, orb_prediction)
                    if calc.edge_method == 'knn_brute_force':
                        details['netNeighborMode'] = calc.edge_method
                        # OrbMol deliberately uses the native molecular neighbor builder.
                        if model != 'orbmol-v2':
                            session.release_accelerator()
                else:
                    energy, g, h, details = self.model_prediction(session, calc, order, check, mark_start)
                model_seconds = time.perf_counter() - model_at
                if dispersion_work is not None:
                    values, timing = dispersion_work.result(check)
                    correction = values[0]
                    details['netDispersionTiming'] = dict(modelSeconds=model_seconds, **timing)
                if medium is not None:
                    if ticket is None:
                        solvent_at = time.perf_counter()
                        solv_e, solv_g, identity, mode = self.solvent_call(session.anysolv_layout.evaluate,
                            xyz, gradient=order == 1, allow_graph=allow_solvent_graph, stream=self.solvent_stream)
                        details.update(netSolvationExecutionMode='serial', netSolvationSeconds=time.perf_counter() - solvent_at)
                    else:
                        pending, ticket = ticket, None
                        solv_e, solv_g, identity, mode = self.solvent_call(session.anysolv_layout.finish_async, pending)
                        details.update(netSolvationExecutionMode='overlap',
                                       netSolvationOverlapWallSeconds=time.perf_counter() - solvent_at)
                    solvent_correction = solv_e, solv_g, identity
                    details['netSolvationEvaluationMode'] = mode
                check()
            finally:
                if ticket is not None:
                    try:
                        session.anysolv_layout.discard_async(ticket)
                    except Exception as error:
                        print(f'NET AnySolv discard: {error}', file=sys.stderr, flush=True)
        return self.pack_prediction(packet, energy, g, h, details, correction, solvent_correction)

    @staticmethod
    def solvent_call(operation, *args, **kwargs):
        try:
            return operation(*args, **kwargs)
        except (ValueError, KeyError, ImportError, OSError) as error:
            raise PredictionError(f'AnySolv 求值失败。{error}', 'PES_NET_SOLVATION') from error

    def prepare_solvent(self, session, medium):
        if session.anysolv_layout is not None:
            return
        try:
            if self.anysolv is None:
                from pes_net_anysolv import AnySolvCompact

                self.anysolv = AnySolvCompact(self.solvent_root, memory_budget=self.device_budget)
            session.anysolv_layout = self.anysolv.create_layout(
                session.atoms, session.packet['charge'], session.packet['multiplicity'], medium['solvent'], self.device,
                descriptors=medium.get('descriptors'))
        except (ValueError, KeyError, ImportError, OSError) as error:
            raise PredictionError(f'AnySolv 求值失败。{error}', 'PES_NET_SOLVATION') from error

    def solvent_overlap_allowed(self, model, atoms):
        if self.device != 'cuda' or model == 'orbmol-v2' and atoms >= 1000:
            return False
        headroom = self.concurrency_headroom()
        if headroom is None or headroom < _THREE_GIB:
            return False
        if model in {'aimnet2-rxn', 'aimnet2-nse'}:
            # The optional solvent graph grew from 8 GiB at 800 atoms
            # to more than 16 GiB at 1200 on the fixed-shape pressure probe.
            # Count this process's existing reserve so replaying an already
            # allocated graph doesn't alternate between eager and capture.
            usable = headroom + self.torch.cuda.memory_reserved()
            return usable >= atoms * (14 * 1024**2)
        return True

    def concurrency_headroom(self):
        budget = getattr(self, 'device_budget', None)
        if budget is None:
            return self.torch.cuda.mem_get_info()[0]
        memory = budget.sample()
        if os.name == 'nt' and memory.source != 'cuda+dxgi':
            return None
        return memory.headroom()

    def model_prediction(self, session, calc, order, check, mark_start):
        import numpy as np

        packet = session.packet
        model = packet['model']
        periodic = model in self.periodic_assets and model != _PET_OMOL and (model not in _PET_MAD or packet.get('cell') is not None)
        xyz, atoms = session.positions, session.atoms
        axes = packet.get('hessianActiveDofs') if order == 2 else None
        if axes is not None:
            from pes_net_curvature import active_cartesian_dofs
            axes = active_cartesian_dofs(axes, xyz.size)
        if self.device == 'cuda' and model in MACE_MH and len(xyz) > 500:
            self.release_windows_graph_pool()
        retained = self.retained_aimnet_graph
        if retained is not None and (order != 1 or retained[0] is not calc or retained[1] != session.aimnet_scalar_layout):
            # Active sessions still own their original per-session references.
            self.retained_aimnet_graph = None
        del retained
        g = h = None
        details = {'energyGradientMode': 'eager'} if order == 1 else {}

        if model in _PET_MAD or model == _PET_OMOL:
            from pes_net_pet import PetLayout

            if session.pet_layout is None:
                if model == _PET_OMOL:
                    from pes_net_pet_omol_fast import PetOmolLayout
                    session.pet_layout = PetOmolLayout(atoms)
                else:
                    session.pet_layout = PetLayout(atoms)
            mark_start()
            energy, g, model_details = session.pet_layout.evaluate(calc, xyz, order == 1)
            details.update(model_details)
        elif periodic:
            energy, g, periodic_details = self.periodic_prediction(session, calc, order, check, mark_start)
            details.update(periodic_details)
        elif self.family == 'aimnet':
            if session.static_tensors is None:
                session.static_tensors = dict(numbers=self.torch.as_tensor(atoms.numbers, device=self.device),
                                              charge=self.torch.tensor([atoms.info['charge']], device=self.device),
                                              mult=self.torch.tensor([atoms.info['spin']], device=self.device))
            self.check_live = check
            self.hessian_active_dofs = axes
            self.hessian_kernel_evidence = {}
            coord_dtype = self.torch.float32 if self.device == 'mps' else None
            coord_value = np.asarray(xyz, dtype=np.float32) if coord_dtype is not None else xyz
            inputs = dict(session.static_tensors, coord=self.torch.as_tensor(coord_value, dtype=coord_dtype, device=self.device))
            try:
                mark_start()
                accelerated = self.accelerated_eg(session, calc, inputs) if order == 1 else None
                if accelerated is None:
                    out = calc(inputs, forces=order > 0, hessian=order == 2)
            finally:
                self.check_live = None
                self.hessian_active_dofs = None
                release_aimnet_gradients(calc)
            if accelerated is not None:
                energy, g, details['energyGradientMode'] = accelerated
            else:
                energy = out['energy'].item()
                if order:
                    g = -out['forces'].detach().cpu().numpy().reshape(xyz.shape)
                if order == 2:
                    details['hessianEvidence'] = {'vjp': self.hessian_kernel_evidence}
                    block = out['hessian'].detach().reshape(xyz.size, xyz.size)
                    if axes is not None:
                        ix = self.torch.as_tensor(axes, device=block.device)
                        block = block.index_select(0, ix).index_select(1, ix)
                    h = block.cpu().numpy()
        else:
            atoms.calc = calc
            try:
                mark_start()
                # Keep the first vendor E/G, graph parity, replay and full Hessian
                # on one reduction order, including after optional acceleration fails.
                scope = nullcontext()
                if model == 'orbmol-v2' and self.device == 'cuda':
                    from pes_net_accelerator_orb import deterministic_reductions
                    scope = deterministic_reductions(self.torch)
                with scope:
                    accelerated = self.accelerated_eg(session, calc, order=order) if order < 2 else None
                    if accelerated is not None:
                        energy, g, details['energyGradientMode' if order else 'energyPredictionMode'] = accelerated
                    else:
                        energy = atoms.get_potential_energy()
                        if order:
                            g = -atoms.get_forces()
                        if order == 2:
                            h = self.orb_hessian(calc, atoms, check, axes)
            finally:
                calc.reset()
        check()
        if (order > 0 and g is None) or (order == 2 and h is None):
            raise ValueError('NET 未返回本次请求需要的导数。')
        validate_prediction(energy, g, h, xyz, hessian_size=len(axes) if axes is not None else None)
        if axes is not None:
            details['hessianActiveDofs'] = axes.tolist()
        mode = details.get('energyGradientMode' if order else 'energyPredictionMode')
        if mode in ('orb-cuda-graph', 'orb-cuda-graph-e', 'mace-cuda-graph'):
            phase = getattr(session.eg_accelerator, 'graph_phase', None)
            if phase in ('capture', 'replay'):
                details['netGraphPhase'] = phase
        if order == 1:
            session.eg_eager_complete = True
            if self.device == 'cuda':
                details['batchState'] = self.batch_state(1)
        if session.gpu_memory_limited:
            details['gpuMemoryLimited'] = True
        return energy, g, h, details

    def batch_state(self, width):
        previous = getattr(self, 'last_batch_state', None)
        if previous is None or previous['size'] != width:
            self.last_batch_state = dict(size=width, batchSequence=time.perf_counter_ns() // 1000)
        return self.last_batch_state

    def pack_prediction(self, packet, energy, gradient, hessian, details, correction=None, solvent_correction=None):
        import numpy as np

        model = packet['model']
        package = (self.periodic_assets[model]['backend'] if model in self.periodic_assets
                   else {'aimnet': 'aimnet', 'orb': 'orb-models'}[self.family])
        if package not in self.backend_versions:
            self.backend_versions[package] = importlib.metadata.version(package)
        identity = {**details, 'model': model, 'device': self.device, 'weightSha256': packet['weightSha256'],
                    'backend': package, 'backendVersion': self.backend_versions[package],
                    'torchVersion': self.torch.__version__, 'torchThreads': self.torch.get_num_threads()}
        if packet.get('cell') is not None:
            identity.update(sourcePeriodicBoundaryFlags=list(packet['cell']['pbc']),
                            periodicBoundaryFlags=[True, True, True])
        # OrbMol's adapter consumes charge/spin from each geometry's Atoms.info.
        # Use the individual result packet even when the forward was batched.
        if model in ('orbmol-v2', _PET_OMOL):
            identity.update(electronicStateMode='charge-multiplicity',
                            charge=packet['charge'], multiplicity=packet['multiplicity'])
        if gradient is not None:
            gradient = np.asarray(np.asarray(gradient) * (BOHR_ANGSTROM / HARTREE_EV), dtype='<f8', order='C')
        if hessian is not None:
            hessian = np.asarray(np.asarray(hessian) * (BOHR_ANGSTROM ** 2 / HARTREE_EV), dtype='<f8', order='C')
        energy = float(energy) / HARTREE_EV
        if correction is not None:
            d3_energy, d3_gradient, d3_identity = correction
            identity['netDispersion'] = dict(d3_identity, modelEnergyHartree=energy, dispersionEnergyHartree=d3_energy)
            energy += d3_energy
            if gradient is not None:
                gradient += d3_gradient
        if solvent_correction is not None:
            solv_e, solv_g, solv_identity = solvent_correction
            increment = float(solv_e) / HARTREE_EV
            identity['netSolvation'] = dict(solv_identity, baseEnergyHartree=energy, correctionEnergyHartree=increment)
            energy += increment
            if gradient is not None:
                gradient += solv_g * (BOHR_ANGSTROM / HARTREE_EV)
        if not np.isfinite(energy) or (gradient is not None and not np.isfinite(gradient).all()):
            raise PredictionError('合成的 NET 能量或梯度为非有限值。', 'PES_NET_GEOMETRY')
        return energy, identity, gradient, hessian

    def predict_gradients(self, calc, rows):
        import numpy as np

        results = [None] * len(rows)
        accepted = []
        for index, row in enumerate(rows):
            try:
                row.check()
                session = row.session
                if not np.isfinite(session.positions).all():
                    raise PredictionError('无效的 NET 构型。', 'PES_NET_INPUT')
                if session.atoms is None:
                    session.atoms = self.create_atoms(session.packet, session.positions)
                else:
                    session.atoms.positions[:] = session.positions
                medium = session.packet.get('solvation')
                if medium is not None:
                    if session.packet.get('cell') is not None or medium.get('model') != 'anysolv':
                        raise PredictionError('此 NET 构型不支持所选隐式溶剂。', 'PES_NET_SOLVATION')
                    self.prepare_solvent(session, medium)
                row.mark_start()
                accepted.append((index, row))
            except (Cancelled, PredictionError, ValueError) as error:
                results[index] = error
        if accepted:
            first = accepted[0][1]
            model = first.session.packet['model']
            cutoffs = self.dispersion_recipe(first.session.packet)
            details = {'energyGradientMode': 'batch'}
            if model == 'orb-v3-omat':
                details.update(electronicStateMode='trained-state', stressRequested=False,
                               precision='float32-highest', neighbourCutoffAngstrom=6., maxNeighbours=120)
            elif model in MACE_MH:
                details.update(electronicStateMode='trained-state', stressRequested=False,
                               precision='float32', head=calc.head)
            sessions = [row.session for _, row in accepted]
            owner = accepted[0][1].scalar_session
            if model in SAME_REQUEST_MODELS.get(self.device, set()) and owner is None:
                raise NotImplementedError('This model only batches explicit requests from one PES task.')
            work = self.make_dispersion_work(owner or first.session, first.session, cutoffs,
                                             [session.positions for session in sessions], True, batch=True)
            corrections = [None] * len(sessions)
            solvent_rows = [None] * len(sessions)
            solvent_ticket = None
            if first.session.packet.get('solvation') is not None:
                from pes_net_anysolv import discard_corrections, evaluate_corrections, finish_corrections, launch_corrections
                solvent_inputs = [(session.anysolv_layout, session.positions) for session in sessions]
            else:
                solvent_inputs = []
            try:
                with self.model_context():
                    self.start_cuda_dispersion(work, model, sum(len(session.positions) for session in sessions))
                    solvent_warp = bool(solvent_inputs) and self.solvent_overlap_allowed(
                        model, sum(len(s.positions) for s in sessions))
                    # Packed 4x126 rxn rows had a consistent overlap benefit.
                    # NSE timings overlapped and the small rectangular rows slowed down.
                    overlap = (solvent_warp and model == 'aimnet2-rxn' and len(sessions) >= 4
                               and all(len(s.positions) >= 126 for s in sessions))
                    if overlap:
                        solvent_ticket = launch_corrections(solvent_inputs, gradient=True, stream=self.solvent_stream,
                                                           allow_warp=True)
                    model_at = time.perf_counter()
                    accelerator = self.gradient_batches.aimnet_accelerator(calc, sessions) if self.family == 'aimnet' else None
                    try:
                        values = predictions(calc, self.torch, sessions, self.device, self.family, accelerator, owner=owner)
                    finally:
                        if self.family == 'aimnet' and model not in MACE_MH:
                            release_aimnet_gradients(calc)
                    if work is not None:
                        model_seconds = time.perf_counter() - model_at
                        # Each surviving row retains its own result. Abandon the
                        # joined evaluation only if all its consumers cancelled.
                        def check_batch():
                            for _, row in accepted:
                                try:
                                    row.check()
                                    return
                                except Cancelled:
                                    continue
                            raise Cancelled()

                        corrections, timing = work.result(check_batch)
                        details['netDispersionTiming'] = dict(modelSeconds=model_seconds, **timing)
                    if solvent_inputs:
                        if solvent_ticket is not None:
                            solvent_rows = finish_corrections(solvent_ticket)
                            details['netSolvationExecutionMode'] = 'overlap' if solvent_ticket.overlapped else 'serial'
                        else:
                            solvent_rows = evaluate_corrections(solvent_inputs, gradient=True, allow_warp=solvent_warp)
                            details['netSolvationExecutionMode'] = 'serial'
            finally:
                try:
                    if solvent_ticket is not None:
                        discard_corrections(solvent_ticket)
                finally:
                    if work is not None:
                        work.drain()
            if accelerator is not None and accelerator.replayed:
                details['energyGradientMode'] = getattr(accelerator, 'mode', 'aimnet-native-graph')
            if self.device == 'cuda':
                details['batchState'] = self.batch_state(len(sessions))
            for (index, row), (energy, gradient, row_details), correction, solvent in zip(
                    accepted, values, corrections, solvent_rows, strict=True):
                session = row.session
                try:
                    row.check()
                    validate_prediction(energy, gradient, None, session.positions)
                    observation = {**details, **row_details}
                    if isinstance(solvent, Exception):
                        raise PredictionError(str(solvent), 'PES_NET_SOLVATION') from solvent
                    if solvent is not None:
                        solv_e, solv_g, solv_identity, mode = solvent
                        observation['netSolvationEvaluationMode'] = mode
                        solvent = solv_e, solv_g, solv_identity
                    results[index] = self.pack_prediction(session.packet, energy, gradient, None, observation,
                                                          correction, solvent)
                except (Cancelled, PredictionError, ValueError) as error:
                    results[index] = error
        return results, len(accepted)


class EvaluationSession:
    def __init__(self, packet):
        import numpy as np

        self.packet = packet
        self.positions = np.empty((len(packet['elements']), 3), dtype='<f8')
        self.atoms = None
        self.cell_stress = np.empty((3, 3), dtype='<f8') if packet.get('cellStress') is True else None
        self.cell_stress_layout = None
        self.pet_layout = None
        self.anysolv_layout = None
        self.static_tensors = None
        self.mace_recompute = None
        self.mace_peak_bytes = {}
        self.dispersion_layout = None
        self.dispersion_device = None
        self.dispersion_geometry = None
        self.gpu_memory_limited = False
        self.observe_timing = False
        self.model_timing = {}
        self.completed_gradients = 0
        self.eg_eager_complete = False
        self.eg_accelerator = _ACCELERATOR_PENDING
        self.aimnet_scalar_layout = (packet['weightSha256'], tuple(packet['elements']), packet['charge'],
                                     packet['multiplicity'], packet['threads']) if packet.get('model') == 'aimnet2' else None

    def release_accelerator(self, *, offer_reuse=False):
        accelerator, self.eg_accelerator = self.eg_accelerator, None
        # The stock AIMNet2 graph is managed by the broker's separate
        # retained slot. Prepared rxn/NSE graphs belong to this session.
        model = self.packet['model']
        if model != 'aimnet2' and hasattr(accelerator, 'retire'):
            try:
                if offer_reuse and model in (*MACE_MH, 'orb-v3-omat'):
                    accelerator.retire(offer_reuse=True)
                else:
                    accelerator.retire()
            except Exception as error:
                print(f'NET graph retirement: {error}', file=sys.stderr, flush=True)

    def release_dispersion(self):
        if self.dispersion_layout is not None:
            self.dispersion_layout.close()
            self.dispersion_layout = None
        self.dispersion_device = None

    def note_gpu_memory_pressure(self):
        self.gpu_memory_limited = True

    def release(self):
        for row in getattr(self, 'batch_rows', ()):
            row.release()
        self.batch_rows = []
        self.release_dispersion()
        if self.cell_stress_layout is not None:
            self.cell_stress_layout.close()
            self.cell_stress_layout = None
        self.dispersion_geometry = None
        self.release_accelerator(offer_reuse=True)
        if self.pet_layout is not None:
            close = getattr(self.pet_layout, 'close', None)
            if close is not None:
                close()
            self.pet_layout = None
        if self.anysolv_layout is not None:
            self.anysolv_layout.close()
            self.anysolv_layout = None
        self.atoms = None
        self.static_tensors = None
        self.mace_recompute = None


@dataclass
class GradientCall:
    session: EvaluationSession
    check: object
    mark_start: object
    scalar_session: EvaluationSession | None = None


class RequestHandler(socketserver.StreamRequestHandler):
    def check(self):
        try:
            closed = select.select([self.request], [], [], 0)[0] and not self.request.recv(1, socket.MSG_PEEK)
        except (OSError, ValueError) as error:
            raise Cancelled() from error
        if closed:
            raise Cancelled()

    def in_evaluation_lane(self, run, *, uses_device=True):
        def checked():
            self.check()
            if not uses_device:
                return run()
            self.server.check_device()
            try:
                return run()
            except Exception as error:
                self.server.observe_fault(error, self)
                raise

        return self.wait_for(self.server.submit_evaluation(checked))

    def wait_for(self, future):
        try:
            while not future.done():
                try:
                    return future.result(timeout=.1)
                except TimeoutError:
                    self.check()
            return future.result()
        except Cancelled:
            if not future.cancel() and future.running():
                self.server.guard_cancelled_evaluation(future)
            raise
        finally:
            future.cancel()

    def session(self, packet):
        # Create numeric buffers under the lane on the first session import,
        # alongside the broker's existing runtime imports.
        queued_at = time.perf_counter()
        session_wait_ms = 0.

        def create_session():
            nonlocal session_wait_ms
            session_wait_ms = (time.perf_counter() - queued_at) * 1000
            return self.server.create_session(packet)

        session = self.in_evaluation_lane(create_session, uses_device=False)
        try:
            self.evaluate_session(session, session_wait_ms)
        finally:
            # A disconnected handler can outlive a CUDA evaluation. Retire its
            # graph on the same lane, after any in-flight use has returned.
            try:
                self.server.submit_evaluation(lambda: self.server.release_session(session))
            except RuntimeError:
                pass  # The broker executor is already shutting down.

    def evaluate_session(self, session, session_wait_ms):
        self.identity_delta = session.packet.get('identityDeltaVersion') == 1
        coordinates = memoryview(session.positions).cast('B')
        identity = None
        batch_rows = session.batch_rows = []
        while header := self.rfile.read(REQUEST.size):
            if len(header) != REQUEST.size:
                return
            order, timing = REQUEST.unpack(header)
            if session.cell_stress is not None and order != 1:
                return
            if order == BATCH_EG:
                raw_count = self.rfile.read(1)
                if not raw_count or not 2 <= raw_count[0] <= MAX_BATCH_EG:
                    return
                # The connection reads the previous replies before reusing
                # these bounded, task-owned buffers and their ASE objects.
                count = raw_count[0]
                batch_rows.extend(EvaluationSession(session.packet) for _ in range(count - len(batch_rows)))
                rows = batch_rows[:count]
                for row in rows:
                    target = memoryview(row.positions).cast('B')
                    if self.rfile.readinto(target) != len(target):
                        return

                def mark_batch_start():
                    nonlocal timing
                    if timing:
                        timing = 0
                        try:
                            send_response(self.wfile, STARTED, time.time_ns() / 1e6)
                        except OSError as error:
                            raise Cancelled() from error

                calls = [GradientCall(row, self.check, mark_batch_start, session) for row in rows]
                for outcome, seconds in self.batch_results(calls):
                    identity = self.send_gradients(outcome, seconds, identity)
                self.server.notify_retirement(self)
                continue
            if self.rfile.readinto(coordinates) != len(coordinates):
                return
            if session.cell_stress is not None:
                cell_bytes = memoryview(session.cell_stress).cast('B')
                if self.rfile.readinto(cell_bytes) != len(cell_bytes):
                    return
            session.observe_timing = timing == TIMING_OPT
            session.model_timing = {}
            queued_at = time.perf_counter() if session.observe_timing else None
            lane_started = None
            first_session_wait_ms, session_wait_ms = session_wait_ms, 0.

            def mark_start():
                nonlocal timing
                self.check()
                if timing:
                    timing = False
                    try:
                        metadata = dict(brokerSetupMs=(time.perf_counter() - lane_started) * 1000,
                                        **session.model_timing) if session.observe_timing else None
                        send_response(self.wfile, STARTED, time.time_ns() / 1e6, metadata=metadata)
                    except OSError as error:
                        raise Cancelled() from error

            seconds = 0.

            def evaluate():
                nonlocal seconds, lane_started
                lane_started = time.perf_counter()
                try:
                    if queued_at is not None:
                        try:
                            metadata = dict(
                                brokerQueueMs=(lane_started - queued_at) * 1000,
                                sessionQueueMs=first_session_wait_ms)
                            weights_cached = getattr(self.server.broker, 'weights_cached', None)
                            if weights_cached is not None:
                                metadata['weightCached'] = weights_cached(session.packet['model'],
                                                                          session.packet['weightSha256'])
                            send_response(self.wfile, LANE_ENTERED, metadata=metadata)
                        except OSError as error:
                            raise Cancelled() from error
                    return self.server.broker.evaluate(session, order, self.check, mark_start)
                finally:
                    seconds = time.perf_counter() - lane_started

            if session.cell_stress is None and order == 1 and timing != TIMING_OPT and self.server.gradient_key(session) is not None:
                [(outcome, seconds)] = list(self.batch_results([GradientCall(session, self.check, mark_start)]))
                identity = self.send_gradients(outcome, seconds, identity)
                self.server.notify_retirement(self)
                continue
            try:
                energy, new_identity, gradient, hessian = self.in_evaluation_lane(evaluate)
            except (Cancelled, PermissionError):
                return
            except Exception as error:
                broker = self.server.broker
                send_response(self.wfile, ERROR, seconds=seconds,
                              metadata=net_failure(error, broker.device, broker.torch))
                self.server.notify_retirement(self)
                continue
            identity = self.send_gradients((energy, new_identity, gradient, hessian), seconds, identity)

    def batch_results(self, calls):
        futures = self.server.submit_gradients(calls)
        try:
            for future in futures:
                yield self.wait_for(future)
        finally:
            for future in futures:
                future.cancel()

    def send_gradients(self, outcome, seconds, identity):
        if isinstance(outcome, (Cancelled, PermissionError)):
            raise Cancelled()
        if isinstance(outcome, Exception):
            broker = self.server.broker
            send_response(self.wfile, ERROR, seconds=seconds,
                          metadata=net_failure(outcome, broker.device, broker.torch))
            return identity
        energy, new_identity, gradient, hessian = outcome
        # Corrected rows carry their own components, including equal-energy
        # symmetric displacements in the same batch. Updated execution modes
        # are published when they first apply or change during the session.
        if getattr(self, 'identity_delta', False):
            metadata, components = encode_identity(new_identity, identity)
        else:
            metadata = new_identity if {'netDispersion', 'netSolvation'} & new_identity.keys() or new_identity != identity else None
            components = b''
        send_response(self.wfile, RESULT, energy, seconds, metadata)
        if components:
            self.wfile.write(components)
        if gradient is not None:
            self.wfile.write(memoryview(gradient).cast('B'))
        if hessian is not None:
            self.wfile.write(memoryview(hessian).cast('B'))
        return new_identity

    def handle(self):
        try:
            self.request.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            raw = self.rfile.readline()
            if not raw:
                return
            packet = json.loads(raw)
            if not isinstance(packet, dict):
                return
            self.server.broker.verify_owner(packet)
            action = packet.get('action')
            if action in ('prepare', 'configure-solvent', 'prewarm-weights'):
                broker = self.server.broker
                try:
                    control = getattr(broker, action.replace('-', '_'))
                    result = self.in_evaluation_lane(lambda: control(packet, self.check))
                except Cancelled:
                    return
                except Exception as error:
                    result = net_failure(error, broker.device, broker.torch)
                self.wfile.write(encode_json(result) + b'\n')
            elif action == SESSION_ACTION:
                self.session(packet)
        except (OSError, ValueError, Cancelled):
            return
        finally:
            self.peer_finished = True
            self.server.notify_retirement(self)


class BrokerServer(socketserver.ThreadingTCPServer):
    daemon_threads = True

    def __init__(self, broker):
        self.broker = broker
        # Keep Torch's thread-local execution state on one stable thread while
        # allowing other owners to keep their connections open or read replies.
        self.evaluation_lane = ThreadPoolExecutor(max_workers=1)
        self.active_sessions = set()
        self.gradient_lock = threading.Lock()
        self.gradient_queue = deque()
        self.gradient_running = False
        self.fault_lock = threading.Lock()
        self.device_loss = None
        self.fault_notified = False
        self.cancel_watchdog_fired = False
        super().__init__(('127.0.0.1', 0), RequestHandler)

    def check_device(self):
        if self.device_loss is not None:
            raise PredictionError(self.device_loss[1], 'PES_NET_DEVICE_LOST')

    def observe_fault(self, error, handler):
        # Device execution is serialized on the evaluation lane. Store the
        # message only, since a traceback can retain an entire autograd graph.
        if self.device_loss is None and is_cuda_context_lost(error, self.broker.device):
            with self.fault_lock:
                self.device_loss = handler, str(error)
            if getattr(handler, 'peer_finished', False):
                self.notify_retirement(handler)

    def notify_retirement(self, handler):
        with self.fault_lock:
            if self.device_loss is None or self.device_loss[0] is not handler or self.fault_notified:
                return
            self.fault_notified = True
            print(json.dumps(dict(event='fatal', code='PES_NET_DEVICE_LOST', token=self.broker.token)), flush=True)

    def submit_evaluation(self, evaluate):
        return self.evaluation_lane.submit(evaluate)

    def guard_cancelled_evaluation(self, future):
        # Normal solver calls exit cooperatively; a blocked native import or
        # driver cannot check the stop flag. Coalesced rows keep the lane while
        # any consumer of that same native call is still connected.
        timer = threading.Timer(_BROKER_CANCEL_GRACE_SECONDS, self.retire_if_cancelled, (future,))
        timer.daemon = True
        timer.start()

    def retire_if_cancelled(self, future):
        if not future.running():
            return
        for check in getattr(future, 'coalesced_checks', ()):
            try:
                check()
            except Cancelled:
                continue
            return
        with self.fault_lock:
            if self.cancel_watchdog_fired or not future.running():
                return
            self.cancel_watchdog_fired = True
            print(json.dumps(dict(event='fatal', code='PES_NET_BROKER_STALLED',
                                  token=self.broker.token)), flush=True)

    def create_session(self, packet):
        session = EvaluationSession(packet)
        self.active_sessions.add(id(session))
        return session

    def release_session(self, session):
        if self.device_loss is not None:
            # The host retires this process. Destructors that enqueue more
            # CUDA work cannot repair a lost context.
            self.active_sessions.discard(id(session))
            return
        session.release()
        batches = getattr(self.broker, 'gradient_batches', None)
        if batches is not None:
            batches.release_session(session)
        identity = id(session)
        if identity in self.active_sessions:
            self.active_sessions.remove(identity)
            if not self.active_sessions:
                self._release_idle_cuda_cache()

    def _release_idle_cuda_cache(self):
        torch = getattr(self.broker, 'torch', None)
        if self.broker.device != 'cuda' or torch is None or not torch.cuda.is_initialized():
            return
        cuda = torch.cuda
        try:
            idle = cuda.memory_reserved() - cuda.memory_allocated()
            # Return large idle pools to the shared device. Under the existing
            # 3 GiB pressure floor, recover a useful pool sooner.
            if idle >= _THREE_GIB or (idle >= _ONE_GIB and cuda.mem_get_info()[0] < _THREE_GIB):
                cuda.empty_cache()
        except RuntimeError as error:
            print(f'NET idle CUDA cache retirement: {error}', file=sys.stderr, flush=True)

    def gradient_key(self, session, *, explicit=False):
        solvent = session.packet.get('solvation')
        if solvent is not None and (not explicit or not isinstance(solvent, dict) or solvent.get('model') != 'anysolv'):
            return None
        batches = getattr(self.broker, 'gradient_batches', None)
        if batches is not None and batches.accepts(session, explicit=explicit):
            try:
                key = signature(session)
                # Newly enabled paths consume one task's explicit batch. Do
                # not coalesce its rows with a separate optimizer's session.
                if solvent is not None or key[0] in SAME_REQUEST_MODELS.get(self.broker.device, set()):
                    return key, session
                return key
            except (KeyError, TypeError, ValueError):
                pass  # Report malformed scientific fields through scalar validation.
        return None

    def submit_gradients(self, calls):
        futures = [Future() for _ in calls]
        with self.gradient_lock:
            self.gradient_queue.extend((self.gradient_key(row.scalar_session or row.session,
                                                         explicit=row.scalar_session is not None), row, future)
                                       for row, future in zip(calls, futures))
            schedule = not self.gradient_running
            self.gradient_running = True
        if schedule:
            self.schedule_gradients()
        return futures

    def schedule_gradients(self):
        try:
            self.submit_evaluation(self.drain_gradients)
        except RuntimeError as error:
            with self.gradient_lock:
                pending = list(self.gradient_queue)
                self.gradient_queue.clear()
                self.gradient_running = False
            for _, _, future in pending:
                if future.set_running_or_notify_cancel():
                    future.set_result((error, 0.))

    def drain_gradients(self):
        with self.gradient_lock:
            key, first, future = self.gradient_queue.popleft()
            selected = [(first, future)]
            if key is not None:
                while (self.gradient_queue and self.gradient_queue[0][0] == key
                       and len(selected) < MAX_BATCH_EG):
                    _, row, future = self.gradient_queue.popleft()
                    selected.append((row, future))
        live = []
        for row, future in selected:
            if not future.set_running_or_notify_cancel():
                continue
            try:
                row.check()
            except Cancelled as error:
                future.set_result((error, 0.))
            else:
                live.append((row, future))
        if live:
            checks = tuple(row.check for row, _ in live)
            for _, future in live:
                future.coalesced_checks = checks
            try:
                self.check_device()
                if key is None:
                    values = [GradientBatches.single(live[0][0], self.broker)]
                else:
                    values = self.broker.gradient_batches.evaluate([row for row, _ in live])
                if len(values) != len(live):
                    raise ValueError('NET batch E/G result count differs from the request')
            except Exception as error:
                values = [(error, 0.)] * len(live)
            for (row, future), value in zip(live, values):
                if isinstance(value[0], Exception):
                    self.observe_fault(value[0], getattr(row.check, '__self__', None))
                future.set_result(value)
        with self.gradient_lock:
            schedule = bool(self.gradient_queue)
            self.gradient_running = schedule
        if schedule:
            self.schedule_gradients()

    def server_close(self):
        super().server_close()
        self.evaluation_lane.shutdown(cancel_futures=True)


def parent_watch(parent_pid):
    if os.name != 'nt':
        sys.stdin.buffer.read(1)
        os._exit(0)
    import ctypes
    from ctypes import wintypes
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel.WaitForSingleObject.restype = wintypes.DWORD
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    # Waiting on redirected stdin here interlocks with the Windows CRT used
    # during extension imports. A real process handle also avoids PID reuse.
    handle = kernel.OpenProcess(0x00100000, False, parent_pid)  # SYNCHRONIZE
    if not handle:
        os._exit(1)
    outcome = kernel.WaitForSingleObject(handle, 0xFFFFFFFF)
    kernel.CloseHandle(handle)
    os._exit(0 if outcome == 0 else 1)


def main():
    root, family, device, parent_pid = sys.argv[1:]
    broker = Broker(Path(root), family, device)
    try:
        with BrokerServer(broker) as server:
            print(json.dumps(dict(ready=True, port=server.server_address[1])), flush=True)

            threading.Thread(target=parent_watch, args=(int(parent_pid),), daemon=True).start()
            server.serve_forever()
    finally:
        broker.close()


if __name__ == '__main__':
    main()
