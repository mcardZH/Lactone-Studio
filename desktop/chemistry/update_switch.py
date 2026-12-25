"""Switch a verified Windows portable installation after its host exits."""

import sys

# CPython 3.12 platform queries can wait indefinitely on Windows WMI.
if sys.platform == 'win32':
    sys.modules.setdefault('_wmi', None)

# Existing signed launchers start recovery without -X utf8.
for stream in (sys.stdin, sys.stdout, sys.stderr):
    if stream is not None and hasattr(stream, 'reconfigure'):
        stream.reconfigure(encoding='utf-8')

import os
from pathlib import Path, PureWindowsPath

# The portable CPython keeps libffi in Library/bin. Locate only its copied DLLs.
_dlls = os.add_dll_directory(str(Path(sys.executable).parent / 'Library' / 'bin'))

import ctypes
from ctypes import wintypes
import hashlib
import json
import re
import shutil
import stat
import subprocess
import time
import uuid
from contextlib import contextmanager


kernel = ctypes.WinDLL('kernel32', use_last_error=True)
kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
                               wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
kernel.CreateFileW.restype = wintypes.HANDLE
kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
kernel.OpenProcess.restype = wintypes.HANDLE
kernel.CloseHandle.argtypes = [wintypes.HANDLE]
kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
kernel.WaitForSingleObject.restype = wintypes.DWORD
kernel.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
kernel.QueryFullProcessImageNameW.argtypes = [
    wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
INVALID_HANDLE = ctypes.c_void_p(-1).value

LAUNCHER = 'Ester-Studio.exe'
MARKER = '.es-update.pending'
GUARD = '.es-update.guard'
RESULT = '.es-update-result.json'
CLEANUP_GUARD = '.es-update-cleanup.guard'
PROGRESS_MODULE = 'runner/update_progress_window.py'


class UpdateProgress:
    def __init__(self):
        self.window = None
        self.last = None
        self.sent_at = 0

    def show(self, txn, plan):
        import importlib.util

        module_path = member(txn, PROGRESS_MODULE)
        existing(module_path)
        spec = importlib.util.spec_from_file_location('update_progress_window', native_file(module_path))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        self.window = module.ProgressWindow(plan['previousVersion'], plan['targetVersion'], plan.get('startedAt'))
        self.window.show()

    def update(self, phase, done=None, total=None):
        if self.window is None:
            return
        state = (phase, done, total)
        now = time.monotonic()
        if state == self.last or (self.last and self.last[0] == phase
                and done not in (0, total) and now - self.sent_at < 0.1):
            return
        try:
            self.window.update(phase, done, total)
            self.last = state
            self.sent_at = now
        except Exception as error:
            print(f'Update progress display failed: {error}', file=sys.stderr)
            self.close()

    def close(self):
        window, self.window = self.window, None
        if window is not None:
            try:
                window.close()
            except Exception as error:
                print(f'Update progress close failed: {error}', file=sys.stderr)


def plain_file(path):
    # This portable switch script is copied to a standalone transaction runner.
    value = str(path).replace('/', '\\')
    if value[:8].lower() == '\\\\?\\unc\\':
        value = '\\\\' + value[8:]
    elif value.startswith('\\\\?\\'):
        value = value[4:]
    plain = Path(value)
    if value.startswith('\\\\.\\') or not plain.is_absolute() or '..' in plain.parts:
        raise ValueError(f'Invalid update path: {path}')
    return Path(os.path.abspath(plain))


def native_file(path):
    plain = str(plain_file(path))
    return Path('\\\\?\\UNC\\' + plain[2:] if plain.startswith('\\\\') else '\\\\?\\' + plain)


def existing(target, directory=False):
    info = native_file(target).lstat()
    absent_type = not (stat.S_ISDIR if directory else stat.S_ISREG)(info.st_mode)
    if absent_type or info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise ValueError(f'Invalid update path: {target}')
    if not directory and info.st_nlink != 1:
        raise ValueError(f'Unexpected hard link: {target}')
    return info


def checked(root):
    existing(root, directory=True)
    ordinary = plain_file(root)
    if plain_file(native_file(root).resolve(strict=True)) != ordinary:
        raise ValueError(f'Update directory moved or traverses a junction: {root}')
    return ordinary


def parts(name, managed=False):
    relative = name.split('/')
    for part in relative:
        if (not part or part in ('.', '..') or PureWindowsPath(part).is_reserved()
                or re.search(r'[\\:*?"<>|\x00-\x1f]|[. ]$', part)):
            raise ValueError('Invalid update manifest path.')
    if managed:
        lower = [part.lower() for part in relative[:3]]
        if lower[:2] in (['runtime', 'state'], ['runtime', 'components']) or lower == ['runtime', 'resources', 'net']:
            raise ValueError('Program manifest includes a protected component or user state.')
    return relative


def member(root, name, create=False):
    relative = parts(name)
    parent = checked(root)
    for component in relative[:-1]:
        parent = parent / component
        if create:
            native_file(parent).mkdir(exist_ok=True)
        existing(parent, directory=True)
    return parent / relative[-1]


def regular_or_missing(target):
    try:
        return existing(target)
    except FileNotFoundError:
        return None


def read(target):
    try:
        existing(target)
        return native_file(target).read_text(encoding='utf-8')
    except FileNotFoundError:
        return None


def publish(target, text):
    checked(target.parent)
    regular_or_missing(target)
    draft = target.with_name(f'{target.name}.{uuid.uuid4().hex}.tmp')
    with native_file(draft).open('x', encoding='utf-8', newline='') as stream:
        stream.write(text)
        stream.flush()
        os.fsync(stream.fileno())
    try:
        os.replace(native_file(draft), native_file(target))
    finally:
        native_file(draft).unlink(missing_ok=True)


def replace_launcher(source, target):
    # The launcher may have just closed the lease while the PE image is still
    # mapped in the final moments of process exit.
    deadline = time.monotonic() + 3
    while True:
        try:
            os.replace(native_file(source), native_file(target))
            return
        except OSError as error:
            if error.winerror not in (5, 32, 33) or time.monotonic() >= deadline:
                raise
            time.sleep(0.05)


def verify(target, row):
    info = existing(target)
    if info.st_size != row['bytes']:
        raise ValueError(f'Unexpected size for {row["path"]}')
    with native_file(target).open('rb') as handle:
        digest = hashlib.file_digest(handle, 'sha256').hexdigest()
    after = existing(target)
    if digest != row['sha256'] or (info.st_ino, info.st_mtime_ns) != (after.st_ino, after.st_mtime_ns):
        raise ValueError(f'Unexpected content for {row["path"]}')


@contextmanager
def exclusive(file, retry=False):
    checked(file.parent)
    # FILE_FLAG_OPEN_REPARSE_POINT. A regular file opened without sharing
    # leases the directory switch against launcher lifetimes.
    while True:
        regular_or_missing(file)
        handle = kernel.CreateFileW(str(native_file(file)), 0x80000000, 0, None, 4, 0x200000, None)
        if handle != INVALID_HANDLE:
            break
        error = ctypes.get_last_error()
        if not retry or error not in (32, 33):
            raise ctypes.WinError(error)
        time.sleep(0.15)
    try:
        existing(file)
        yield
    finally:
        kernel.CloseHandle(handle)


@contextmanager
def process_handle(pid, expected):
    handle = kernel.OpenProcess(0x00101000, False, pid)
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        image = ctypes.create_unicode_buffer(32768)
        size = wintypes.DWORD(len(image))
        if (not kernel.QueryFullProcessImageNameW(handle, 0, image, ctypes.byref(size))
                or plain_file(image.value) != plain_file(expected)):
            raise ValueError('The process waiting for exit is not the recorded executable.')
        yield handle
    finally:
        kernel.CloseHandle(handle)


def process_has_exited(pid, expected, *, wait=False):
    handle = kernel.OpenProcess(0x00101000, False, pid)
    if not handle:
        error = ctypes.get_last_error()
        if error == 87:
            return True
        raise ctypes.WinError(error)
    try:
        if kernel.WaitForSingleObject(handle, 0) == 0:
            return True
        image = ctypes.create_unicode_buffer(32768)
        size = wintypes.DWORD(len(image))
        if not kernel.QueryFullProcessImageNameW(handle, 0, image, ctypes.byref(size)):
            error = ctypes.get_last_error()
            # Windows can retain a terminated process object whose image can
            # no longer be queried. Its handle already proves actual exit.
            if kernel.WaitForSingleObject(handle, 0) == 0:
                return True
            raise ctypes.WinError(error)
        if plain_file(image.value) != plain_file(expected):
            # The PID was reused. The transaction lock still guards cleanup.
            return True
        if not wait:
            return False
        if kernel.WaitForSingleObject(handle, 0xffffffff) != 0:
            raise ctypes.WinError(ctypes.get_last_error())
        return True
    finally:
        kernel.CloseHandle(handle)


def wait_for_commit(txn, plan):
    with process_handle(plan['hostPid'], plan['hostExecutable']) as handle:
        publish(txn / 'ready', plan['id'])
        while read(txn / 'cancel') != plan['id']:
            result = kernel.WaitForSingleObject(handle, 200)
            if result == 258:
                continue
            if result != 0:
                raise ctypes.WinError(ctypes.get_last_error())
            code = wintypes.DWORD()
            if not kernel.GetExitCodeProcess(handle, ctypes.byref(code)):
                raise ctypes.WinError(ctypes.get_last_error())
            return code.value == 0 and read(txn / 'go') == plan['id'] and read(txn / 'cancel') != plan['id']
    return False


def preflight(root, txn, plan, progress):
    old = {row['path'].lower() for row in plan['oldFiles']}
    new = checked(txn / 'new')
    total = len(plan['oldFiles']) + len(plan['newFiles'])
    progress.update('check', 0, total)
    for done, row in enumerate(plan['oldFiles'], 1):
        verify(member(root, row['path']), row)
        progress.update('check', done, total)
    for done, row in enumerate(plan['newFiles'], len(plan['oldFiles']) + 1):
        name = row['path']
        verify(member(new, name), row)
        if name.lower() not in old and probe_member(root, name):
            raise ValueError(f'Customer file conflicts with the new program at {name}.')
        progress.update('check', done, total)


def install(root, txn, plan, progress=None):
    progress = progress or UpdateProgress()
    preflight(root, txn, plan, progress)
    backup = txn / 'old'
    native_file(backup).mkdir()
    publish(txn / 'phase', 'applying')
    total = len(plan['oldFiles']) + len(plan['newFiles'])
    progress.update('replace', 0, total)
    for done, row in enumerate(plan['oldFiles'], 1):
        source = member(root, row['path'])
        verify(source, row)
        destination = member(backup, row['path'], create=True)
        if row['path'].lower() == LAUNCHER.lower():
            with native_file(source).open('rb') as original, native_file(destination).open('xb') as saved:
                shutil.copyfileobj(original, saved)
                saved.flush()
                os.fsync(saved.fileno())
            verify(destination, row)
        else:
            native_file(source).rename(native_file(destination))
        progress.update('replace', done, total)
    ordered = sorted(plan['newFiles'], key=lambda file: file['path'].lower() == LAUNCHER.lower())
    for done, row in enumerate(ordered, len(plan['oldFiles']) + 1):
        source = member(txn / 'new', row['path'])
        target = member(root, row['path'], create=True)
        verify(source, row)
        if row['path'].lower() == LAUNCHER.lower():
            replace_launcher(source, target)
        else:
            native_file(source).rename(native_file(target))
        progress.update('replace', done, total)
    publish(txn / 'phase', 'trial')


def probe_member(root, name):
    try:
        target = member(root, name)
        return target if regular_or_missing(target) else None
    except FileNotFoundError:
        return None


def rollback(root, txn, plan):
    # A moved member is absent from its origin. Renaming back in the reverse
    # direction leaves the same evidence after each operation, including after
    # a second interruption during recovery.
    old_launcher = next(row for row in plan['oldFiles'] if row['path'].lower() == LAUNCHER.lower())
    for row in reversed(plan['newFiles']):
        name = row['path']
        if name.lower() == LAUNCHER.lower():
            if not probe_member(txn / 'new', name):
                # Preserve the original entry throughout recovery. Once the
                # backup was replaced, a repeated recovery sees the old entry.
                saved = probe_member(txn / 'old', old_launcher['path'])
                if saved:
                    verify(saved, old_launcher)
                    verify(member(root, name), row)
                    replace_launcher(saved, member(root, old_launcher['path']))
            continue
        if probe_member(txn / 'new', name):
            continue
        live = member(root, name)
        verify(live, row)
        native_file(live).rename(native_file(member(txn / 'new', name, create=True)))
    for row in reversed(plan['oldFiles']):
        name = row['path']
        saved = probe_member(txn / 'old', name)
        if saved and name.lower() != LAUNCHER.lower():
            verify(saved, row)
            native_file(saved).rename(native_file(member(root, name, create=True)))
        verify(member(root, name), row)


def remove_empty(parents, root):
    checked(root)
    for directory in sorted(parents, key=lambda value: len(value.parts), reverse=True):
        if directory != root:
            try:
                native_file(checked(directory)).rmdir()
            except OSError:
                pass


def remove_members(root, names, expected=None):
    parents = set()
    for name in names:
        target = probe_member(root, name)
        for parent in (root.joinpath(*parts(name))).parents:
            if parent == root:
                break
            parents.add(parent)
        if target:
            if expected and name in expected:
                verify(target, expected[name])
            native_file(target).unlink()
    remove_empty(parents, root)


def remove_retired_directories(root, rows):
    parents = {parent for row in rows for parent in root.joinpath(*parts(row['path'])).parents
               if root in parent.parents and parent != root}
    remove_empty(parents, root)


def quiet_start(executable, arguments, cwd, hidden=False, env=None):
    config = subprocess.STARTUPINFO()
    config.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    config.wShowWindow = 0 if hidden else 4
    return subprocess.Popen([str(executable), *map(str, arguments)], cwd=str(cwd), startupinfo=config,
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            creationflags=subprocess.CREATE_NO_WINDOW, env=env)


def trial(txn, plan, launcher):
    id_ = plan['id']
    child = quiet_start(launcher, ['--es-update=' + id_], launcher.parent)
    while True:
        verdict = read(txn / 'verdict')
        if verdict == 'healthy:' + id_:
            return True
        if verdict == 'failed:' + id_:
            child.wait()
            return False
        if child.poll() is not None:
            return False
        time.sleep(0.1)


def validate_plan(txn, plan):
    if (not re.fullmatch(r'[0-9a-f]{32}', plan['id']) or txn.name != '.es-update-' + plan['id']
            or not re.fullmatch(r'[0-9a-f]{64}', plan['releaseIdentity'])):
        raise ValueError('Update identity is invalid.')
    root = checked(Path(plan['root']))
    if plain_file(txn).parent != root.parent or native_file(txn).stat().st_dev != native_file(root).stat().st_dev:
        raise ValueError('Update transaction is on a different volume or was moved.')
    original_host = str(root / 'runtime' / 'Ester-Studio-host.exe')
    if (type(plan.get('hostPid')) is not int or not 0 < plan['hostPid'] <= 0xffffffff
            or plain_file(plan.get('hostExecutable', '')) != plain_file(original_host)):
        raise ValueError('Invalid original update process identity.')
    for members in (plan['oldFiles'], plan['newFiles']):
        names = set()
        for row in members:
            parts(row['path'], managed=True)
            name = row['path'].lower()
            if (name in names or not re.fullmatch(r'[0-9a-f]{64}', row['sha256'])
                    or type(row['bytes']) is not int or row['bytes'] < 0):
                raise ValueError('Invalid update manifest identity.')
            names.add(name)
        if LAUNCHER.lower() not in names:
            raise ValueError('Update manifest is missing the portable launcher.')
    for runner in plan['runnerFiles']:
        if not runner.startswith('runner/'):
            raise ValueError('Invalid copied updater member.')
        parts(runner)
    if (type(plan.get('showProgress', False)) is not bool
            or (plan.get('showProgress') and PROGRESS_MODULE not in plan['runnerFiles'])):
        raise ValueError('Invalid update progress module.')
    started_at = plan.get('startedAt')
    if started_at is not None and (type(started_at) is not int or not 0 <= started_at <= 2 ** 53 - 1):
        raise ValueError('Invalid update progress start time.')
    parts(plan['pythonRelative'], managed=True)
    parts(plan['helperRelative'], managed=True)
    return root


def finish(root, txn, plan, status, error=None):
    state = checked(root / 'runtime' / 'state')
    record = {key: plan[key] for key in ('id', 'previousVersion', 'previousRevision', 'targetVersion',
                                       'targetRevision', 'releaseIdentity')}
    record.update(status=status, cleanupPending=True)
    if error:
        record['error'] = str(error)
    publish(txn / 'terminal.json', json.dumps(record, ensure_ascii=False))
    publish(state / RESULT, json.dumps(record, ensure_ascii=False))
    marker = state / MARKER
    if read(marker) == plan['id']:
        native_file(marker).unlink()


def perform(txn, plan, root, recovery, progress):
    state = checked(root / 'runtime' / 'state')
    guard = state / GUARD
    if read(state / MARKER) != plan['id']:
        return
    phase = read(txn / 'phase')
    if recovery and phase is None and not process_has_exited(plan['hostPid'], plan['hostExecutable']):
        # A second launcher can encounter the marker while the first host is
        # still handing the transaction to its helper. Leave that owner intact.
        return
    launcher = root / LAUNCHER
    arguments, cwd = (sys.argv[2:], Path.cwd()) if recovery else (['--es-update-relaunch'], root)
    if not recovery:
        if plan.get('showProgress'):
            try:
                progress.show(txn, plan)
            except Exception as error:
                print(f'Update progress startup failed: {error}', file=sys.stderr)
                progress.close()
                publish(txn / 'ready-error', plan['id'])
                return
        if not wait_for_commit(txn, plan):
            finish(root, txn, plan, 'cancelled')
            return
    # A startup receipt survives a helper failure after the new host took
    # ownership, including while its license page is still pending.
    if phase in ('trial', 'committed') and read(txn / 'verdict') == 'healthy:' + plan['id']:
        finish(root, txn, plan, 'updated')
        if recovery:
            quiet_start(launcher, arguments, cwd)
        return
    try:
        with exclusive(guard, retry=True):
            if read(state / MARKER) != plan['id']:
                return
            if recovery:
                if phase in ('applying', 'trial'):
                    rollback(root, txn, plan)
                    remove_retired_directories(root, plan['newFiles'])
            else:
                install(root, txn, plan, progress)
        if not recovery:
            progress.update('launch')
        if not recovery and trial(txn, plan, launcher):
            progress.update('cleanup')
            publish(txn / 'phase', 'committed')
            remove_retired_directories(root, plan['oldFiles'])
            finish(root, txn, plan, 'updated')
            return
        if not recovery:
            progress.update('rollback')
            with exclusive(guard, retry=True):
                if read(state / MARKER) != plan['id']:
                    return
                rollback(root, txn, plan)
                remove_retired_directories(root, plan['newFiles'])
        finish(root, txn, plan, 'rolled-back', '新版启动未确认。' if not recovery else '已恢复中断的更新。')
        quiet_start(launcher, arguments, cwd)
    except Exception as error:
        if read(state / MARKER) != plan['id']:
            raise
        if read(txn / 'verdict') == 'healthy:' + plan['id']:
            # Leave the journal for startup recovery if the successful
            # acknowledgement could not be finalized just now.
            raise
        moved = read(txn / 'phase') in ('applying', 'trial')
        if moved:
            progress.update('rollback')
            with exclusive(guard, retry=True):
                if read(state / MARKER) != plan['id']:
                    raise
                rollback(root, txn, plan)
                remove_retired_directories(root, plan['newFiles'])
        finish(root, txn, plan, 'rolled-back' if moved else 'failed', error)
        quiet_start(launcher, arguments, cwd)


def cleanup(txn, plan, root):
    state = checked(root / 'runtime' / 'state')
    record = json.loads(read(txn / 'terminal.json'))
    if read(state / MARKER) == plan['id'] or record['id'] != plan['id']:
        raise ValueError('Update cleanup requires a terminal receipt.')
    expected = {'new/' + row['path']: row for row in plan['newFiles']}
    expected.update({'old/' + row['path']: row for row in plan['oldFiles']})
    for name in ('new', 'old'):
        all_members = [name + '/' + row['path'] for row in plan['newFiles' if name == 'new' else 'oldFiles']]
        remove_members(txn, all_members, expected)
        try:
            native_file(checked(txn / name)).rmdir()
        except OSError:
            pass
    remove_members(txn, plan['runnerFiles'] + [
        'phase', 'go', 'cancel', 'verdict', 'ready', 'ready-error', 'cleanup-started', 'worker.lock', 'worker.log'])
    records = ('plan.json', 'terminal.json')
    if any(entry.name not in records for entry in native_file(txn).iterdir()):
        raise ValueError('更新暂存目录含有无法归属的文件，已保留原文件。')
    try:
        remove_members(txn, records)
        native_file(txn).rmdir()
    except OSError:
        if not read(txn / 'plan.json'):
            publish(txn / 'plan.json', json.dumps(plan, ensure_ascii=False))
        if not read(txn / 'terminal.json'):
            publish(txn / 'terminal.json', json.dumps(record, ensure_ascii=False))
        raise
    receipt = state / RESULT
    if json.loads(read(receipt) or '{}').get('id') == plan['id']:
        record['cleanupPending'] = False
        record.pop('cleanupError', None)
        publish(receipt, json.dumps(record, ensure_ascii=False))


def record_cleanup_failure(txn, plan, root, message):
    terminal = txn / 'terminal.json'
    record = json.loads(read(terminal))
    if record['id'] != plan['id']:
        raise ValueError('Wrong update receipt during cleanup.')
    record['cleanupPending'] = True
    record['cleanupError'] = str(message)
    text = json.dumps(record, ensure_ascii=False)
    publish(terminal, text)
    receipt = checked(root / 'runtime' / 'state') / RESULT
    if json.loads(read(receipt) or '{}').get('id') == plan['id']:
        publish(receipt, text)


def start_cleanup(txn, plan, root):
    try:
        runtime = member(root, plan['pythonRelative'])
        helper = member(root, plan['helperRelative'])
        env = dict(os.environ)
        env['PATH'] = os.pathsep.join((str(runtime.parent / 'Library' / 'bin'), os.environ['PATH']))
        child = quiet_start(runtime, ['-B', helper, 'cleanup', txn, os.getpid()], runtime.parent, hidden=True, env=env)
        deadline = time.monotonic() + 10
        while read(txn / 'cleanup-started') != plan['id']:
            code = child.poll()
            if code is not None:
                raise ValueError(f'更新清理助手未能启动，退出码 0x{code:08x}。')
            if time.monotonic() >= deadline:
                raise ValueError('更新清理助手尚未确认启动，可在下一次打开软件时重试。')
            time.sleep(0.05)
    except Exception as error:
        record_cleanup_failure(txn, plan, root, error)


def run_cleanup(txn, plan, root, parent_pid=None):
    state = checked(root / 'runtime' / 'state')
    if parent_pid is not None:
        publish(txn / 'cleanup-started', plan['id'])
        try:
            process_has_exited(parent_pid, txn / 'runner' / 'python.exe', wait=True)
        except Exception as error:
            record_cleanup_failure(txn, plan, root, error)
            return
    try:
        with exclusive(state / CLEANUP_GUARD):
            if read(state / MARKER):
                return
            with exclusive(txn / 'worker.lock'):
                pass
            try:
                cleanup(txn, plan, root)
            except Exception as error:
                record_cleanup_failure(txn, plan, root, error)
    except OSError as error:
        # The live updater or another cleanup invocation owns the files.
        if error.winerror not in (32, 33):
            record_cleanup_failure(txn, plan, root, error)


def main():
    action = sys.argv[1]
    if action in ('cleanup', 'cleanup-retry'):
        txn = checked(Path(sys.argv[2]))
    else:
        txn = checked(native_file(Path(__file__)).resolve(strict=True).parent.parent)
    plan = json.loads(read(txn / 'plan.json'))
    root = validate_plan(txn, plan)
    if action in ('cleanup', 'cleanup-retry'):
        run_cleanup(txn, plan, root, int(sys.argv[3]) if action == 'cleanup' else None)
        return
    progress = UpdateProgress()
    try:
        with exclusive(txn / 'worker.lock', retry=action == 'install'):
            if action == 'recover' and read(root / 'runtime' / 'state' / MARKER) != plan['id']:
                return
            perform(txn, plan, root, action == 'recover', progress)
            if read(txn / 'terminal.json'):
                progress.update('cleanup')
                start_cleanup(txn, plan, root)
    except OSError as error:
        if action != 'recover' or error.winerror not in (32, 33):
            raise
    finally:
        progress.close()


if __name__ == '__main__':
    main()
