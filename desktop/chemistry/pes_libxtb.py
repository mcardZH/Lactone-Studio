"""Owned, sequential libxtb PES E/G with one mutable electronic state per node.

The desktop resolver supplies the verified runtime root. This module never
searches the user PATH, imports a research installation, or spawns CLI E/G.
Native Hessian keeps its existing provider. The locked GFN2 library can
also supply the same sparse atom-pair inventory as the CLI WBO writer.
"""
from __future__ import annotations

import ctypes as C
from contextlib import contextmanager
import copy
import hashlib
import json
import math
import os
from pathlib import Path
import re
import stat
import sys
import threading
import time

import numpy as np

from pes_core import (BOHR_ANGSTROM, PesCancelled, PesError, atom_numbers, electronic_accuracy, initial_positions,
                      native_electronic_failure, native_shared_failure, require)

P = C.c_void_p
QUIET_GFN2_LIBRARY_SHA256 = '7ab0810d1e9a309493b07026e380934ebf116cc8924227bbe6874434d7b49b3e'
TBLITE_FORK_LIBRARY_SHA256S = frozenset({
    '7d557b6293bf9808e214e71b7cac0874d794b05d2cad296658a002bcda5a6dcf',
    '86b27dbfe59a162e9f37266ae082c284cdf737b37c613972b75758f97f962ac0',
})
WBO_THRESHOLD = .1
_resident_api = None
_resident_tblite = None


def prepare_resident_api(runtime):
    """Retain only immutable library identity and bindings in a resident worker."""
    global _resident_api
    root = runtime.get('libxtbRoot')
    digest = runtime.get('libxtbManifestSha256')
    if _resident_api is None:
        _resident_api = LibXtbApi(root, 1, digest)
    require(Path(root) == _resident_api.root and digest == _resident_api.manifest_sha256,
            'Resident libxtb runtime identity changed', 'PES_LIBXTB_RUNTIME')
    return _resident_api


def close_resident_api():
    global _resident_api, _resident_tblite
    if _resident_api is not None:
        _resident_api.close()
        _resident_api = None
    _resident_tblite = None


def _digest(file):
    with file.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def _member(root, relative, *, allow_shared=False):
    require(isinstance(relative, str) and not Path(relative).is_absolute(), 'Invalid libxtb runtime member', 'PES_LIBXTB_RUNTIME')
    file = root / relative
    actual = file.resolve()
    require(actual.is_relative_to(root), 'libxtb runtime member escaped its root', 'PES_LIBXTB_RUNTIME')
    info = file.lstat()
    # Updated slots can hard link immutable runtime files. The caller verifies
    # the pinned manifest and member hashes before loading the native library.
    require(actual == file and stat.S_ISREG(info.st_mode) and info.st_size > 0
            and not getattr(info, 'st_file_attributes', 0) & getattr(stat, 'FILE_ATTRIBUTE_REPARSE_POINT', 0),
            'libxtb runtime member must be an ordinary file', 'PES_LIBXTB_RUNTIME')
    require(allow_shared or info.st_nlink == 1,
            'Shared libxtb runtime files require a trusted manifest digest', 'PES_LIBXTB_RUNTIME')
    return file


