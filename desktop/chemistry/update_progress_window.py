"""Non-activating Win32 view of a Windows portable update transaction."""

import sys

# CPython 3.12 platform queries can wait indefinitely on Windows WMI.
if sys.platform == 'win32':
    sys.modules.setdefault('_wmi', None)

from threading import Event, Thread
import time


WINDOW_CLASS = 'EsterStudioUpdateProgressWindow'
WINDOW_NAME = 'Ester Studio 更新'
PHASES = {
    'prepare': ('正在准备更新', '正在等待当前 ES 退出。', 0),
    'check': ('正在校验当前安装', '正在核对当前安装和更新包。', 1),
    'replace': ('正在替换程序文件', '正在替换程序文件。', 1),
    'launch': ('正在启动新版', '新版就绪后会打开许可页。', 2),
    'rollback': ('正在恢复原版本', '正在还原原目录中的程序文件。', 2),
    'cleanup': ('正在清理更新文件', '正在释放本次更新所用的临时文件。', 2),
}


class ProgressWindow:
    """Publish the latest observation to the window's own message-loop thread."""

    def __init__(self, previous_version, target_version, started_at=None):
        self.version = f'版本 {previous_version} → {target_version}'
        self.started = time.monotonic()
        if started_at is not None:
            self.started -= max(0, time.time() - started_at / 1000)
        self.observation = ('prepare', None, None, False)
        self.ready = Event()
        self.stopped = Event()
        self.thread = None
        self.window = None
        self.error = None

    def show(self):
        if self.thread is None:
            self.thread = Thread(target=self._run, name='ES Update Window', daemon=True)
            self.thread.start()
        if not self.ready.wait(4):
            self.close()
            raise RuntimeError('ES 更新进度窗口未能及时显示。')
        if self.error is not None:
            raise RuntimeError('无法显示 ES 更新进度窗口。') from self.error
        if self.window is None:
            raise RuntimeError('ES 更新进度窗口已关闭。')
        return self.window.hwnd

    def update(self, phase, done=None, total=None):
        if phase not in PHASES:
            raise ValueError(f'Unknown update phase: {phase}')
        if type(done) is not int or type(total) is not int or not 0 <= done <= total or total == 0:
            done, total = None, None
        # Keep the recovery path even if cleanup arrives before the next paint.
        restoring = self.observation[3] or phase == 'rollback'
        self.observation = (phase, done, total, restoring)

    def close(self):
        self.stopped.set()
        if self.window is not None:
            self.window.stop()
        if self.thread is not None:
            self.thread.join(2)

    def _run(self):
        try:
            self.window = _NativeWindow(self)
            self.window.run()
        except Exception as error:
            self.error = error
        finally:
            self.window = None
            self.ready.set()


