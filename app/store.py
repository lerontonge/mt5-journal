"""SQLite notes, tags, ratings, setups, mistakes and daily notes. Trade facts stay in MetaTrader.

Every change to a trade's write-up keeps the version before it (table "note_history"), so an edit can be undone.
"""

from __future__ import annotations

import json
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path

HISTORY_KEEP = 20  # earlier versions kept per trade
MAX_TAGS = 12
MAX_CHOICES = 60
KINDS = ("setup", "mistake")
# Common mistakes to start from. Setups are personal, so that list starts empty.
FIRST_MISTAKES = ("Entered too early", "Chased the move", "Moved the stop", "Too much size", "Closed too early", "Revenge trade", "Not in the plan")
EMPTY = {"note": "", "tags": [], "rating": None, "setup": "", "mistakes": []}


def clean_name(value) -> str:
    return " ".join(str(value or "").split())[:40]


class JournalStore:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(path, check_same_thread=False)
        with self._conn:
            self._conn.execute(
                """
                CREATE TABLE IF NOT EXISTS notes (
                    trade_key TEXT PRIMARY KEY,
                    note TEXT NOT NULL DEFAULT '',
                    tags TEXT NOT NULL DEFAULT '[]',
                    rating INTEGER,
                    updated_at TEXT NOT NULL
                )
                """
            )
            have = {row[1] for row in self._conn.execute("PRAGMA table_info(notes)")}
            if "setup" not in have:
                self._conn.execute("ALTER TABLE notes ADD COLUMN setup TEXT NOT NULL DEFAULT ''")
            if "mistakes" not in have:
                self._conn.execute("ALTER TABLE notes ADD COLUMN mistakes TEXT NOT NULL DEFAULT '[]'")
            self._conn.execute(
                """
                CREATE TABLE IF NOT EXISTS note_history (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    trade_key TEXT NOT NULL,
                    content TEXT NOT NULL,
                    saved_at TEXT NOT NULL
                )
                """
            )
            self._conn.execute("CREATE INDEX IF NOT EXISTS note_history_trade ON note_history (trade_key, id)")
            self._conn.execute(
                """
                CREATE TABLE IF NOT EXISTS day_notes (
                    user_id TEXT NOT NULL,
                    day TEXT NOT NULL,
                    plan TEXT NOT NULL DEFAULT '',
                    review TEXT NOT NULL DEFAULT '',
                    updated_at TEXT NOT NULL,
                    PRIMARY KEY (user_id, day)
                )
                """
            )
            fresh = not self._conn.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'choices'").fetchone()
            self._conn.execute(
                "CREATE TABLE IF NOT EXISTS choices (kind TEXT NOT NULL, name TEXT NOT NULL COLLATE NOCASE, PRIMARY KEY (kind, name))"
            )
            if fresh:
                self._conn.executemany("INSERT INTO choices VALUES ('mistake', ?)", [(name,) for name in FIRST_MISTAKES])

    # --- trades ------------------------------------------------------------------------------
    @staticmethod
    def _row(row) -> dict:
        note, tags, rating, setup, mistakes = row
        return {"note": note, "tags": json.loads(tags or "[]"), "rating": rating, "setup": setup or "", "mistakes": json.loads(mistakes or "[]")}

    def all_notes(self) -> dict[str, dict]:
        with self._lock:
            rows = self._conn.execute("SELECT trade_key, updated_at, note, tags, rating, setup, mistakes FROM notes").fetchall()
        return {row[0]: {**self._row(row[2:]), "updated_at": row[1]} for row in rows}

    def _get(self, trade_key: str) -> dict:
        row = self._conn.execute("SELECT note, tags, rating, setup, mistakes FROM notes WHERE trade_key = ?", (trade_key,)).fetchone()
        return self._row(row) if row else dict(EMPTY)

    def _put(self, trade_key: str, content: dict) -> dict:
        """Save one write-up, keeping the version before it. The caller holds the lock and the transaction."""
        moment = datetime.now(timezone.utc).isoformat()
        before = self._get(trade_key)
        if before != content and before != EMPTY:
            self._conn.execute(
                "INSERT INTO note_history (trade_key, content, saved_at) VALUES (?, ?, ?)", (trade_key, json.dumps(before), moment)
            )
            self._conn.execute(
                "DELETE FROM note_history WHERE trade_key = ? AND id NOT IN "
                "(SELECT id FROM note_history WHERE trade_key = ? ORDER BY id DESC LIMIT ?)",
                (trade_key, trade_key, HISTORY_KEEP),
            )
        self._conn.execute(
            """
            INSERT INTO notes (trade_key, note, tags, rating, updated_at, setup, mistakes)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(trade_key) DO UPDATE SET
                note = excluded.note,
                tags = excluded.tags,
                rating = excluded.rating,
                updated_at = excluded.updated_at,
                setup = excluded.setup,
                mistakes = excluded.mistakes
            """,
            (trade_key, content["note"], json.dumps(content["tags"]), content["rating"], moment, content["setup"], json.dumps(content["mistakes"])),
        )
        return {"trade_key": trade_key, **content, "updated_at": moment}

    def upsert(self, trade_key: str, note: str, tags: list[str], rating: int | None, setup: str | None = None, mistakes: list[str] | None = None) -> dict:
        """A setup or mistakes of None leaves what is saved (a page opened before they existed doesn't send them)."""
        with self._lock, self._conn:
            before = self._get(trade_key)
            return self._put(trade_key, {
                "note": note, "tags": tags, "rating": rating,
                "setup": before["setup"] if setup is None else setup,
                "mistakes": before["mistakes"] if mistakes is None else mistakes,
            })

    def bulk(self, trade_keys: list[str], tags: list[str], rating: int | None, setup: str | None, mistakes: list[str]) -> dict[str, dict]:
        """Add tags and mistakes to many trades, and set their rating or setup when one is given. All or nothing."""
        saved = {}
        with self._lock, self._conn:
            for key in trade_keys:
                now = self._get(key)
                all_tags = now["tags"] + [tag for tag in tags if tag not in now["tags"]]
                if len(all_tags) > MAX_TAGS:
                    raise ValueError(f"A trade can have {MAX_TAGS} tags at most, and one of these would have {len(all_tags)}")
                saved[key] = self._put(key, {
                    "note": now["note"],
                    "tags": all_tags,
                    "rating": now["rating"] if rating is None else rating,
                    "setup": now["setup"] if setup is None else setup,
                    "mistakes": now["mistakes"] + [name for name in mistakes if name not in now["mistakes"]],
                })
        return saved

    def history(self, trade_key: str) -> list[dict]:
        """Earlier versions, newest first. saved_at is when that version was replaced."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT id, content, saved_at FROM note_history WHERE trade_key = ? ORDER BY id DESC", (trade_key,)
            ).fetchall()
        return [{"id": row[0], **EMPTY, **json.loads(row[1]), "replaced_at": row[2]} for row in rows]

    # --- the lists of setups and mistakes ------------------------------------------------------
    def choices(self) -> dict[str, list[str]]:
        with self._lock:
            rows = self._conn.execute("SELECT kind, name FROM choices ORDER BY name").fetchall()
        return {kind: [name for row_kind, name in rows if row_kind == kind] for kind in KINDS}

    def add_choice(self, kind: str, name: str) -> dict[str, list[str]]:
        name = clean_name(name)
        if kind not in KINDS or not name:
            raise ValueError("Type a name first")
        if len(self.choices()[kind]) >= MAX_CHOICES:
            raise ValueError(f"That list is full ({MAX_CHOICES} names)")
        with self._lock, self._conn:
            self._conn.execute("INSERT OR IGNORE INTO choices VALUES (?, ?)", (kind, name))
        return self.choices()

    def remove_choice(self, kind: str, name: str) -> dict[str, list[str]]:
        """Takes a name off the list. Trades that already have it keep it."""
        with self._lock, self._conn:
            self._conn.execute("DELETE FROM choices WHERE kind = ? AND name = ?", (kind, name))
        return self.choices()

    # --- daily notes, each user's own -----------------------------------------------------------
    def days(self, user_id: str) -> dict[str, dict]:
        with self._lock:
            rows = self._conn.execute("SELECT day, plan, review, updated_at FROM day_notes WHERE user_id = ?", (user_id,)).fetchall()
        return {day: {"plan": plan, "review": review, "updated_at": at} for day, plan, review, at in rows}

    def save_day(self, user_id: str, day: str, plan: str, review: str) -> dict:
        moment = datetime.now(timezone.utc).isoformat()
        with self._lock, self._conn:
            if not plan.strip() and not review.strip():
                self._conn.execute("DELETE FROM day_notes WHERE user_id = ? AND day = ?", (user_id, day))
                plan = review = ""
            else:
                self._conn.execute(
                    """
                    INSERT INTO day_notes VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(user_id, day) DO UPDATE SET plan = excluded.plan, review = excluded.review, updated_at = excluded.updated_at
                    """,
                    (user_id, day, plan, review, moment),
                )
        return {"day": day, "plan": plan, "review": review, "updated_at": moment}
