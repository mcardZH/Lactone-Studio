"""Owned binary E/G lane for one task-local GFN2 electronic state pool."""
from concurrent.futures import Future, TimeoutError
import json
import os
from pathlib import Path
from queue import Queue
import struct
import subprocess
import sys
import threading

import numpy as np

from pes_core import PesError, require


_HEADER = struct.Struct('<II')


def _read_exact(stream, count):
    data = bytearray(count)
    view = memoryview(data)
    while view:
        size = stream.readinto(view)
        if not size:
            raise EOFError('Δ-ALPB lane closed its protocol stream')
        view = view[size:]
    return data


def read_packet(stream, coordinate_bytes):
    metadata_bytes, data_bytes = _HEADER.unpack(_read_exact(stream, _HEADER.size))
    if data_bytes not in (0, coordinate_bytes, coordinate_bytes + 8):
        raise ValueError('Invalid Δ-ALPB binary payload size')
    metadata = json.loads(_read_exact(stream, metadata_bytes))
    if not isinstance(metadata, dict):
        raise ValueError('Invalid Δ-ALPB packet metadata')
    return metadata, _read_exact(stream, data_bytes)


def write_packet(stream, metadata, data=b''):
    encoded = json.dumps(metadata, allow_nan=False, separators=(',', ':')).encode('utf-8')
    stream.write(_HEADER.pack(len(encoded), len(data)))
    stream.write(encoded)
    stream.write(data)
    stream.flush()


def _command(descriptor):
    require(isinstance(descriptor, dict) and set(descriptor) == {'executable', 'bootstrap'},
            'Missing host-owned Δ-ALPB worker', 'PES_SHARED_RUNTIME')
    executable = Path(descriptor['executable'])
    bootstrap = Path(descriptor['bootstrap'])
    require(executable.is_absolute() and bootstrap.is_absolute() and executable.is_file() and bootstrap.is_file()
            and bootstrap.parent in (executable.parent.parent, executable.parent.parent.parent),
            'Invalid host-owned Δ-ALPB worker entry', 'PES_SHARED_RUNTIME')
    return [str(executable), '-I', '-B', '-X', 'utf8', '-u', str(bootstrap), '--pes-delta-alpb-lane']


def _wait(future, check_cancelled):
    while True:
        check_cancelled()
        try:
            result = future.result(timeout=.05)
        except TimeoutError:
            continue
        check_cancelled()
        return result


