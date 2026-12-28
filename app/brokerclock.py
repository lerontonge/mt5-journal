"""How far each broker's clock is from the real time.

MetaTrader stamps deals and prices with the broker's own server time. Some servers run on UTC, others two or three
hours ahead, so a trade closed at 11 PM here can carry a time that belongs to tomorrow. A report about "the day that
just ended" has to correct for that.

The offset is measured from live prices: a price that has just changed was stamped "now" by the broker. It is kept in
data/broker-clock.json for when the terminal is closed (the Friday report comes after the weekend shutdown).
"""

from __future__ import annotations

import json
import logging
import threading
from pathlib import Path

log = logging.getLogger("journal.brokerclock")

STEP = 1800  # time zones differ by whole or half hours
SLACK = 120  # a just-changed price may be stamped this many seconds off a whole step
MOVING = 30  # only prices that changed within this many seconds count
FURTHEST = 14 * 3600


def measure(snap: dict) -> int | None:
    """Seconds the broker's clock is ahead of the PC's, or None if no price is moving right now."""
    if not snap.get("connected"):
        return None
    now = float(snap.get("updated_at") or 0)
    times = [
        float(quote.get("tick_time") or 0)
        for quote in (snap.get("quotes") or {}).values()
        if quote.get("quiet_for") is not None and float(quote["quiet_for"]) <= MOVING
    ]
    if not now or not times:
        return None
    ahead = max(times) - now
    offset = round(ahead / STEP) * STEP
    if abs(ahead - offset) > SLACK or abs(offset) > FURTHEST:
        return None
    return offset


class BrokerClock:
    def __init__(self, quotes_dir: Path, path: Path):
        self.quotes_dir = quotes_dir
        self.path = path
        self._lock = threading.Lock()
        self._offsets: dict[str, int] | None = None

    def _load(self) -> dict[str, int]:
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
            return {str(login): int(offset) for login, offset in data.items()}
        except (OSError, ValueError, TypeError, AttributeError):
            return {}

    def offsets(self) -> dict[str, int]:
        """Every known account's offset in seconds, measured again from the current prices."""
        with self._lock:
            if self._offsets is None:
                self._offsets = self._load()
            before = dict(self._offsets)
            for path in self.quotes_dir.glob("*.json") if self.quotes_dir.exists() else []:
                try:
                    snap = json.loads(path.read_text(encoding="utf-8"))
                    login = (snap.get("account") or {}).get("login")
                    offset = measure(snap) if login else None
                except (OSError, ValueError, TypeError, AttributeError):
                    continue
                if offset is not None:
                    self._offsets[str(login)] = offset
            if self._offsets != before:
                try:
                    temp = self.path.with_suffix(".tmp")
                    temp.write_text(json.dumps(self._offsets, indent=1), encoding="utf-8")
                    temp.replace(self.path)
                except OSError:
                    log.exception("could not save the broker clocks")
            return dict(self._offsets)