class LibXtbApi:
    def __init__(self, root, threads, expected_manifest=None):
        from conformer_gfnff import ordinary_directory
        require(isinstance(root, str) and Path(root).is_absolute(), 'Missing trusted libxtb runtime root', 'PES_LIBXTB_RUNTIME')
        self.root = ordinary_directory(Path(root))
        pinned = expected_manifest is not None
        require(not pinned or isinstance(expected_manifest, str) and re.fullmatch(r'[a-f0-9]{64}', expected_manifest),
                'Invalid libxtb runtime manifest digest', 'PES_LIBXTB_RUNTIME')
        manifest_bytes = _member(self.root, 'runtime.json', allow_shared=pinned).read_bytes()
        self.manifest_sha256 = hashlib.sha256(manifest_bytes).hexdigest()
        require(not pinned or expected_manifest == self.manifest_sha256,
                'libxtb runtime manifest identity changed', 'PES_LIBXTB_RUNTIME')
        manifest = json.loads(manifest_bytes.decode('utf-8'))
        require(manifest.get('schema') == 'ester-pes-libxtb-runtime/v1' and manifest.get('version') == '6.8.0'
                and manifest.get('apiVersion') == 20000 and isinstance(manifest.get('files'), list),
                'Unsupported libxtb runtime identity', 'PES_LIBXTB_RUNTIME')
        self.members = {}
        verified_digests = {}
        for entry in manifest['files']:
            relative = entry.get('path')
            require(relative not in self.members, 'Duplicate libxtb runtime member', 'PES_LIBXTB_RUNTIME')
            file = _member(self.root, relative, allow_shared=pinned)
            digest = _digest(file) if file.stat().st_size == entry.get('bytes') else None
            require(digest is not None and digest == entry.get('sha256'),
                    'libxtb runtime member identity changed', 'PES_LIBXTB_RUNTIME')
            self.members[relative] = entry
            verified_digests[relative] = digest
        default_lib = 'bin/libxtb.dll' if os.name == 'nt' else ('lib/libxtb.dylib' if sys.platform == 'darwin' else 'lib/libxtb.so')
        library_relative = manifest.get('libraryRelativePath', default_lib)
        parameter_relative = manifest.get('parameterDirectory', 'data')
        require(library_relative in self.members, 'libxtb library is absent from its manifest', 'PES_LIBXTB_RUNTIME')
        self.library_relative = library_relative
        self.library_file = _member(self.root, library_relative, allow_shared=pinned)
        self.parameter_files = {}
        self.parameter_sha256 = {}
        for method in ('gfn0', 'gfn1', 'gfn2', 'gfnff'):
            filename = '.param_gfnff.xtb' if method == 'gfnff' else f'param_{method}-xtb.txt'
            relative = manifest.get('parameters', {}).get(method, f'{parameter_relative}/{filename}')
            require(relative in self.members, 'libxtb parameter file is absent from its manifest', 'PES_LIBXTB_RUNTIME')
            self.parameter_files[method] = _member(self.root, relative, allow_shared=pinned)
            self.parameter_sha256[method] = verified_digests[relative]
        self.identity = dict(manifest.get('identity', {}), version='6.8.0', apiVersion=20000,
                             manifestSha256=self.manifest_sha256, librarySha256=verified_digests[library_relative])
        self._directories = []
        self._closed = False
        try:
            if os.name == 'nt':
                self._directories.append(os.add_dll_directory(str(self.library_file.parent)))
            self.lib = C.CDLL(str(self.library_file))
            self._bind()
            require(self.lib.xtb_getAPIVersion() == 20000, 'Loaded libxtb API version mismatch', 'PES_LIBXTB_RUNTIME')
            self.loaded_modules = self._loaded_modules()
            self._configure_threads(threads)
        except BaseException:
            self.close()
            raise

    def _bind(self):
        def bind(name, result, arguments):
            function = getattr(self.lib, name)
            function.restype, function.argtypes = result, arguments
        bind('xtb_getAPIVersion', C.c_int, [])
        for name in ('Environment', 'Calculator', 'Results'):
            bind('xtb_new' + name, P, [])
            bind('xtb_del' + name, None, [C.POINTER(P)])
        bind('xtb_delMolecule', None, [C.POINTER(P)])
        bind('xtb_checkEnvironment', C.c_int, [P])
        bind('xtb_getError', None, [P, C.c_char_p, C.POINTER(C.c_int)])
        bind('xtb_setOutput', None, [P, C.c_char_p])
        bind('xtb_releaseOutput', None, [P])
        bind('xtb_setVerbosity', None, [P, C.c_int])
        bind('xtb_newMolecule', P, [P, C.POINTER(C.c_int), P, P, P, P, P, P])
        bind('xtb_updateMolecule', None, [P, P, P, P])
        for method in ('0', '1', '2'):
            bind('xtb_loadGFN' + method + 'xTB', None, [P, P, P, C.c_char_p])
        bind('xtb_loadGFNFF', None, [P, P, P, C.c_char_p])
        bind('xtb_setSolvent', None, [P, P, C.c_char_p, P, P, P, C.c_char_p])
        bind('xtb_setAccuracy', None, [P, P, C.c_double])
        bind('xtb_setElectronicTemp', None, [P, P, C.c_double])
        bind('xtb_setMaxIter', None, [P, P, C.c_int])
        bind('xtb_singlepoint', None, [P, P, P, P])
        bind('xtb_getEnergy', None, [P, P, P])
        bind('xtb_getGradient', None, [P, P, P])
        if self.identity['librarySha256'] == QUIET_GFN2_LIBRARY_SHA256:
            bind('xtb_getBondOrders', None, [P, P, P])
            bind('xtb_copyResults', P, [P])

    def _loaded_modules(self):
        if os.name != 'nt':
            modules = {}
            library_relative = getattr(self, 'library_relative', None)
            for relative, entry in self.members.items():
                name = Path(relative).name
                if not (relative == library_relative or name == self.library_file.name
                        or re.fullmatch(r'.+\.(?:dylib|so(?:\.[^/\\]+)*)', name, re.I)):
                    continue
                actual = _member(self.root, relative)
                require(actual.stat().st_size == entry.get('bytes') and _digest(actual) == entry['sha256'],
                        'Loaded libxtb dependency identity mismatch', 'PES_LIBXTB_RUNTIME')
                modules[name] = str(actual.resolve())
            require(self.library_file.name in modules,
                    'Loaded libxtb module was not identified', 'PES_LIBXTB_RUNTIME')
            return modules
        kernel = C.WinDLL('kernel32', use_last_error=True)
        kernel.GetModuleHandleW.argtypes, kernel.GetModuleHandleW.restype = [C.c_wchar_p], P
        kernel.GetModuleFileNameW.argtypes, kernel.GetModuleFileNameW.restype = [P, C.c_wchar_p, C.c_uint32], C.c_uint32
        modules = {}
        for relative, entry in self.members.items():
            name = Path(relative).name
            if Path(name).suffix.lower() != '.dll' or name.lower().startswith(('api-ms-', 'ext-ms-')):
                continue
            handle = self.lib._handle if name.lower() == 'libxtb.dll' else kernel.GetModuleHandleW(name)
            if not handle:
                continue
            buffer = C.create_unicode_buffer(32768)
            require(kernel.GetModuleFileNameW(handle, buffer, len(buffer)) > 0,
                    'Cannot identify a loaded libxtb module', 'PES_LIBXTB_RUNTIME')
            actual = Path(buffer.value)
            require(_digest(actual) == entry['sha256'], 'Loaded libxtb dependency identity mismatch', 'PES_LIBXTB_RUNTIME')
            if name.lower() in ('libxtb.dll', 'libopenblas.dll'):
                require(actual.resolve() == (self.root / relative).resolve(),
                        'The libxtb/BLAS module was loaded from another runtime', 'PES_LIBXTB_RUNTIME')
            modules[name] = str(actual)
        require('libxtb.dll' in modules and 'libopenblas.dll' in modules,
                'Loaded libxtb/BLAS modules were not identified', 'PES_LIBXTB_RUNTIME')
        return modules

    def _configure_threads(self, threads):
        require(type(threads) is int and threads > 0, 'Missing PES thread grant')
        self.thread_settings = {'grantThreads': threads}
        self._thread_controls = []
        if os.name == 'nt':
            targets = (
                (self.loaded_modules.get('libopenblas.dll'), 'openblas_set_num_threads', 'openblas_get_num_threads', 'blasThreads', True),
                (self.loaded_modules.get('libgomp-1.dll'), 'omp_set_num_threads', 'omp_get_max_threads', 'ompThreads', True),
            )
        else:
            blas_file = next((p for name, p in self.loaded_modules.items() if 'libopenblas' in name.lower()), str(self.library_file))
            omp_file = next((p for name, p in self.loaded_modules.items() if 'libomp' in name.lower() or 'libgomp' in name.lower()), str(self.library_file))
            targets = (
                (blas_file, 'openblas_set_num_threads', 'openblas_get_num_threads', 'blasThreads', False),
                (omp_file, 'omp_set_num_threads', 'omp_get_max_threads', 'ompThreads', False),
            )
        for file, symbol, getter, label, required in targets:
            if required:
                require(file is not None, 'libxtb threading runtime was not identified', 'PES_LIBXTB_RUNTIME')
            elif file is None:
                continue
            library = C.CDLL(file)
            function = getattr(library, symbol) if required else getattr(library, symbol, None)
            observe = getattr(library, getter) if required else getattr(library, getter, None)
            if function is None or observe is None:
                continue
            function.argtypes, function.restype = [C.c_int], None
            function(threads)
            observe.argtypes, observe.restype = [], C.c_int
            actual = observe()
            require(0 < actual <= threads, 'libxtb threading exceeds its actual resource grant', 'PES_LIBXTB_RUNTIME')
            self.thread_settings[label] = actual
            self._thread_controls.append((function, observe, label))

    def bind_current_thread(self):
        # libgomp's ICV is local to the calling thread. Even when callers use a
        # serialized helper pool, every actual C invocation keeps this grant.
        self.set_current_threads(self.thread_settings['grantThreads'])

    def set_current_threads(self, threads):
        require(type(threads) is int and threads > 0, 'Missing PES thread grant')
        self.thread_settings['grantThreads'] = threads
        for configure, observe, label in self._thread_controls:
            # The libgomp reduction order varies even for identical geometries.
            # Keep OpenBLAS on its full grant during the ordered retry.
            ordered = label == 'ompThreads' and getattr(self, '_ordered_omp', False)
            configure(1 if ordered else threads)
            actual = observe()
            require(0 < actual <= threads,
                    'libxtb threading exceeds its actual resource grant', 'PES_LIBXTB_RUNTIME')
            self.thread_settings[label] = actual

    def close(self):
        if self._closed:
            return
        self._closed = True
        for handle in self._directories:
            handle.close()
        self._directories.clear()


