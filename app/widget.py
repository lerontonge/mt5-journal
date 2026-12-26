"""Totals for a desktop widget (GET /api/widget): read-only, with a key of its own.

The key is made the first time the journal starts and kept in data/widget-key.txt, which is neither in git nor in
backups. It opens this one address and nothing else, and a sign-in cookie does not open it. Delete the file and
restart the journal to get a new key.

The answer holds sums only: no account numbers, names, symbols or single trades.
"""

from __future__ import annotations

import hashlib
import hmac
import os
import secrets
from datetime import datetime, timedelta
from pathlib import Path

from app.portfolio import build_portfolio

PATH = "/api/widget"
HEADER = "X-Widget-Key"
KEY_FILE = "widget-key.txt"
MIN_KEY = 32  # a shorter key (an empty or damaged file) never opens anything
PERIODS = ("today", "week", "month")


class WidgetKey:
    def __init__(self, data_dir: Path):
        self.path = data_dir / KEY_FILE

    def ensure(self) -> None:
        """Make the key if there is none yet. An existing file is never replaced."""
        self.path.parent.mkdir(parents=True, exist_ok=True)
        try:
            handle = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            return
        with os.fdopen(handle, "w", encoding="ascii") as file:
            file.write(secrets.token_urlsafe(48))

    def matches(self, given: str | None) -> bool:
        try:
            key = self.path.read_text(encoding="utf-8").strip()
        except (OSError, ValueError):
            return False
        if not given or len(key) < MIN_KEY:
            return False
        # Digests have one length, so the comparison does not give away the key's length either.
        return hmac.compare_digest(hashlib.sha256(given.encode()).digest(), hashlib.sha256(key.encode()).digest())


def _day(moment: datetime) -> str:
    return moment.strftime("%Y-%m-%d")


def in_periods(close_time: float, now: float, tz=None) -> list[str]:
    """Which of today, week and month a closing time falls in, as the journal's calendar counts them.

    Same rules as mrSummary() in app.js: whole days in local time (this PC's when tz is None), weeks from Sunday.
    """
    current = datetime.fromtimestamp(now, tz)
    today = _day(current)
    sunday = _day(current - timedelta(days=(current.weekday() + 1) % 7))
    day = _day(datetime.fromtimestamp(close_time, tz))
    found = []
    if day == today:
        found.append("today")
    if sunday <= day <= today:
        found.append("week")
    if day[:7] == today[:7]:
        found.append("month")
    return found


def _book(state: dict, demo: bool, now: float, tz) -> dict:
    """One book (live or demo) summed per currency. build_state already counts an account in two terminals once."""
    currencies: dict[str, dict] = {}

    def row(currency) -> dict:
        return currencies.setdefault(currency or "USD", {
            "balance": 0.0, "equity": 0.0, "open_pl": 0.0, "open_count": 0,
            "closed": {period: {"net": 0.0, "bot": 0.0, "manual": 0.0} for period in PERIODS},
        })

    accounts = [account for account in state["accounts"] if bool(account["demo"]) == demo]
    for account in accounts:
        total = row(account["currency"])
        total["balance"] += account["balance"]
        total["equity"] += account["equity"]
        total["open_pl"] += account["profit"]
    for trade in state["trades"]:
        if bool(trade["demo"]) != demo:
            continue
        total = row(trade["currency"])
        if trade["status"] == "open":
            total["open_count"] += 1
        elif trade["close_time"]:
            for period in in_periods(trade["close_time"], now, tz):
                closed = total["closed"][period]
                closed["net"] += trade["net"]
                closed["bot" if trade["magic"] else "manual"] += trade["net"]

    for total in currencies.values():
        for key in ("balance", "equity", "open_pl"):
            total[key] = _money(total[key])
        for closed in total["closed"].values():
            closed.update({key: _money(value) for key, value in closed.items()})
    return {"connected": any(account["live"] for account in accounts), "currencies": currencies}


def _investments(transactions: list[dict], prices: list[dict], now: float, tz) -> dict:
    """Holdings per currency. Today's change is the profit made since midnight, so buying or selling is not a change."""

    def totals(moment: float) -> dict[str, dict]:
        known = [tx for tx in transactions if tx["time"] <= moment]
        points = [point for point in prices if point["time"] <= moment]
        return {total["currency"]: total for total in build_portfolio(known, points, moment)["totals"]}

    def gain(total: dict | None) -> float:
        return total["unrealized"] + total["realized"] if total else 0.0

    midnight = datetime.fromtimestamp(now, tz).replace(hour=0, minute=0, second=0, microsecond=0).timestamp()
    before = totals(midnight)
    # The Portfolio page counts everything entered, also with a time later today, so this does too.
    current = {total["currency"]: total for total in build_portfolio(transactions, prices, now)["totals"]}
    return {
        currency: {
            "value": _money(total["value"]),
            "today_change": _money(gain(total) - gain(before.get(currency))),
            "total_gain": _money(gain(total)),
        }
        for currency, total in current.items()
    }


def build_widget(state: dict, transactions: list[dict], prices: list[dict], now: float, tz=None) -> dict:
    live, demo = _book(state, False, now, tz), _book(state, True, now, tz)
    return {
        "as_of": int(now),
        "connected": live["connected"] or demo["connected"],
        "live": live,
        "demo": demo,
        "investments": _investments(transactions, prices, now, tz),
    }


def _money(value: float) -> float:
    return round(value, 2) + 0.0  # + 0.0 turns -0.0 into 0.0
