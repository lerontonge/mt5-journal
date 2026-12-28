"""Stop-loss and take-profit levels, kept after a trade closes.

MetaTrader only knows a position's stop while the position is open, so the journal keeps its own record:

- the first stop and target come from the order that opened the trade (MetaTrader's order history has them, also for
  trades from before the journal). If that order had none, it is the first level seen on the open position;
- the last stop and target are what the open position showed when the worker last saw it.

The workers collect the levels and write them to their snapshot; the server saves them in the "stops" table.
"""

from __future__ import annotations

import sqlite3
import threading
from pathlib import Path

STALE_SECONDS = 30
KEEP_CLOSED = 600  # seconds a closed position stays in the snapshot, so a server that is starting still gets it
GAP_SECONDS = 20  # not looking for this long means a stop on a new position may already have been moved
FIELDS = ("order_sl", "order_tp", "first_sl", "first_tp", "sl", "tp")


def opening_levels(orders) -> dict[int, dict]:
    """The stop and target each trade was opened with, by position. An order that opens a position gives it its number."""
    found = {}
    for order in orders or []:
        position_id = int(getattr(order, "position_id", 0) or 0)
        if position_id and position_id == int(getattr(order, "ticket", 0) or 0):
            sl, tp = _level(getattr(order, "sl", 0)), _level(getattr(order, "tp", 0))
            if sl or tp:
                found[position_id] = {"order_sl": sl, "order_tp": tp}
    return found


class StopTracker:
    """Follows the stops of the open positions, one look at a time (in the worker)."""

    def __init__(self):
        self._rows: dict[int, dict] = {}
        self._orders: dict[int, dict] = {}
        self._looked = None
        self._login = None

    def account(self, key) -> None:
        """Start again when the terminal logs in to another account."""
        if key != self._login:
            self.__init__()
            self._login = key

    def orders(self, levels: dict[int, dict]) -> None:
        self._orders.update(levels)

    def look(self, positions: list[dict], now: float) -> None:
        watching = self._looked is not None and now - self._looked <= GAP_SECONDS
        self._looked = now
        for position in positions:
            position_id = int(position.get("identifier") or position.get("ticket") or 0)
            if not position_id:
                continue
            sl, tp = _level(position.get("sl")), _level(position.get("tp"))
            row = self._rows.get(position_id)
            if row is None or not watching:
                # Already open when the journal started looking: the level may have been moved before, so it is not
                # taken as the first one. No level yet means the next one set is the first.
                sure = watching
                row = self._rows[position_id] = {
                    "first_sl": (row or {}).get("first_sl"), "first_tp": (row or {}).get("first_tp"),
                    "sl_open": sure or not sl, "tp_open": sure or not tp,
                }
            for name, level in (("sl", sl), ("tp", tp)):
                if level and row[f"{name}_open"] and not row[f"first_{name}"]:
                    row[f"first_{name}"] = level
                row[name] = level or 0.0  # 0: looked, and there was none
            row["seen"] = now
        for position_id in [key for key, row in self._rows.items() if now - row["seen"] > KEEP_CLOSED]:
            del self._rows[position_id]

    def snapshot(self) -> dict[str, dict]:
        out: dict[str, dict] = {str(key): dict(levels) for key, levels in self._orders.items()}
        for key, row in self._rows.items():
            out.setdefault(str(key), {}).update({name: row.get(name) for name in ("first_sl", "first_tp", "sl", "tp")})
        return out


class StopStore:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(path, check_same_thread=False)
        self._conn.execute(
            f"""
            CREATE TABLE IF NOT EXISTS stops (
                trade_key TEXT PRIMARY KEY,
                {", ".join(f"{name} REAL" for name in FIELDS)}
            )
            """
        )
        self._conn.commit()
        rows = self._conn.execute(f"SELECT trade_key, {', '.join(FIELDS)} FROM stops").fetchall()
        self._rows = {row[0]: dict(zip(FIELDS, row[1:])) for row in rows}

    def all(self) -> dict[str, dict]:
        with self._lock:
            return dict(self._rows)

    def merge(self, snapshots: dict[str, dict], now: float) -> dict[str, dict]:
        """Save what the workers saw, and return every trade's levels by trade key."""
        with self._lock:
            changed = {}
            for snap in sorted(snapshots.values(), key=lambda item: float(item.get("updated_at") or 0)):
                login = (snap.get("account") or {}).get("login")
                if not login or not snap.get("connected") or now - float(snap.get("updated_at") or 0) > STALE_SECONDS:
                    continue
                for position_id, levels in (snap.get("stops") or {}).items():
                    key = f"{int(login)}:{position_id}"
                    old = self._rows.get(key) or dict.fromkeys(FIELDS)
                    new = dict(old)
                    for name in FIELDS:
                        value = levels.get(name)
                        # The first level stays what it was; the last one follows the position.
                        if value is not None and not (name.startswith("first_") and old[name]):
                            new[name] = float(value)
                    if new != old:
                        self._rows[key] = new
                        changed[key] = new
            if changed:
                try:
                    self._conn.executemany(
                        f"INSERT OR REPLACE INTO stops (trade_key, {', '.join(FIELDS)}) VALUES ({', '.join('?' * (len(FIELDS) + 1))})",
                        [(key, *(row[name] for name in FIELDS)) for key, row in changed.items()],
                    )
                    self._conn.commit()
                except sqlite3.Error:
                    # Forget them again, so the next pass tries once more; the journal itself carries on.
                    self._conn.rollback()
                    saved = self._conn.execute(f"SELECT trade_key, {', '.join(FIELDS)} FROM stops").fetchall()
                    self._rows = {row[0]: dict(zip(FIELDS, row[1:])) for row in saved}
            return dict(self._rows)


def _level(value) -> float | None:
    try:
        return float(value) or None
    except (TypeError, ValueError):
        return None
