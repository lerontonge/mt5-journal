"""Runs mt5-weekend.ps1 every ten minutes (on the hour, ten past...) while the journal is running (Windows only).

The script closes the MetaTrader terminals for the weekend and reopens them on Sunday evening
(see the script for the times). The journal runs it because it is always on, which
avoids Windows Task Scheduler (blocked on some work PCs).
"""

from __future__ import annotations

import logging
import subprocess
import sys
import threading
import time
from pathlib import Path

INTERVAL = 600
FIRST_RUN_DELAY = 30


def until_next(now: float) -> float:
    """Seconds to the next ten-minute mark, so the terminals close at 4:50 PM and open at 6:00 PM sharp."""
    return INTERVAL - now % INTERVAL + 3


def start(root: Path) -> threading.Thread | None:
    script = root / "mt5-weekend.ps1"
    if sys.platform != "win32" or not script.exists():
        return None
    stop = threading.Event()

    def loop() -> None:
        if stop.wait(FIRST_RUN_DELAY):
            return
        while True:
            try:
                subprocess.run(
                    ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script)],
                    cwd=str(root), capture_output=True, timeout=180, check=False,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
            except Exception as error:  # noqa: BLE001 - the schedule must never stop the journal
                logging.warning("weekend schedule: %s", error)
            if stop.wait(until_next(time.time())):
                return

    thread = threading.Thread(target=loop, name="mt5-weekend", daemon=True)
    thread.stop = stop  # type: ignore[attr-defined]
    thread.start()
    return thread
