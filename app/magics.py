"""Names for magic numbers (the number a bot puts on its trades), shared by everyone who uses the journal."""

from __future__ import annotations

import re
import sqlite3
import threading
from pathlib import Path

MAGIC = re.compile(r"^-?[1-9]\d{0,19}$")
MAX_NAME = 40


class MagicStore:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(path, check_same_thread=False)
        self._conn.execute("CREATE TABLE IF NOT EXISTS magic_names (magic TEXT PRIMARY KEY, name TEXT NOT NULL)")
        self._conn.commit()

    def all(self) -> dict[str, str]:
        with self._lock:
            return dict(self._conn.execute("SELECT magic, name FROM magic_names").fetchall())

    def set(self, magic: str, name: str) -> dict[str, str]:
        """Name a magic number; an empty name removes it. Trades placed by hand (0) have no bot to name."""
        magic = str(magic).strip()
        if not MAGIC.match(magic):
            raise ValueError("That is not a magic number")
        name = " ".join(str(name).split())[:MAX_NAME].strip()
        with self._lock:
            if name:
                self._conn.execute("INSERT OR REPLACE INTO magic_names (magic, name) VALUES (?, ?)", (magic, name))
            else:
                self._conn.execute("DELETE FROM magic_names WHERE magic = ?", (magic,))
            self._conn.commit()
        return self.all()


def for_trades(names: dict[str, str], trades: list[dict]) -> dict[str, str]:
    """Only the names of bots that placed one of these trades (a user sees the bots on their own accounts)."""
    used = {str(trade.get("magic") or 0) for trade in trades}
    return {magic: name for magic, name in names.items() if magic in used}
