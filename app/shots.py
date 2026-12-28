"""Screenshots attached to trades: the images are files in data/shots, the list of them is in the "shots" table."""

from __future__ import annotations

import re
import secrets
import sqlite3
import threading
import time
from pathlib import Path

MAX_BYTES = 10 * 1024 * 1024
MAX_PER_TRADE = 12
NAME = re.compile(r"^[0-9a-f]{32}\.(png|jpg|webp)$")
TYPES = {"png": "image/png", "jpg": "image/jpeg", "webp": "image/webp"}


class ShotError(ValueError):
    pass


def kind_of(blob: bytes) -> str | None:
    """What the bytes really are, whatever the browser called them. Only these three are ever stored or served."""
    if blob.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if blob.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if blob[:4] == b"RIFF" and blob[8:12] == b"WEBP":
        return "webp"
    return None


class ShotStore:
    def __init__(self, database: Path, folder: Path):
        database.parent.mkdir(parents=True, exist_ok=True)
        self.folder = folder
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(database, check_same_thread=False)
        with self._conn:
            self._conn.execute("CREATE TABLE IF NOT EXISTS shots (name TEXT PRIMARY KEY, trade_key TEXT NOT NULL, added_at REAL NOT NULL)")
            self._conn.execute("CREATE INDEX IF NOT EXISTS shots_trade ON shots (trade_key)")

    def all(self) -> dict[str, list[str]]:
        with self._lock:
            rows = self._conn.execute("SELECT trade_key, name FROM shots ORDER BY added_at, rowid").fetchall()
        found: dict[str, list[str]] = {}
        for key, name in rows:
            found.setdefault(key, []).append(name)
        return found

    def add(self, trade_key: str, blob: bytes) -> list[str]:
        if len(blob) > MAX_BYTES:
            raise ShotError("That image is over 10 MB")
        kind = kind_of(blob)
        if kind is None:
            raise ShotError("Use a PNG, JPEG or WebP image")
        with self._lock:
            count = self._conn.execute("SELECT COUNT(*) FROM shots WHERE trade_key = ?", (trade_key,)).fetchone()[0]
            if count >= MAX_PER_TRADE:
                raise ShotError(f"A trade can have {MAX_PER_TRADE} screenshots at most")
            name = f"{secrets.token_hex(16)}.{kind}"
            self.folder.mkdir(parents=True, exist_ok=True)
            (self.folder / name).write_bytes(blob)
            with self._conn:
                self._conn.execute("INSERT INTO shots VALUES (?, ?, ?)", (name, trade_key, time.time()))
        return self.all().get(trade_key, [])

    def trade_of(self, name: str) -> str | None:
        if not NAME.match(name):
            return None
        with self._lock:
            row = self._conn.execute("SELECT trade_key FROM shots WHERE name = ?", (name,)).fetchone()
        return row[0] if row else None

    def remove(self, name: str) -> list[str]:
        key = self.trade_of(name)
        if key is None:
            return []
        with self._lock, self._conn:
            self._conn.execute("DELETE FROM shots WHERE name = ?", (name,))
        (self.folder / name).unlink(missing_ok=True)
        return self.all().get(key, [])