class _ForceFieldChart:
    """Keep the initial GFN-FF topology's lattice representatives fixed."""

    def __init__(self, reference, lattice, periodic):
        self.lattice = lattice
        self.periodic = periodic
        try:
            self.inverse = np.linalg.inv(lattice)
        except np.linalg.LinAlgError:
            raise PesError('GFN-FF 固定拓扑所用的周期晶胞无效。', 'XTB_PERIODIC_FORCE_FIELD_IMAGE_CHANGED') from None
        fraction = (reference / BOHR_ANGSTROM) @ self.inverse
        self.images = np.zeros_like(fraction)
        self.images[:, periodic] = -np.floor(fraction[:, periodic])
        self.offsets = self.images @ lattice

    def coordinates_bohr(self, positions):
        lifted = positions / BOHR_ANGSTROM + self.offsets
        fraction = (lifted @ self.inverse)[:, self.periodic]
        low, high = fraction.min(axis=0), fraction.max(axis=0)
        require(np.isfinite(fraction).all() and np.all(high - low < 1 - 2e-8),
                'GFN-FF 固定拓扑的原子像已超出同一连续晶胞表示，未更改原子像或接受该步。',
                'XTB_PERIODIC_FORCE_FIELD_IMAGE_CHANGED')
        # A common translation keeps the periodic Hamiltonian unchanged and
        # leaves the source chart, Cartesian forces and atom indices untouched.
        translation = ((1 - low - high) / 2) @ self.lattice[self.periodic]
        return lifted + translation


class _Node:
    def __init__(self, owner, key, positions, *, diagnostic=False, seed=None, previous_copy=None):
        self.owner, self.key, self.lib = owner, key, owner.api.lib
        self.env = self.mol = self.calc = self.res = None
        self.output_open = False
        self.calls = 0
        self.closed = False
        self.seeded = seed is not None
        self.last_geometry = self.last_result = None
        self.quiet_scc = owner.quiet_scc and not diagnostic
        self.capture_wbo = owner.resident_bond_orders and not diagnostic
        self.path = owner.log_directory / (hashlib.sha256(json.dumps(key).encode()).hexdigest() + '.log')
        self.numbers = owner.numbers
        # Each calculator parameterizes the same task reference, then updates
        # only its own molecule. Current node coordinates never define a new FF.
        reference = owner.reference_positions if owner.ff_model is not None else positions
        self.positions = np.ascontiguousarray(owner.backend_coordinates_bohr(reference), dtype=np.float64)
        self.gradient = np.zeros_like(self.positions)
        try:
            self.env = P(self.lib.xtb_newEnvironment())
            require(bool(self.env), 'libxtb could not create an environment', 'PES_LIBXTB_FAILED')
            if not self.quiet_scc:
                self._output()
            self.lib.xtb_setVerbosity(self.env, 0 if self.quiet_scc else 2)
            method = owner.request['method']
            count, charge = C.c_int(len(self.numbers)), C.c_double(owner.request['charge'])
            solver_spin = owner.request.get('uhf') if method == 'gfnff' else owner.request['uhf']
            spin = C.c_int(solver_spin) if solver_spin is not None else None
            self.mol = P(self.lib.xtb_newMolecule(self.env, C.byref(count), self.numbers.ctypes.data,
                self.positions.ctypes.data, C.byref(charge), C.byref(spin) if spin is not None else None,
                owner.lattice.ctypes.data if owner.lattice is not None else None,
                owner.periodic.ctypes.data if owner.periodic is not None else None))
            self.check()
            self.calc = P(self.lib.xtb_newCalculator())
            if seed is None:
                self.res = P(self.lib.xtb_newResults())
            else:
                pointer = self.lib.xtb_copyResults(seed)
                require(pointer and pointer != seed.value and pointer != previous_copy,
                        'libxtb did not allocate an independent electronic result', 'PES_LIBXTB_FAILED')
                self.res = P(pointer)
            require(bool(self.mol) and bool(self.calc) and bool(self.res), 'libxtb native allocation failed', 'PES_LIBXTB_FAILED')
            loader = 'xtb_loadGFNFF' if method == 'gfnff' else 'xtb_loadGFN' + method[-1] + 'xTB'
            parameter = owner.api.parameter_files[method]
            getattr(self.lib, loader)(self.env, self.mol, self.calc,
                                     str(parameter).encode('utf-8'))
            self.check()
            solvent = owner.request.get('solvation')
            if solvent:
                self.lib.xtb_setSolvent(self.env, self.calc, solvent['solvent'].encode('ascii'), None, None, None, b'alpb')
                self.check()
            self.lib.xtb_setAccuracy(self.env, self.calc, owner.accuracy)
            if owner.has_scc:
                self.lib.xtb_setElectronicTemp(self.env, self.calc, owner.temperature)
                self.lib.xtb_setMaxIter(self.env, self.calc, owner.scc_limit)
            self.check()
        except BaseException:
            self.close()
            raise
        finally:
            self._release_output()

    def check(self, *, electronic=False):
        if self.lib.xtb_checkEnvironment(self.env):
            length = C.c_int(16384)
            text = C.create_string_buffer(length.value)
            self.lib.xtb_getError(self.env, text, C.byref(length))
            message = text.value.decode('utf-8', errors='replace')
            failure = None
            if electronic and not native_shared_failure(message):
                failure = native_electronic_failure(message, has_scc=self.owner.has_scc)
                if failure is None and self.owner.has_scc and re.search(
                        r'\bSelf consistent charge iterator did not converge\b', message, re.I):
                    failure = ('PES_XTB_SCC', message)
            raise PesError(message or 'libxtb reported a native calculation failure',
                           failure[0] if failure else 'PES_LIBXTB_FAILED')

    def _output(self):
        self.path.write_bytes(b'')
        self.lib.xtb_setOutput(self.env, str(self.path).encode('utf-8'))
        self.output_open = True

    def _release_output(self):
        if self.output_open and self.env:
            self.lib.xtb_releaseOutput(self.env)
            self.output_open = False

    def evaluate(self, positions):
        self.owner.ctx.check_cancelled()
        if not self.quiet_scc:
            self._output()
        started = time.perf_counter()
        cold = self.calls == 0 and not self.seeded
        try:
            self.positions[:] = self.owner.backend_coordinates_bohr(positions)
            self.lib.xtb_updateMolecule(self.env, self.mol, self.positions.ctypes.data, None)
            self.check()
            self.owner.ctx.check_cancelled()
            self.owner.invocations += 1
            self.owner.evaluation_started()
            self.lib.xtb_singlepoint(self.env, self.mol, self.calc, self.res)
            self.check(electronic=True)
            self.owner.ctx.check_cancelled()
            energy = C.c_double()
            self.lib.xtb_getEnergy(self.env, self.res, C.byref(energy))
            self.lib.xtb_getGradient(self.env, self.res, self.gradient.ctypes.data)
            self.check()
            require(math.isfinite(energy.value) and np.isfinite(self.gradient).all(),
                    'libxtb returned nonfinite energy or gradient', 'PES_XTB_EVALUATION')
        finally:
            self._release_output()
        iterations = None
        criterion = 'environment-and-finite-eg'
        if self.quiet_scc:
            # The locked libxtb 6.8 GFN2 API flags SCC exhaustion as an
            # environment error even with verbosity disabled.
            criterion = 'native-environment-and-finite-eg'
        elif self.owner.has_scc:
            log = self.path.read_text(encoding='utf-8', errors='replace')
            matches = re.findall(r'convergence criteria satisfied after\s+(\d+) iterations', log)
            require(bool(matches), 'libxtb did not confirm electronic convergence', 'PES_XTB_SCC')
            iterations = int(matches[-1])
            criterion = 'scc-log-and-environment'
        self.calls += 1
        electronic = dict(provider='libxtb', nodeId=self.key[1], coldStart=cold,
                          sccIterations=iterations, convergenceCriterion=criterion,
                          seconds=time.perf_counter() - started, settingsId=self.owner.settings_id)
        if self.owner.ff_model is not None:
            electronic['ffModelId'] = self.owner.ff_model['modelId']
        result = dict(energyHartree=float(energy.value), gradientHartreePerBohr=self.gradient.copy(),
                      electronicState=electronic)
        if self.capture_wbo:
            self.last_geometry = positions.copy()
            self.last_result = result
        return result

    def bond_orders(self):
        self.owner.ctx.check_cancelled()
        count = len(self.numbers)
        orders = np.full((count, count), np.nan, order='F')
        self.lib.xtb_getBondOrders(self.env, self.res, orders.ctypes.data)
        self.check()
        self.owner.ctx.check_cancelled()
        require(np.isfinite(orders).all(), 'libxtb returned nonfinite atom-pair bond orders', 'PES_BOND_ORDERS_INVALID')
        # The xTB 6.8.0 writer emits wbo(j, i) for j < i and wbo(j, i) > 0.1.
        np.fill_diagonal(orders, 0.)
        for right in range(1, count):
            upper = orders[:right, right]
            upper[upper <= WBO_THRESHOLD] = 0.
            orders[right, :right] = upper
        return orders

    def close(self):
        if self.closed:
            return
        self.closed = True
        errors = []
        try:
            self._release_output()
        except Exception as error:
            errors.append(str(error))
        for name, field in (('Results', 'res'), ('Calculator', 'calc'), ('Molecule', 'mol'), ('Environment', 'env')):
            pointer = getattr(self, field)
            if pointer:
                try:
                    getattr(self.lib, 'xtb_del' + name)(C.byref(pointer))
                except Exception as error:
                    errors.append(str(error))
                setattr(self, field, None)
        if errors:
            raise PesError('; '.join(errors), 'PES_RESOURCE_CLEANUP')


