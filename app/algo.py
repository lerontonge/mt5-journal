"""MetaTrader's "Algo Trading" button, for the kill switch.

MetaTrader's Python package can read the button (terminal_info().trade_allowed) but has no call to change it, so this
sends the terminal's window the command behind Ctrl+E. That command switches the button over, whichever way it was:
it is only sent when the button is known to be the wrong way, and the button is read again afterwards.
"""

from __future__ import annotations

import os
import time

WM_COMMAND = 0x0111
ALGO_TRADING = 32851  # MetaTrader 5's own command number for Ctrl+E
WINDOW_CLASS = "MetaQuotes::MetaTrader"
SETTLE = 4.0  # seconds for the button to change
LATE = 60.0  # a press that seemed lost may still be waiting in a frozen terminal for this long


class AlgoButton:
    def __init__(self, mt5, terminal_path: str, press=None, settle: float = SETTLE):
        self.mt5 = mt5
        self.path = terminal_path
        self.press = press or press_button
        self.settle = settle
        self._late = None  # (when, what the button showed) for a press that has had no effect yet

    def on(self) -> bool | None:
        info = self.mt5.terminal_info()
        return None if info is None else bool(info.trade_allowed)

    def set(self, wanted: bool) -> str | None:
        """Switch it on or off. None when it is how you want it, otherwise what went wrong."""
        if self._late and time.monotonic() - self._late[0] < LATE:
            # Pressing again could undo the first press once the terminal wakes up, so wait for that one instead.
            before = self._late[1]
            if not self._wait(lambda: self.on() == (not before)):
                return "MetaTrader isn't responding: check its Algo Trading button yourself"
        self._late = None
        current = self.on()
        if current is None:
            return "Couldn't read the Algo Trading button"
        if current == wanted:
            return None
        try:
            self.press(self.path)
        except Exception as error:  # noqa: BLE001 - reported to you, per account
            return f"Couldn't press Algo Trading: {error}"
        if self._wait(lambda: self.on() == wanted):
            return None
        self._late = (time.monotonic(), current)
        return f"Algo Trading didn't switch {'on' if wanted else 'off'}"

    def _wait(self, reached) -> bool:
        deadline = time.monotonic() + self.settle
        while not reached():
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.1)
        return True


def press_button(terminal_path: str) -> None:
    import ctypes
    from ctypes import wintypes

    user32 = ctypes.WinDLL("user32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    user32.EnumWindows.argtypes = [callback_type, wintypes.LPARAM]
    user32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    user32.PostMessageW.restype = wintypes.BOOL
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    wanted = os.path.normcase(os.path.normpath(terminal_path))
    found = []

    def exe_of(window) -> str:
        pid = wintypes.DWORD()
        user32.GetWindowThreadProcessId(window, ctypes.byref(pid))
        handle = kernel32.OpenProcess(0x1000, False, pid.value)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return ""
        try:
            buffer = ctypes.create_unicode_buffer(1024)
            size = wintypes.DWORD(len(buffer))
            return buffer.value if kernel32.QueryFullProcessImageNameW(handle, 0, buffer, ctypes.byref(size)) else ""
        finally:
            kernel32.CloseHandle(handle)

    @callback_type
    def look(window, _):
        name = ctypes.create_unicode_buffer(256)
        user32.GetClassNameW(window, name, 256)
        if name.value.startswith(WINDOW_CLASS) and os.path.normcase(os.path.normpath(exe_of(window))) == wanted:
            found.append(window)
        return True

    user32.EnumWindows(look, 0)
    if len(found) != 1:
        raise OSError("its window wasn't found" if not found else "it has more than one window")
    if not user32.PostMessageW(found[0], WM_COMMAND, ALGO_TRADING, 0):
        raise OSError(f"Windows refused (error {ctypes.get_last_error()})")