class _NativeWindow:
    STOP_MESSAGE = 0x8001
    WM_PAINT = 0x000F
    WM_CLOSE = 0x0010
    WM_DESTROY = 0x0002
    WM_ERASEBKGND = 0x0014
    WM_TIMER = 0x0113
    WM_CTLCOLORSTATIC = 0x0138
    WM_DPICHANGED = 0x02E0
    NO_ACTIVATE = 0x0010
    STYLE = 0x00C00000 | 0x02000000  # Caption and clipped children.
    EXTENDED_STYLE = 0x08000000 | 0x00040000  # No activation, visible on the taskbar.

    def __init__(self, owner):
        self.owner = owner
        self.hwnd = None
        self.fonts = []
        self.labels = {}
        self.text = {}
        self.foreground = {}
        self.dpi = 96
        self.current_phase = None
        self.phase_started = time.monotonic()
        self.baseline = None
        self.bounds = None
        self.step = 0

    def _load(self):
        import ctypes as c
        from ctypes import wintypes as w

        result = c.c_ssize_t
        procedure = c.WINFUNCTYPE(result, w.HWND, w.UINT, w.WPARAM, w.LPARAM)

        class WindowClass(c.Structure):
            _fields_ = [('style', w.UINT), ('procedure', procedure), ('class_extra', c.c_int),
                        ('window_extra', c.c_int), ('instance', w.HINSTANCE), ('icon', w.HANDLE),
                        ('cursor', w.HANDLE), ('background', w.HANDLE), ('menu', w.LPCWSTR),
                        ('name', w.LPCWSTR)]

        class MonitorInfo(c.Structure):
            _fields_ = [('size', w.DWORD), ('monitor', w.RECT), ('work', w.RECT), ('flags', w.DWORD)]

        class Paint(c.Structure):
            _fields_ = [('dc', w.HDC), ('erase', w.BOOL), ('area', w.RECT), ('restore', w.BOOL),
                        ('update', w.BOOL), ('reserved', c.c_byte * 32)]

        self.c, self.w, self.Paint = c, w, Paint
        self.user = c.WinDLL('user32', use_last_error=True)
        self.gdi = c.WinDLL('gdi32', use_last_error=True)
        self.kernel = c.WinDLL('kernel32', use_last_error=True)
        self.callback = procedure(self._dispatch)

        def bind(dll, name, restype, *params):
            call = getattr(dll, name)
            call.argtypes, call.restype = params, restype
            return call

        integer, handle, rect = c.c_int, w.HANDLE, c.POINTER(w.RECT)
        unsigned = w.UINT
        msg = c.POINTER(w.MSG)
        bind(self.kernel, 'GetModuleHandleW', handle, w.LPCWSTR)
        bind(self.user, 'RegisterClassW', w.ATOM, c.POINTER(WindowClass))
        bind(self.user, 'UnregisterClassW', w.BOOL, w.LPCWSTR, handle)
        bind(self.user, 'DefWindowProcW', result, handle, unsigned, w.WPARAM, w.LPARAM)
        bind(self.user, 'CreateWindowExW', handle, w.DWORD, w.LPCWSTR, w.LPCWSTR, w.DWORD,
             integer, integer, integer, integer, handle, handle, handle, w.LPVOID)
        bind(self.user, 'LoadCursorW', handle, handle, handle)
        bind(self.user, 'SetThreadDpiAwarenessContext', handle, handle)
        bind(self.user, 'GetDpiForWindow', unsigned, handle)
        bind(self.user, 'GetForegroundWindow', handle)
        bind(self.user, 'MonitorFromWindow', handle, handle, w.DWORD)
        bind(self.user, 'GetMonitorInfoW', w.BOOL, handle, c.POINTER(MonitorInfo))
        bind(self.user, 'AdjustWindowRectExForDpi', w.BOOL, rect, w.DWORD, w.BOOL, w.DWORD, unsigned)
        bind(self.user, 'SetWindowPos', w.BOOL, handle, handle, integer, integer, integer, integer, unsigned)
        bind(self.user, 'MoveWindow', w.BOOL, handle, integer, integer, integer, integer, w.BOOL)
        bind(self.user, 'IsWindowVisible', w.BOOL, handle)
        bind(self.user, 'UpdateWindow', w.BOOL, handle)
        bind(self.user, 'SetWindowTextW', w.BOOL, handle, w.LPCWSTR)
        bind(self.user, 'SendMessageW', result, handle, unsigned, w.WPARAM, w.LPARAM)
        bind(self.user, 'PostMessageW', w.BOOL, handle, unsigned, w.WPARAM, w.LPARAM)
        bind(self.user, 'DestroyWindow', w.BOOL, handle)
        bind(self.user, 'IsWindow', w.BOOL, handle)
        bind(self.user, 'GetMessageW', w.BOOL, msg, handle, unsigned, unsigned)
        bind(self.user, 'TranslateMessage', w.BOOL, msg)
        bind(self.user, 'DispatchMessageW', result, msg)
        bind(self.user, 'PostQuitMessage', None, integer)
        bind(self.user, 'SetTimer', c.c_size_t, handle, c.c_size_t, unsigned, handle)
        bind(self.user, 'InvalidateRect', w.BOOL, handle, rect, w.BOOL)
        bind(self.user, 'BeginPaint', w.HDC, handle, c.POINTER(Paint))
        bind(self.user, 'EndPaint', w.BOOL, handle, c.POINTER(Paint))
        bind(self.user, 'FillRect', integer, w.HDC, rect, handle)
        bind(self.gdi, 'CreateSolidBrush', handle, w.COLORREF)
        bind(self.gdi, 'DeleteObject', w.BOOL, handle)
        bind(self.gdi, 'CreateFontW', handle, *([integer] * 5), *([w.DWORD] * 8), w.LPCWSTR)
        bind(self.gdi, 'SetTextColor', w.COLORREF, w.HDC, w.COLORREF)
        bind(self.gdi, 'SetBkMode', integer, w.HDC, integer)

        self.instance = self.kernel.GetModuleHandleW(None)
        self.window_class = WindowClass(procedure=self.callback, instance=self.instance,
                                        cursor=self.user.LoadCursorW(None, 32512), name=WINDOW_CLASS)
        self.monitor_type = MonitorInfo

    def _checked(self, status):
        if not status:
            raise self.c.WinError(self.c.get_last_error())
        return status

    @staticmethod
    def _rgb(red, green, blue):
        return red | (green << 8) | (blue << 16)

    def _px(self, logical):
        return round(logical * self.dpi / 96)

    def run(self):
        self._load()
        self.user.SetThreadDpiAwarenessContext(-4)  # Per-monitor DPI aware v2, this thread only.
        monitor = self.user.MonitorFromWindow(self.user.GetForegroundWindow(), 1)
        info = self.monitor_type(size=self.c.sizeof(self.monitor_type))
        self._checked(self.user.GetMonitorInfoW(monitor, self.c.byref(info)))
        work = info.work
        self._checked(self.user.RegisterClassW(self.c.byref(self.window_class)))
        brushes = []
        try:
            self.background = self._checked(self.gdi.CreateSolidBrush(self._rgb(245, 250, 248)))
            brushes.append(self.background)
            self.track = self._checked(self.gdi.CreateSolidBrush(self._rgb(218, 234, 229)))
            brushes.append(self.track)
            self.accent = self._checked(self.gdi.CreateSolidBrush(self._rgb(20, 102, 81)))
            brushes.append(self.accent)
            self.mint = self._checked(self.gdi.CreateSolidBrush(self._rgb(228, 244, 235)))
            brushes.append(self.mint)
            left = (work.left + work.right - 540) // 2
            top = (work.top + work.bottom - 255) // 2
            self.hwnd = self._checked(self.user.CreateWindowExW(
                self.EXTENDED_STYLE, WINDOW_CLASS, WINDOW_NAME, self.STYLE,
                left, top, 540, 255, None, None, self.instance, None))
            self.dpi = self.user.GetDpiForWindow(self.hwnd) or 96
            self._layout(work=work)
            if self.owner.stopped.is_set():
                return
            self._redraw()
            # The verified runner starts hidden. SetWindowPos shows this window
            # independently of the process startup ShowWindow flag.
            self._checked(self.user.SetWindowPos(self.hwnd, None, 0, 0, 0, 0,
                                                 self.NO_ACTIVATE | 0x0040 | 0x0003))
            self.user.UpdateWindow(self.hwnd)
            for label in self.labels.values():
                self.user.UpdateWindow(label)
            self._checked(self.user.IsWindowVisible(self.hwnd))
            self._checked(self.user.SetTimer(self.hwnd, 1, 45, None))
            self.owner.ready.set()
            msg = self.w.MSG()
            while not self.owner.stopped.is_set():
                result = self.user.GetMessageW(self.c.byref(msg), None, 0, 0)
                if result <= 0:
                    if result < 0:
                        self._checked(False)
                    break
                self.user.TranslateMessage(self.c.byref(msg))
                self.user.DispatchMessageW(self.c.byref(msg))
        finally:
            if self.hwnd and self.user.IsWindow(self.hwnd):
                self.user.DestroyWindow(self.hwnd)
            self.user.UnregisterClassW(WINDOW_CLASS, self.instance)
            for handle in self.fonts + brushes:
                self.gdi.DeleteObject(handle)

    def stop(self):
        if self.hwnd:
            self.user.PostMessageW(self.hwnd, self.STOP_MESSAGE, 0, 0)

    def _layout(self, work=None, suggested=None):
        px = self._px
        frame = self.w.RECT(0, 0, px(540), px(240))
        self._checked(self.user.AdjustWindowRectExForDpi(
            self.c.byref(frame), self.STYLE, False, self.EXTENDED_STYLE, self.dpi))
        width, height = frame.right - frame.left, frame.bottom - frame.top
        if work is not None:
            left = max(work.left, (work.left + work.right - width) // 2)
            top = max(work.top, (work.top + work.bottom - height) // 2)
        else:
            left, top = suggested.left, suggested.top
        flags = self.NO_ACTIVATE if suggested is None else self.NO_ACTIVATE | 0x0004  # SWP_NOZORDER
        self._checked(self.user.SetWindowPos(self.hwnd, None, left, top, width, height, flags))
        old_fonts, self.fonts = self.fonts, []
        for size, weight in [(14, 400), (21, 600), (19, 600), (14, 600)]:
            font = self._checked(self.gdi.CreateFontW(
                -px(size), 0, 0, 0, weight, 0, 0, 0, 1, 0, 0, 5, 0, 'Microsoft YaHei UI'))
            self.fonts.append(font)
        specs = [
            ('version', 24, 25, 492, 23, 0), ('phase', 24, 54, 408, 35, 1),
            ('percent', 442, 58, 74, 30, 2), ('detail', 24, 119, 365, 46, 0),
            ('elapsed', 393, 119, 123, 23, 0), ('estimate', 24, 163, 492, 24, 0),
            ('step0', 30, 199, 135, 27, 3), ('step1', 194, 199, 135, 27, 3),
            ('step2', 358, 199, 135, 27, 3),
        ]
        for name, x, y, w, h, font_index in specs:
            if name not in self.labels:
                alignment = 2 if name in ('percent', 'elapsed') else 0x201 if name.startswith('step') else 0
                self.labels[name] = self._checked(self.user.CreateWindowExW(
                    0, 'Static', '', 0x50000000 | 0x80 | alignment,
                    px(x), px(y), px(w), px(h), self.hwnd, None, self.instance, None))
            else:
                self.user.MoveWindow(self.labels[name], px(x), px(y), px(w), px(h), True)
            self.user.SendMessageW(self.labels[name], 0x0030, self.fonts[font_index], 0)  # WM_SETFONT
        for font in old_fonts:
            self.gdi.DeleteObject(font)

    def _label(self, name, value, color):
        hwnd = self.labels[name]
        if self.foreground.get(hwnd) != color:
            self.foreground[hwnd] = color
            self.user.InvalidateRect(hwnd, None, False)
        if self.text.get(name) != value:
            self.text[name] = value
            self.user.SetWindowTextW(hwnd, value)

    def _redraw(self):
        if not self.labels:
            return
        phase, done, total, restoring = self.owner.observation
        now = time.monotonic()
        title, detail, step = PHASES[phase]
        if phase != self.current_phase:
            self.current_phase = phase
            self.phase_started = now
            self.baseline = None
        previous_bounds = self.bounds
        percent, estimate = '', ''
        if total is not None:
            self.bounds = (0, done / total)
            percent = f'{100 * done // total}%'
            detail = f'{done:,} / {total:,} 个文件'
            if self.baseline is None:
                self.baseline = (now, done, total)
            base_time, base_done, base_total = self.baseline
            if base_total != total or done < base_done:
                self.baseline = (now, done, total)
            elif done < total:
                estimate = '本阶段剩余时间估算中'
                if done > base_done and now - base_time >= 2:
                    seconds = max(1, round((total - done) * (now - base_time) / (done - base_done)))
                    if seconds < 3600:
                        minutes, remainder = divmod(seconds, 60)
                        estimate = f'本阶段预计还需 {minutes} 分 {remainder} 秒' if minutes else f'本阶段预计还需 {seconds} 秒'
        else:
            position = (now - self.phase_started) % 1.5 / 1.5
            head = position * 1.3
            self.bounds = (max(0, head - .3), min(1, head))
        elapsed = int(now - self.owner.started)
        minutes, seconds = divmod(elapsed, 60)
        dim = self._rgb(83, 105, 102)
        strong = self._rgb(16, 93, 75)
        self._label('version', self.owner.version, dim)
        self._label('phase', title, strong)
        self._label('percent', percent, strong)
        self._label('detail', detail, dim)
        self._label('elapsed', f'已用时 {minutes:02d}:{seconds:02d}', dim)
        self._label('estimate', estimate, dim)
        steps = ('准备更新', '安装更新', '恢复原版' if restoring else '启动新版')
        if self.step != step:
            for index in (self.step, step):
                self.user.InvalidateRect(self.labels['step' + str(index)], None, True)
        self.step = step
        for index, text in enumerate(steps):
            self._label('step' + str(index), ('✓ ' if index < step else '') + text, strong if index <= step else dim)
        px = self._px
        region = self.w.RECT(px(24), px(96), px(517), px(107))
        if self.bounds != previous_bounds:
            self.user.InvalidateRect(self.hwnd, self.c.byref(region), False)
        if getattr(self, 'painted_step', None) != step:
            self.painted_step = step
            self.user.InvalidateRect(self.hwnd, None, False)

    def _paint(self, hwnd):
        paint = self.Paint()
        dc = self.user.BeginPaint(hwnd, self.c.byref(paint))
        try:
            self.user.FillRect(dc, self.c.byref(paint.area), self.background)
            if self.bounds is None:
                return
            px = self._px
            left, right = self.bounds
            left, right = px(24 + 492 * left), px(24 + 492 * right)
            bar = self.w.RECT(px(24), px(96), px(516), px(107))
            self.user.FillRect(dc, self.c.byref(bar), self.track)
            if left < right:
                filled = self.w.RECT(left, px(96), right, px(107))
                self.user.FillRect(dc, self.c.byref(filled), self.accent)
            # The label itself supplies the accessible stage state.
            div = self.w.RECT(px(24), px(191), px(516), px(192))
            self.user.FillRect(dc, self.c.byref(div), self.track)
        finally:
            self.user.EndPaint(hwnd, self.c.byref(paint))

    def _dispatch(self, hwnd, message, wparam, lparam):
        try:
            if message == self.WM_CLOSE:
                return 0
            if message == self.STOP_MESSAGE:
                self.user.DestroyWindow(hwnd)
                return 0
            if message == self.WM_DESTROY:
                self.user.PostQuitMessage(0)
                return 0
            if message == self.WM_ERASEBKGND:
                return 1
            if message == self.WM_PAINT:
                self._paint(hwnd)
                return 0
            if message == self.WM_TIMER:
                self._redraw()
                return 0
            if message == self.WM_CTLCOLORSTATIC:
                self.gdi.SetTextColor(wparam, self.foreground.get(lparam, self._rgb(16, 93, 75)))
                self.gdi.SetBkMode(wparam, 1)
                return self.mint if lparam == self.labels.get('step' + str(self.step)) else self.background
            if message == self.WM_DPICHANGED and self.labels:
                self.dpi = wparam & 0xFFFF
                suggested = self.c.cast(lparam, self.c.POINTER(self.w.RECT)).contents
                self._layout(suggested=suggested)
                return 0
        except Exception as error:
            self.owner.error = error
            self.user.PostQuitMessage(1)
        return self.user.DefWindowProcW(hwnd, message, wparam, lparam)