class LibXtbEvaluator:
    def __init__(self, request, runtime, workspace, *, native=None, quiet_scc=None):
        from conformer_gfnff import ordinary_directory
        self.request, self.native = copy.deepcopy(request), native
        self.workspace = ordinary_directory(Path(workspace))
        require(request.get('method') in ('gfn0', 'gfn1', 'gfn2', 'gfnff'), 'Unsupported libxtb E/G method')
        verified_gfn2 = request['method'] == 'gfn2' and bool(runtime.get('libxtbManifestSha256'))
        require(not quiet_scc or verified_gfn2,
                'Quiet SCC requires the host-verified GFN2 libxtb runtime', 'PES_LIBXTB_RUNTIME')
        self.has_scc = request['method'] in ('gfn1', 'gfn2')
        parameters = request.get('parameters', {})
        self.accuracy = electronic_accuracy(request)
        self.lattice = self.periodic = None
        cell = request['structure'].get('cell')
        if cell and any(cell.get('pbc', ())):
            require(request['method'] in ('gfn0', 'gfnff'),
                    'Fixed-cell GFN1/GFN2 require a tblite evaluator')
            require(not request.get('solvation'), 'Periodic libxtb requests do not use ALPB')
            self.lattice = np.ascontiguousarray(np.asarray(cell['vectors'], dtype=np.float64) / BOHR_ANGSTROM)
            self.periodic = np.ascontiguousarray(cell['pbc'], dtype=np.bool_)
            require(self.lattice.shape == (3, 3) and np.isfinite(self.lattice).all() and self.periodic.shape == (3,),
                    'Invalid fixed-cell geometry')
        self.temperature = parameters.get('electronicTemperatureK', 300.) if self.has_scc else None
        self.scc_limit = parameters.get('maxSccIterations', request.get('maxSccIterations', 250)) if self.has_scc else None
        require(type(self.accuracy) in (int, float) and math.isfinite(self.accuracy) and self.accuracy > 0,
                'Electronic accuracy must be positive')
        require(not self.has_scc or type(self.temperature) in (int, float) and math.isfinite(self.temperature) and self.temperature >= 0,
                'Electronic temperature must be nonnegative')
        require(not self.has_scc or type(self.scc_limit) is int and 0 < self.scc_limit <= 2147483647,
                'SCC iteration limit must fit the positive libxtb C-int argument')
        self.ff_model = copy.deepcopy(request.get('ffModel')) if request['method'] == 'gfnff' else None
        self.reference_positions = None
        self.force_field_chart = None
        if request['method'] == 'gfnff':
            model = self.ff_model
            require(isinstance(model, dict) and model.get('schemaVersion') == 1 and model.get('method') == 'gfnff'
                    and isinstance(model.get('modelId'), str) and model['modelId'], 'Missing fixed GFN-FF model', 'PES_FF_MODEL')
            reference = model.get('reference', {})
            atoms = reference.get('atoms', [])
            source = request['structure']['atoms']
            source_multiplicity = (request['structure'].get('multiplicity') if request.get('operation') == 'md'
                                   else request['uhf'] + 1)
            require(model.get('atomOrder') == [atom['id'] for atom in source]
                    and [(a.get('id'), a.get('element')) for a in atoms] == [(a['id'], a['element']) for a in source]
                    and reference.get('charge') == request['charge'] and reference.get('multiplicity') == source_multiplicity
                    and model.get('solvation') == request.get('solvation'),
                    'GFN-FF reference atom order, electronic state or solvent mismatch', 'PES_FF_MODEL')
            self.reference_positions = np.asarray([[a.get(key) for key in ('x', 'y', 'z')] for a in atoms], dtype=float)
            require(self.reference_positions.shape == (len(source), 3) and np.isfinite(self.reference_positions).all(),
                    'Invalid GFN-FF reference geometry', 'PES_FF_MODEL')
            if self.periodic is not None:
                self.force_field_chart = _ForceFieldChart(self.reference_positions, self.lattice, self.periodic)
        self.shared_api = _resident_api is not None
        self.api = (prepare_resident_api(runtime) if self.shared_api else
                    LibXtbApi(runtime.get('libxtbRoot'), request['threads'], runtime.get('libxtbManifestSha256')))
        qualified_library = (bool(runtime.get('libxtbManifestSha256'))
                             and self.api.identity.get('librarySha256') == QUIET_GFN2_LIBRARY_SHA256)
        qualified_gfn2 = qualified_library and verified_gfn2 and self.periodic is None
        if quiet_scc is True and not qualified_gfn2:
            if not self.shared_api:
                self.api.close()
            raise PesError('Quiet SCC requires the qualified GFN2 library binary', 'PES_LIBXTB_RUNTIME')
        self.quiet_scc = qualified_gfn2 and quiet_scc is not False
        self.resident_bond_orders = qualified_gfn2
        self.can_fork_displacement_seed = qualified_library and self.has_scc and self.periodic is None
        # GFN0 rebuilds its occupation, EEQ and geometry-dependent Hamiltonian
        # on every E/G. GFN-FF has no electronic seed and its per-node force
        # field is constructed from the same validated reference geometry.
        self.displacement_probe_policy = (
            'independent-fixed-model-evaluations' if qualified_library and not self.has_scc else None)
        # Explicit quiet mode is used by Δ-ALPB. Its parent retains the
        # cancellation policy and requests the diagnostic from the failed lane.
        self.diagnose_quiet_failure = self.quiet_scc and quiet_scc is None
        if self.shared_api:
            self.api.set_current_threads(request['threads'])
        self.parameter_identity = dict(provider='libxtb', parameterSource='locked-runtime-file',
            parameterSha256=self.api.parameter_sha256[request['method']],
            librarySha256=self.api.identity.get('librarySha256'), version=self.api.identity['version'],
            apiVersion=self.api.identity.get('apiVersion'))
        if self.ff_model is not None and self.ff_model.get('parameterIdentity') is not None:
            if self.ff_model['parameterIdentity'] != self.parameter_identity:
                if not self.shared_api:
                    self.api.close()
                raise PesError('GFN-FF model parameters differ from the loaded runtime', 'PES_FF_MODEL_RUNTIME')
        self.numbers = np.ascontiguousarray(atom_numbers(request), dtype=np.int32)
        self.settings = dict(runIdentity=request.get('runIdentity'), atomIds=[atom['id'] for atom in request['structure']['atoms']],
                             method=request['method'], charge=request['charge'], solvation=request.get('solvation'),
                             accuracy=self.accuracy, electronicTemperatureK=self.temperature, maxSccIterations=self.scc_limit,
                             threads=request['threads'], memoryBudgetBytes=request.get('memoryBudgetBytes'),
                             threading=dict(self.api.thread_settings),
                             engineIdentity=self.api.identity)
        if 'uhf' in request:
            self.settings['uhf'] = request['uhf']
        if self.ff_model is not None:
            self.settings['ffModel'] = self.ff_model
        self.settings_id = hashlib.sha256(json.dumps(self.settings, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
        self.log_directory = self.workspace / 'libxtb'
        self.log_directory.mkdir(exist_ok=True)
        ordinary_directory(self.log_directory)
        self.nodes, self.lock = {}, threading.RLock()
        self.closed = False
        self.calls = self.cold_starts = self.warm_starts = self.failures = self.releases = 0
        self.invocations = self.cancelled_calls = self.created_nodes = self.reset_nodes = 0
        self.last = None
        self.last_failure = None
        self.bond_order_reads = 0

    def bind(self, context):
        self.ctx = context
        if self.native is not None:
            self.native.bind(context)

    def evaluation_started(self):
        if self.invocations == 1:
            self.ctx.emit('evaluation-started', dict(physicalEvaluationStartedAtMs=time.time_ns() / 1e6,
                          backend='libxtb', clockSource='native-boundary'))

    def backend_coordinates_bohr(self, positions):
        if self.force_field_chart is not None:
            return self.force_field_chart.coordinates_bohr(positions)
        return positions / BOHR_ANGSTROM

    def __call__(self, positions, *, need_bond_orders=False):
        return self.evaluate_node(positions, node_id=None, need_bond_orders=need_bond_orders)

    def has_cached_bond_order_result(self, positions, node_id):
        with self.lock:
            if self.closed or not self.resident_bond_orders:
                return False
            key = ('default', None) if node_id is None else ('node', node_id)
            node = self.nodes.get(key)
            return (node is not None and not node.closed and node.last_result is not None
                    and np.array_equal(node.last_geometry, positions))

    def evaluate_node(self, positions, *, node_id=None, need_bond_orders=False):
        with self.lock:
            require(not self.closed, 'libxtb evaluator is closed')
            self.ctx.check_cancelled()
            if need_bond_orders and not self.resident_bond_orders:
                require(self.request['method'] != 'gfnff', 'GFN-FF has no wavefunction bond orders', 'PES_BOND_ORDERS_INVALID')
                require(self.native is not None, 'This task cannot read native wavefunction bond orders', 'PES_BOND_ORDERS_INVALID')
                return self.native(positions, need_bond_orders=True)
            self.api.bind_current_thread()
            xyz = np.asarray(positions, dtype=float)
            key = ('default', None) if node_id is None else ('node', node_id)
            node = self.nodes.get(key)
            original_attempts = self.invocations
            evaluated = False
            try:
                if node is None:
                    node = _Node(self, key, xyz)
                    self.nodes[key] = node
                    self.created_nodes += 1
                if need_bond_orders and self.has_cached_bond_order_result(xyz, node_id):
                    result = node.last_result
                else:
                    result = node.evaluate(xyz)
                    evaluated = True
                    state = result['electronicState']
                    self.calls += 1
                    self.cold_starts += int(state['coldStart'])
                    self.warm_starts += int(not state['coldStart'])
                    self.last = dict(state, energyHartree=result['energyHartree'])
                if need_bond_orders:
                    orders = node.bond_orders()
                    self.bond_order_reads += 1
                    return dict(result, bondOrders=orders, bondOrderMissingPairUpperBound=WBO_THRESHOLD,
                                bondOrderSourceField='libxtb:xtb_getBondOrders')
                return result
            except BaseException as error:
                if isinstance(error, PesCancelled):
                    self.cancelled_calls += 1
                else:
                    self.failures += 1
                if node is not None:
                    try:
                        if not isinstance(error, PesCancelled):
                            if (self.diagnose_quiet_failure and not evaluated
                                    and self.invocations > original_attempts):
                                self._diagnose_failure(xyz, node_id, error)
                            self._retain_failure(node, positions, error)
                    finally:
                        self.nodes.pop(key, None)
                        try:
                            node.close()
                        except Exception as cleanup:
                            if isinstance(error, PesError):
                                error.diagnostics = dict(error.diagnostics or {}, cleanupWarning=str(cleanup))
                        self.releases += 1
                        self.reset_nodes += 1
                raise

    def _diagnose_failure(self, positions, node_id, error):
        try:
            diagnostic = self.verbose_diagnostic(positions, node_id)
        except PesCancelled:
            raise
        except Exception as failure:
            diagnostic = dict(status='unavailable', message=str(failure))
        if isinstance(error, PesError):
            error.diagnostics = dict(error.diagnostics or {}, verboseDiagnostic=diagnostic)

    def _retain_failure(self, node, positions, error):
        # One latest failure per physical node, not a per-E/G coordinate/log
        # history. Accepted scientific results are owned by the outer workflow.
        evidence = dict(nodeId=node.key[1], settings=self.settings, settingsId=self.settings_id,
                        positionsAngstrom=np.asarray(positions).tolist(), error=str(error),
                        code=getattr(error, 'code', 'PES_LIBXTB_FAILED'))
        diagnostic = (getattr(error, 'diagnostics', None) or {}).get('verboseDiagnostic')
        if diagnostic is not None:
            evidence['verboseDiagnostic'] = diagnostic
        self.last_failure = evidence
        target = node.path.with_suffix('.failure.json')
        try:
            target.write_text(json.dumps(evidence, allow_nan=False), encoding='utf-8')
            if node.path.exists():
                node.path.with_suffix('.failure.log').write_bytes(node.path.read_bytes())
        except OSError as storage:
            if isinstance(error, PesError):
                error.diagnostics = dict(error.diagnostics or {}, recoveryWarning=str(storage))

    def verbose_diagnostic(self, positions, node_id):
        """Capture native output once, from a fresh diagnostic electronic state."""
        with self.lock:
            self.ctx.check_cancelled()
            node = None
            key = ('diagnostic', node_id)
            original_attempts = self.invocations
            detail = dict(status='completed')
            try:
                self.api.bind_current_thread()
                node = _Node(self, key, positions, diagnostic=True)
                node.evaluate(positions)
            except PesCancelled:
                raise
            except Exception as error:
                detail = dict(status='error', code=getattr(error, 'code', 'PES_LIBXTB_FAILED'), message=str(error))
            finally:
                self.invocations = original_attempts
                if node is not None:
                    node.close()
            file = self.log_directory / (hashlib.sha256(json.dumps(key).encode()).hexdigest() + '.log')
            if file.is_file():
                detail['logPath'] = str(file)
                with file.open('rb') as stream:
                    stream.seek(max(0, file.stat().st_size - 8192))
                    detail['nativeLogTail'] = stream.read(8192).decode('utf-8', errors='replace')
            return detail

    def release_node(self, node_id):
        with self.lock:
            node = self.nodes.pop(('node', node_id), None)
            if node is not None:
                node.close()
                self.releases += 1
                if not self.quiet_scc:
                    try:
                        node.path.unlink(missing_ok=True)
                    except OSError:
                        pass  # The owned task cache still holds this rebuildable log.

    def fork_displacement_seed(self, seed_id, plus_id, minus_id):
        """Clone two native wavefunctions without updating the central result."""
        if not self.can_fork_displacement_seed:
            return False
        with self.lock:
            self.ctx.check_cancelled()
            seed = self.nodes.get(('node', seed_id))
            keys = (('node', plus_id), ('node', minus_id))
            require(not self.closed and seed is not None and seed.calls > 0
                    and len({seed_id, plus_id, minus_id}) == 3,
                    'Invalid libxtb Hessian seed or displacement node identity', 'PES_LIBXTB_FAILED')
            self.api.bind_current_thread()
            reference = seed.positions * BOHR_ANGSTROM
            resident = tuple(self.nodes.get(key) for key in keys)
            occupied = {seed.res.value, *(node.res.value for node in resident if node is not None)}
            created, copies = {}, {}
            try:
                for key, node in zip(keys, resident):
                    self.ctx.check_cancelled()
                    if node is None:
                        created[key] = _Node(self, key, reference)
                        occupied.add(created[key].res.value)
                    pointer = self.api.lib.xtb_copyResults(seed.res)
                    require(pointer and pointer not in occupied,
                            'libxtb did not allocate an independent Hessian result', 'PES_LIBXTB_FAILED')
                    copies[key] = P(pointer)
                    occupied.add(pointer)
                self.ctx.check_cancelled()
            except BaseException:
                for result in copies.values():
                    self.api.lib.xtb_delResults(C.byref(result))
                for node in created.values():
                    node.close()
                raise
            for key, node in zip(keys, resident):
                node = created[key] if node is None else node
                self.api.lib.xtb_delResults(C.byref(node.res))
                node.res, node.seeded = copies[key], True
                node.last_geometry = node.last_result = None
                self.nodes[key] = node
            self.created_nodes += len(created)
            return True

    def seed_optimization_trial(self, accepted_id, trial_id):
        with self.lock:
            self.ctx.check_cancelled()
            if not self.can_fork_displacement_seed:
                self.release_node(trial_id)
                return False
            accepted_key, trial_key = ('node', accepted_id), ('node', trial_id)
            accepted, trial = self.nodes[accepted_key], self.nodes.get(trial_key)
            self.api.bind_current_thread()
            if trial is None:
                reference = accepted.positions * BOHR_ANGSTROM
                self.nodes[trial_key] = _Node(self, trial_key, reference, seed=accepted.res)
                self.created_nodes += 1
            else:
                pointer = self.api.lib.xtb_copyResults(accepted.res)
                require(pointer and pointer not in (accepted.res.value, trial.res.value),
                        'libxtb could not copy the accepted OPT electronic state', 'PES_LIBXTB_FAILED')
                self.api.lib.xtb_delResults(C.byref(trial.res))
                trial.res, trial.seeded = P(pointer), True
                trial.last_geometry = trial.last_result = None
            return True

    def promote_optimization_trial(self, accepted_id, trial_id):
        with self.lock:
            accepted_key, trial_key = ('node', accepted_id), ('node', trial_id)
            accepted, trial = self.nodes[accepted_key], self.nodes[trial_key]
            require(trial.calls > 0, 'libxtb OPT trial did not converge', 'PES_LIBXTB_FAILED')
            self.nodes[accepted_key], self.nodes[trial_key] = trial, accepted
            trial.key, accepted.key = accepted_key, trial_key

    @contextmanager
    def ordered_ts_retry(self):
        """Isolate the second-leg reduction policy, including native CalcFC."""
        with self.lock:
            api, native = self.api, self.native
            previous = getattr(api, '_ordered_omp', False), getattr(native, '_ordered_omp', False)
            try:
                api._ordered_omp = native._ordered_omp = True
                api.bind_current_thread()
                yield dict(api.thread_settings)
            finally:
                api._ordered_omp, native._ordered_omp = previous
                api.bind_current_thread()

    def physical_hessian(self, positions, step):
        if self.native is None or self.request['method'] in ('gfn0', 'gfnff'):
            return None  # Existing central differences use this same task model.
        return self.native.physical_hessian(positions, step)

    def evidence(self):
        result = dict(engine='libxtb', version='6.8.0', engineIdentity=self.api.identity,
                    loadedModules=self.api.loaded_modules, providerSettings=self.settings, settingsId=self.settings_id,
                    spinTreatment='requested-unpaired-electrons', maxSccIterations=self.scc_limit,
                    accuracy=self.accuracy, electronicTemperatureK=self.temperature,
                    libxtbEvaluations=self.calls, coldStarts=self.cold_starts, warmStarts=self.warm_starts,
                    attemptedLibxtbEvaluations=self.invocations, cancelledElectronicEvaluations=self.cancelled_calls,
                    createdElectronicNodes=self.created_nodes, resetElectronicNodes=self.reset_nodes,
                    activeElectronicNodes=len(self.nodes), releasedElectronicNodes=self.releases,
                    failedElectronicEvaluations=self.failures, lastEvaluation=self.last,
                    lastElectronicFailure=self.last_failure,
                    bondOrderReads=self.bond_order_reads,
                    nativeHessianCalls=getattr(self.native, 'hessian_evaluations', 0),
                    attemptedNativeHessianCalls=getattr(self.native, 'hessian_attempts', 0),
                    solvationEvidence=(dict(model='alpb', solvent=self.request['solvation']['solvent'],
                        sourceField='libxtb:xtb_setSolvent', settingsId=self.settings_id)
                        if self.calls > 0 and self.request.get('solvation') else None),
                    nativeAuxiliaryProvider=self.native.evidence() if self.native is not None else None)
        if self.ff_model is not None:
            result['ffModel'] = copy.deepcopy(self.ff_model)
            result['ffModelRuntime'] = dict(initialization='shared-reference-geometry-per-node',
                modelId=self.ff_model['modelId'], parameterSource='locked-runtime-file', engineIdentity=self.api.identity,
                parameterIdentity=self.parameter_identity,
                referenceSha256=hashlib.sha256(json.dumps(self.ff_model['reference'], sort_keys=True,
                    separators=(',', ':')).encode()).hexdigest())
        if self.displacement_probe_policy is not None:
            result['displacementProbePolicy'] = self.displacement_probe_policy
        return result

    def close(self):
        with self.lock:
            if self.closed:
                return
            self.closed = True
            errors = []
            for key, node in list(self.nodes.items()):
                try:
                    node.close()
                    self.releases += 1
                except Exception as error:
                    errors.append(str(error))
                finally:
                    self.nodes.pop(key, None)
            try:
                if self.shared_api:
                    self.api.set_current_threads(1)
                else:
                    self.api.close()
            except Exception as error:
                errors.append(str(error))
            if errors:
                raise PesError('; '.join(errors), 'PES_RESOURCE_CLEANUP')


def _library_stamp(stream):
    info = os.fstat(stream.fileno())
    if not info.st_ino or not info.st_dev:
        return None
    if os.name != 'nt':
        change_time = info.st_ctime_ns
    else:
        import msvcrt

        # Python's Windows st_ctime is creation time. Use the NTFS change
        # time as well so same-size writes that restore mtime still rehash.
        class BasicInfo(C.Structure):
            _fields_ = [(name, C.c_int64) for name in ('creation', 'access', 'write', 'change')] \
                + [('attributes', C.c_uint32)]

        query = C.WinDLL('kernel32', use_last_error=True).GetFileInformationByHandleEx
        query.argtypes = (P, C.c_int, P, C.c_uint32)
        query.restype = C.c_int
        basic = BasicInfo()
        if not query(msvcrt.get_osfhandle(stream.fileno()), 0, C.byref(basic), C.sizeof(basic)) or not basic.change:
            return None
        change_time = basic.change
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, change_time


def _load_tblite(library, expected_hash):
    global _resident_tblite
    with library.open('rb') as stream:
        stamp = _library_stamp(stream)
        if _resident_tblite is not None and _resident_tblite[0] == library:
            _, verified_hash, verified_stamp, dll = _resident_tblite
            if stamp is not None and stamp == verified_stamp and expected_hash == verified_hash:
                return dll
        actual_hash = hashlib.file_digest(stream, 'sha256').hexdigest()
        if actual_hash != expected_hash or stamp != _library_stamp(stream):
            raise RuntimeError('tblite library identity changed')
        if _resident_tblite is not None and _resident_tblite[0] == library and _resident_tblite[1] != actual_hash:
            raise RuntimeError('tblite library identity changed while loaded')
        dll = C.CDLL(str(library))
        if stamp is not None:
            with library.open('rb') as current:
                if _library_stamp(current) != stamp:
                    raise RuntimeError('tblite library identity changed during load')
            _resident_tblite = library, actual_hash, stamp, dll
        return dll


class TbliteEvaluator:
    """Fixed-cell GFN1/2 through the bundled tblite C API, with one SCC state."""
    def __init__(self, request, descriptor):
        library = Path(descriptor['library'])
        if not library.is_absolute():
            raise RuntimeError('An absolute tblite library path is required')
        self.dll_directory = os.add_dll_directory(str(library.parent)) if os.name == 'nt' else None
        self.handles = {}
        self.node_results = {}
        self.converged_nodes = set()
        self.identity = {'librarySha256': descriptor['sha256']}
        try:
            self.dll = _load_tblite(library, descriptor['sha256'])
            self._bind()
            encoded_version = self.get_version()
            self.version = f'{encoded_version // 10000}.{encoded_version // 100 % 100}.{encoded_version % 100}'
            if self.version != descriptor['version']:
                raise RuntimeError('Loaded tblite library version differs')
            self.identity['version'] = self.version
            self._initialize(request)
            from threadpoolctl import ThreadpoolController
            self.thread_limit = ThreadpoolController().limit(limits=request['threads'])
        except BaseException:
            self.close()
            raise

    def _function(self, name, result, *arguments):
        fn = getattr(self.dll, f'tblite_{name}')
        fn.restype, fn.argtypes = result, arguments
        setattr(self, name, fn)

    def _bind(self):
        p, i, d = C.c_void_p, C.c_int, C.c_double
        self._function('get_version', i)
        for kind in ('error', 'context', 'result'):
            self._function(f'new_{kind}', p)
        for kind in ('error', 'context', 'structure', 'calculator', 'result'):
            self._function(f'delete_{kind}', None, C.POINTER(p))
        for kind, getter in (('error', 'get_error'), ('context', 'get_context_error')):
            self._function(f'check_{kind}', i, p)
            self._function(getter, None, p, C.c_char_p, C.POINTER(i))
        self._function('new_structure', p, p, i, p, p, C.POINTER(d), C.POINTER(i), p, p)
        self._function('update_structure_geometry', None, p, p, p, p)
        for method in ('gfn1', 'gfn2'):
            self._function(f'new_{method}_calculator', p, p, p, p)
        self._function('set_context_verbosity', None, p, i)
        self._function('set_calculator_accuracy', None, p, p, d)
        self._function('set_calculator_temperature', None, p, p, d)
        self._function('set_calculator_max_iter', None, p, p, i)
        self._function('get_singlepoint', None, p, p, p, p)
        self._function('get_result_energy', None, p, p, C.POINTER(d))
        self._function('get_result_gradient', None, p, p, p)
        if self.identity['librarySha256'] in TBLITE_FORK_LIBRARY_SHA256S:
            self._function('copy_result', p, p)

    def _own(self, kind, pointer):
        if not pointer:
            raise RuntimeError(f'tblite returned an empty {kind} handle')
        handle = C.c_void_p(pointer)
        self.handles[kind] = handle
        return handle

    def _check(self, operation, *, context=False):
        if context:
            handle = self.handles['context']
            status, getter = self.check_context(handle), self.get_context_error
        else:
            handle = self.handles['error']
            status, getter = self.check_error(handle), self.get_error
        if status:
            buffer = C.create_string_buffer(4096)
            getter(handle, buffer, C.byref(C.c_int(len(buffer))))
            message = buffer.value.decode('utf-8', errors='replace').strip()
            raise RuntimeError(f'{operation}: {message or f"tblite status {status}"}')

    def _initialize(self, request):
        self.error = self._own('error', self.new_error())
        self.context = self._own('context', self.new_context())
        self.set_context_verbosity(self.context, 0)
        numbers = np.ascontiguousarray(atom_numbers(request), dtype=np.int32)
        from ase import units
        self.bohr_angstrom = units.Bohr
        coordinates = np.ascontiguousarray(initial_positions(request) / self.bohr_angstrom)
        cell = request['structure']['cell']
        lattice = np.ascontiguousarray(np.asarray(cell['vectors']) / self.bohr_angstrom, dtype=np.float64)
        pbc = np.ascontiguousarray(cell['pbc'], dtype=np.bool_)
        pointer = self.new_structure(self.error, len(numbers), numbers.ctypes.data, coordinates.ctypes.data,
            C.byref(C.c_double(request['charge'])), C.byref(C.c_int(request['uhf'])), lattice.ctypes.data, pbc.ctypes.data)
        self._check('tblite structure')
        self.structure = self._own('structure', pointer)
        constructor = getattr(self, f'new_{request["method"]}_calculator')
        pointer = constructor(self.context, self.structure, None)
        self._check('tblite calculator', context=True)
        self.calculator = self._own('calculator', pointer)
        parameters = request['parameters']
        self.set_calculator_accuracy(self.context, self.calculator, parameters['accuracy'])
        self.set_calculator_max_iter(self.context, self.calculator, parameters['maxSccIterations'])
        self.set_calculator_temperature(self.context, self.calculator, parameters['electronicTemperatureK'] * units.kB / units.Hartree)
        self._check('tblite electronic settings', context=True)
        self.result = self._own('result', self.new_result())
        self.gradient = np.empty_like(coordinates)

    def evaluate_node(self, positions, *, node_id=None, on_start=None, cell=None):
        result = self.result
        if node_id is not None:
            self.converged_nodes.discard(node_id)
            result = self.node_results.get(node_id)
            if result is None:
                pointer = self.new_result()
                if not pointer:
                    raise RuntimeError('tblite returned an empty result handle')
                result = self.node_results[node_id] = C.c_void_p(pointer)
        coordinates = np.ascontiguousarray(positions / self.bohr_angstrom, dtype=np.float64)
        lattice = None if cell is None else np.ascontiguousarray(cell / self.bohr_angstrom, dtype=np.float64)
        self.update_structure_geometry(self.error, self.structure, coordinates.ctypes.data,
                                       None if lattice is None else lattice.ctypes.data)
        self._check('tblite updated geometry')
        if on_start is not None:
            on_start()
        self.get_singlepoint(self.context, self.structure, self.calculator, result)
        self._check('tblite energy and gradient', context=True)
        energy = C.c_double(float('nan'))
        self.gradient.fill(np.nan)
        self.get_result_energy(self.error, result, C.byref(energy))
        self._check('tblite energy')
        self.get_result_gradient(self.error, result, self.gradient.ctypes.data)
        self._check('tblite gradient')
        if node_id is not None and math.isfinite(energy.value) and np.isfinite(self.gradient).all():
            self.converged_nodes.add(node_id)
        values = {'energyHartree': energy.value, 'gradientHartreePerBohr': self.gradient}
        if lattice is not None:
            if not hasattr(self, 'get_result_virial'):
                self._function('get_result_virial', None, C.c_void_p, C.c_void_p, C.c_void_p)
            virial = np.full((3, 3), np.nan, dtype=np.float64)
            self.get_result_virial(self.error, result, virial.ctypes.data)
            self._check('tblite virial')
            from ase import units
            values['stressEvAng3'] = virial * units.Hartree / abs(np.linalg.det(cell))
        return values

    def fork_displacement_seed(self, seed_id, plus_id, minus_id):
        copy_result = getattr(self, 'copy_result', None)
        if copy_result is None:
            return False
        seed = self.node_results.get(seed_id)
        require(seed is not None and seed_id in self.converged_nodes and plus_id != minus_id
                and plus_id not in self.node_results and minus_id not in self.node_results,
                'Invalid tblite Hessian seed or displacement node identity', 'PES_XTB_FAILED')
        plus = copy_result(seed)
        require(plus and plus != seed.value, 'tblite did not allocate an independent Hessian result',
                'PES_XTB_FAILED')
        try:
            minus = copy_result(seed)
            require(minus and minus not in (seed.value, plus), 'tblite did not allocate an independent Hessian result',
                    'PES_XTB_FAILED')
        except BaseException:
            self.delete_result(C.byref(P(plus)))
            raise
        self.node_results[plus_id], self.node_results[minus_id] = P(plus), P(minus)
        return True

    def seed_optimization_trial(self, accepted_id, trial_id):
        copy_result = getattr(self, 'copy_result', None)
        self.release_node(trial_id)
        if copy_result is None:
            return False
        require(accepted_id in self.converged_nodes, 'tblite OPT seed did not converge', 'PES_XTB_FAILED')
        accepted = self.node_results[accepted_id]
        pointer = copy_result(accepted)
        require(pointer and pointer != accepted.value,
                'tblite could not copy the accepted OPT electronic state', 'PES_XTB_FAILED')
        self.node_results[trial_id] = P(pointer)
        return True

    def promote_optimization_trial(self, accepted_id, trial_id):
        require(trial_id in self.converged_nodes, 'tblite OPT trial did not converge', 'PES_XTB_FAILED')
        self.node_results[accepted_id], self.node_results[trial_id] = (self.node_results[trial_id],
                                                                       self.node_results[accepted_id])

    def release_node(self, node_id):
        self.converged_nodes.discard(node_id)
        result = self.node_results.pop(node_id, None)
        if result is not None:
            self.delete_result(C.byref(result))

    def evidence(self):
        return self.identity

    def close(self):
        for node_id in list(self.node_results):
            self.release_node(node_id)
        thread_limit = getattr(self, 'thread_limit', None)
        if thread_limit is not None:
            thread_limit.restore_original_limits()
            self.thread_limit = None
        for kind in reversed(tuple(self.handles)):
            handle = self.handles.pop(kind)
            getattr(self, f'delete_{kind}')(C.byref(handle))
        if self.dll_directory is not None:
            self.dll_directory.close()
            self.dll_directory = None
