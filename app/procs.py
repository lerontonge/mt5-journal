"""Is a given MetaTrader terminal running? Used so the journal never starts a terminal you closed.

MetaTrader's Python package starts the terminal when it connects to one that is closed. The journal only
reads, so it checks first and waits for you (or the weekend schedule) to open the terminal.
"""

from __future__ import annotations

import os
import subprocess
import sys


def _norm(path: str) -> str:
    return os.path.normcase(os.path.normpath(path))


def _windows_paths() -> list[str]:
    """Executable paths of every process we may look at (a few milliseconds, no extra process)."""
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    enum = kernel32.K32EnumProcesses
    enum.argtypes = [ctypes.POINTER(wintypes.DWORD), wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
    enum.restype = wintypes.BOOL
    open_process = kernel32.OpenProcess
    open_process.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    open_process.restype = wintypes.HANDLE
    query = kernel32.QueryFullProcessImageNameW
    query.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD)]
    query.restype = wintypes.BOOL
    close = kernel32.CloseHandle
    close.argtypes = [wintypes.HANDLE]
    close.restype = wintypes.BOOL

    size = 4096
    while True:
        pids = (wintypes.DWORD * size)()
        needed = wintypes.DWORD()
        if not enum(pids, ctypes.sizeof(pids), ctypes.byref(needed)):
            raise OSError(ctypes.get_last_error(), "EnumProcesses failed")
        if needed.value < ctypes.sizeof(pids):
            break
        size *= 2
    paths = []
    buffer = ctypes.create_unicode_buffer(1024)
    for pid in pids[: needed.value // ctypes.sizeof(wintypes.DWORD)]:
        if not pid:
            continue
        handle = open_process(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            continue
        try:
            length = wintypes.DWORD(len(buffer))
            if query(handle, 0, buffer, ctypes.byref(length)):
                paths.append(buffer.value)
        finally:
            close(handle)
    return paths


def _powershell_paths() -> list[str]:
    command = "Get-CimInstance Win32_Process -Filter \"name = 'terminal64.exe'\" | Select-Object -ExpandProperty ExecutablePath"
    completed = subprocess.run(
        ["powershell", "-NoProfile", "-Command", command],
        capture_output=True, text=True, timeout=20, check=False,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    if completed.returncode != 0:
        raise OSError(completed.stderr.strip() or "powershell failed")
    return [line.strip() for line in completed.stdout.splitlines() if line.strip()]


def terminal_running(path: str, lister=None) -> bool | None:
    """True or False when it can tell, None when it cannot (then the caller behaves as before)."""
    listers = [lister] if lister else ([_windows_paths, _powershell_paths] if sys.platform == "win32" else [])
    wanted = _norm(path)
    for each in listers:
        try:
            return any(_norm(item) == wanted for item in each())
        except Exception:  # noqa: BLE001 - try the next way, or give up and say we do not know
            continue
    return None
