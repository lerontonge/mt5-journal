"""Names for magic numbers (the number a bot puts on its trades), shared by everyone who uses the journal."""

from __future__ import annotations

import re
import sqlite3
import threading
from pathlib import Path

MAGIC = re.compile(r"^-?[1-9]\d{0,19}$")
MAX_NAME = 40
BY_HAND = "By hand"
# Bots that use many magic numbers (one per engine, strategy or market) but always sign their orders the same way.
SIGNATURES = ((re.compile(r"Scrap\b"), "Scraper Gold"), (re.compile(r"GR-"), "HYDRA"), (re.compile(r"Spectrum(?![a-z])"), "Spectrum"))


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


def bot_name(trade: dict, names: dict[str, str] | None = None) -> str:
    """Who placed this trade: the name given to its magic number, else the bot its order comment points to."""
    magic = str(trade.get("magic") or 0)
    if magic == "0":
        return BY_HAND
    if (names or {}).get(magic):
        return names[magic]
    comment = str(trade.get("comment") or "").strip()
    for signature, name in SIGNATURES:
        if signature.match(comment):
            return name
    start = re.split(r"[|_\[#:]|\s[-\u2013\u2014]\s", comment)[0].strip()  # "TWP Robot \u2014 G.01" is TWP Robot
    return start[:MAX_NAME] if re.search(r"[^\W\d]{2}", start) else f"Bot {magic}"