class DeltaAlpbLane:
    def __init__(self, name, request, runtime, workspace):
        from orbitals import _windows_owned_job

        command = _command(runtime.get('deltaAlpbWorker'))
        self.name = name
        self.threads = request['threads']
        self.shape = (len(request['structure']['atoms']), 3)
        self.coordinate_bytes = self.shape[0] * 24
        self.closed = False
        self.current = self.reader = self.job = None
        self.serial = 0
        self.observed = {}
        self.queue = Queue()
        self.process_lock = threading.Lock()
        env = dict(os.environ)
        if os.name == 'nt':
            python = Path(command[0]).parent
            windows = Path(os.environ.get('SystemRoot', r'C:\Windows'))
            env = {key: value for key, value in env.items() if key.upper() != 'PATH'}
            env['PATH'] = os.pathsep.join(map(str, (python / 'Library/bin', python, windows / 'System32', windows)))
        else:
            python = Path(command[0]).parent
            lib_dirs = [str(python.parent / 'lib'), str(python)]
            if sys.platform == 'darwin':
                existing = env.get('DYLD_FALLBACK_LIBRARY_PATH')
                if existing:
                    lib_dirs.append(existing)
                lib_dirs.append('/usr/lib')
                env['DYLD_FALLBACK_LIBRARY_PATH'] = os.pathsep.join(lib_dirs)
            else:
                existing = env.get('LD_LIBRARY_PATH')
                if existing:
                    lib_dirs.append(existing)
                env['LD_LIBRARY_PATH'] = os.pathsep.join(lib_dirs)
        env.update(OMP_NUM_THREADS=str(self.threads), OPENBLAS_NUM_THREADS=str(self.threads),
                   MKL_NUM_THREADS=str(self.threads), BLIS_NUM_THREADS=str(self.threads), OMP_DYNAMIC='FALSE',
                   OMP_MAX_ACTIVE_LEVELS='1', PYTHONUTF8='1', PYTHONDONTWRITEBYTECODE='1')
        self.child = subprocess.Popen(command, cwd=workspace, env=env, stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
        try:
            # Bind before the child reads its init request and invokes libxtb.
            self.job = _windows_owned_job(self.child)
            reader = threading.Thread(target=self._io, name=f'delta-alpb-{name}-{self.child.pid}', daemon=True)
            reader.start()
            self.reader = reader
            library = {key: runtime[key] for key in ('libxtbRoot', 'libxtbManifestSha256')}
            self.submit('init', request=request, runtime=library, parentPid=os.getpid())
        except BaseException:
            self.close(graceful=False)
            raise

    def _io(self):
        while (entry := self.queue.get()) is not None:
            future, metadata, data = entry
            try:
                write_packet(self.child.stdin, metadata, data)
                reply, payload = read_packet(self.child.stdout, self.coordinate_bytes)
                if reply.get('serial') != metadata['serial'] or reply.get('action') != metadata['action']:
                    raise ValueError('Δ-ALPB lane reply identity changed')
                future.set_result((reply, payload))
            except (OSError, EOFError, ValueError) as error:
                future.set_exception(PesError(f'Δ-ALPB {self.name} worker: {error}', 'PES_SHARED_RUNTIME'))
                return

    def submit(self, action, positions=None, **fields):
        require(not self.closed and self.current is None and self.child.poll() is None,
                f'Δ-ALPB {self.name} lane is busy or closed', 'PES_SHARED_RUNTIME')
        data = b''
        if positions is not None:
            xyz = np.asarray(positions, dtype='<f8', order='C')
            require(xyz.shape == self.shape and np.isfinite(xyz).all(), 'Invalid Δ-ALPB geometry', 'PES_XTB_GEOMETRY')
            data = xyz.tobytes()
        self.serial += 1
        self.current = Future()
        self.queue.put((self.current, dict(action=action, serial=self.serial, **fields), data))

    def receive(self, check_cancelled):
        require(self.current is not None, 'Missing Δ-ALPB lane request', 'PES_SHARED_RUNTIME')
        reply, data = _wait(self.current, check_cancelled)
        self.current = None
        if 'evidence' in reply:
            self.observed.update(reply['evidence'])
        if reply.get('error'):
            message = reply['error']
            raise PesError(message['message'], message['code'], message.get('diagnostics'))
        return reply, data

    def evaluate_result(self, check_cancelled):
        reply, data = self.receive(check_cancelled)
        require(len(data) == self.coordinate_bytes + 8, 'Missing Δ-ALPB energy/gradient', 'PES_SHARED_RUNTIME')
        array = np.frombuffer(data, dtype='<f8')
        require(np.isfinite(array).all(), 'Nonfinite Δ-ALPB lane energy/gradient', 'PES_XTB_EVALUATION')
        return (float(array[0]), array[1:].reshape(self.shape), reply['seconds'])

    def interrupt(self):
        with self.process_lock:
            if self.child.poll() is None:
                self.child.kill()
                return True
        return False

    def close(self, graceful=True):
        if self.closed:
            return
        error = None
        try:
            if graceful and self.current is None and self.reader is not None and self.reader.is_alive() and self.child.poll() is None:
                try:
                    self.submit('close')
                    reply, _ = self.current.result(timeout=1)
                    if 'evidence' in reply:
                        self.observed.update(reply['evidence'])
                    if reply.get('error'):
                        error = reply['error']['message']
                    self.child.wait(timeout=1)
                except (TimeoutError, OSError, subprocess.TimeoutExpired, PesError) as failure:
                    error = str(failure) or 'shutdown acknowledgement timed out'
        finally:
            self.closed = True
            if self.job:
                kernel, job = self.job
                kernel.CloseHandle(job)
                self.job = None
            self.interrupt()
            exit_code = self.child.wait(timeout=5)
            self.observed['nativeWorkerClosed'] = True
            self.observed['nativeWorkerExitCode'] = exit_code
            if self.observed.get('activeElectronicNodes'):
                self.observed['lastObservedActiveElectronicNodes'] = self.observed['activeElectronicNodes']
                self.observed['activeElectronicNodes'] = 0
            self.queue.put(None)
            if self.reader is not None:
                self.reader.join(timeout=2)
            self.child.stdin.close()
            self.child.stdout.close()
        if error:
            raise PesError(f'Δ-ALPB {self.name} worker cleanup: {error}', 'PES_RESOURCE_CLEANUP')

