"""Risk alerts, daily and weekly reports, and a heads-up before high-impact news.

A background thread looks every 30 seconds and adds notifications. They go wherever closed-trade notifications go:
the bell, pop-ups on open pages, ntfy and Telegram (each user chooses which kinds in Settings > Notifications).

- Risk: limits are set per account in data/risk.json (Settings > Risk alerts). "Today" is trades closed since
  midnight on this PC plus the open trades' current result (equity minus balance). Closed drawdown is
  how far the balance is below the highest one it had at midnight (this PC's clock); open trades do not count, and
  neither does a high reached and lost again within one day. Demo accounts can have limits too, and
  their alerts say "Demo". A warning comes at 80% of a limit and another when it is reached, each once:
  the daily one once per day, the drawdown one again only after it has recovered below half the limit.
- Reports: a daily one about each Monday to Friday, and a week summary on Fridays, each at the user's time (this
  PC's clock). A time before noon means the day before: at midnight the report covers the day that just ended.
  Demo accounts are not in the reports.
- News: high-impact releases for the user's currencies, the chosen number of minutes before.

What has been sent is remembered in data/alerts-state.json, so restarting the journal does not repeat anything.
"""

from __future__ import annotations

import json
import logging
import math
import re
import threading
import time
from datetime import datetime, timedelta
from pathlib import Path

from app.auth import allowed

log = logging.getLogger("journal.alerts")

CHECK_EVERY = 30  # seconds
WARN_AT = 0.8  # share of a limit that gives the first warning
REARM_BELOW = 0.5  # the drawdown alert can come again once it has recovered below this share of the limit
NEWS_KEEP = 8 * 86400
SETTLE = 60  # seconds after midnight before the day is reported, so its last deals have reached the history
CREDIT = 3  # MetaTrader deal type: broker credit, which is not part of the balance
CASH_TYPES = {2, 4, 5, 6, 12, 15, 16, 17}  # deposits, withdrawals, bonuses, dividends, interest...
RESULT_TYPES = {12, 15, 16, 17}  # of those, interest, dividends and tax: a result, not money moved in or out
RESULT_COMMENT = re.compile(r"interest|dividend|tax", re.I)  # the same rule as isInterest in app.js


class RiskLimits:
    """Limits per account login: {"daily_loss": 500.0, "drawdown_pct": 10.0} (either may be missing)."""

    def __init__(self, path: Path):
        self.path = path
        self._lock = threading.Lock()

    def all(self) -> dict[str, dict]:
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
        accounts = data.get("accounts") if isinstance(data, dict) else None
        out = {}
        for login, row in (accounts or {}).items():
            if not isinstance(row, dict):
                continue
            clean = {}
            for key in ("daily_loss", "drawdown_pct"):
                try:
                    value = float(row.get(key)) if row.get(key) is not None else None
                except (TypeError, ValueError):
                    value = None
                if value is not None and value > 0:
                    clean[key] = value
            if clean:
                out[str(login)] = clean
        return out

    def set(self, login: int, daily_loss: float | None, drawdown_pct: float | None) -> dict:
        if daily_loss is not None and not 0 < daily_loss <= 1e9:
            raise ValueError("The daily loss limit must be more than 0")
        if drawdown_pct is not None and not 0 < drawdown_pct <= 100:
            raise ValueError("The drawdown limit must be between 0 and 100%")
        with self._lock:
            limits = self.all()
            row = {}
            if daily_loss is not None:
                row["daily_loss"] = round(float(daily_loss), 2)
            if drawdown_pct is not None:
                row["drawdown_pct"] = round(float(drawdown_pct), 2)
            if row:
                limits[str(login)] = row
            else:
                limits.pop(str(login), None)
            self.path.parent.mkdir(parents=True, exist_ok=True)
            temp = self.path.with_suffix(".tmp")
            temp.write_text(json.dumps({"accounts": limits}, indent=1), encoding="utf-8")
            temp.replace(self.path)
        return limits


def _num(value) -> float:
    try:
        return float(value or 0)
    except (TypeError, ValueError):
        return 0.0


def _is_transfer(deal: dict) -> bool:
    """Money moved in or out of the account, as opposed to a result."""
    kind = int(_num(deal.get("type")))
    if kind not in CASH_TYPES or kind in RESULT_TYPES:
        return False
    comment = str(deal.get("comment") or "")
    return "allint" in comment.lower() or not RESULT_COMMENT.search(comment)


def closed_drawdown(balance: float, deals: list[dict], day_of, today) -> tuple[float, float]:
    """How far the balance is below its highest midnight balance, in %, and that balance. Open trades do not count.

    day_of turns a deal's time into its day, and today is the day it is now, both as this PC's calendar has them.
    A high reached during a day only counts if the balance still had it when that day ended.

    Deposits and withdrawals are not results: a deposit raises the peak by the same amount, and a withdrawal lowers it
    in proportion, so taking money out does not change the drawdown. An emptied account starts again at its next deposit.
    """
    moves = []
    for deal in sorted(deals, key=lambda deal: _num(deal.get("time"))):
        if int(_num(deal.get("type"))) != CREDIT:
            moves.append((day_of(_num(deal.get("time"))), _is_transfer(deal), sum(_num(deal.get(key)) for key in ("profit", "swap", "commission", "fee"))))
    current = balance - sum(amount for _, _, amount in moves)  # what was there before the first known deal
    peak = max(current, 0.0)
    last = None
    for day, transfer, amount in moves:
        if last is not None and day != last:
            peak = max(peak, current)  # midnight passed: the balance at that moment
        last = day
        before, current = current, current + amount
        if transfer and before < 0.01:
            peak = current
        elif transfer and amount > 0:
            peak += amount
        elif transfer:
            peak *= max(current, 0.0) / before
    if last != today:
        peak = max(peak, current)
    if peak < 0.01:
        return 0.0, 0.0
    return min(100.0, max(0.0, peak - balance) / peak * 100), peak


class Alerts:
    def __init__(self, store, users, state_fn, data_dir: Path, push, news_feed=None, clock=time.time, tz=None, offsets=dict, deals=None):
        self.store = store  # NotifyStore
        self.users = users  # UserStore
        self.state_fn = state_fn
        self.limits = RiskLimits(data_dir / "risk.json")
        self.state_path = data_dir / "alerts-state.json"
        self.push = push  # Watcher.push: sends one notification to everyone who should get it
        self.news_feed = news_feed
        self.clock = clock
        self.tz = tz  # None: this PC's time zone
        self.offsets = offsets  # login -> seconds the broker's clock is ahead (BrokerClock.offsets)
        self.deals = deals  # login -> every deal of the account (Archive.deals), for past balances and the drawdown
        self._lock = threading.Lock()
        self._stop = threading.Event()

    # --- time -------------------------------------------------------------------------------------
    def local(self, ts: float) -> datetime:
        return datetime.fromtimestamp(ts, self.tz) if self.tz else datetime.fromtimestamp(ts)

    def day_start(self, ts: float) -> float:
        return self.local(ts).replace(hour=0, minute=0, second=0, microsecond=0).timestamp()

    def week_start(self, ts: float) -> float:
        day = self.local(ts).replace(hour=0, minute=0, second=0, microsecond=0)
        return (day - timedelta(days=day.weekday())).timestamp()

    # --- remembered state -------------------------------------------------------------------------
    def _load(self) -> dict:
        try:
            data = json.loads(self.state_path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def _save(self, data: dict) -> None:
        try:
            self.state_path.parent.mkdir(parents=True, exist_ok=True)
            temp = self.state_path.with_suffix(".tmp")
            temp.write_text(json.dumps(data, indent=1), encoding="utf-8")
            temp.replace(self.state_path)
        except OSError:
            log.exception("could not save the alerts state")

    # --- risk -------------------------------------------------------------------------------------
    def risk_rows(self, state: dict, now: float) -> list[dict]:
        """Today's result and closed drawdown of every account, with its limits and how close it is."""
        limits = self.limits.all()
        start = self.day_start(now)
        today_date = self.local(now).date()
        offsets = self.offsets()
        rows = []
        for account in state.get("accounts") or []:
            login = account.get("login")
            if login is None:
                continue
            balance = _num(account.get("balance"))
            equity = account.get("equity")
            trades = [t for t in state.get("trades") or [] if t.get("login") == login]
            if equity is None:
                floating = sum(_num(t.get("floating")) for t in trades if t.get("status") == "open")
            else:
                floating = _num(equity) - balance
            closed = sum(_num(t.get("net")) for t in trades if t.get("status") == "closed" and _num(t.get("close_time")) >= start)
            today = round(closed + floating, 2)
            offset = offsets.get(str(login), 0)
            dd, peak = closed_drawdown(
                balance, self.deals(login) if self.deals else [], lambda ts, offset=offset: self.local(ts - offset).date(), today_date
            )
            limit = limits.get(str(login), {})
            row = {
                "login": login,
                "name": account.get("name") or "",
                "currency": account.get("currency") or "USD",
                "demo": bool(account.get("demo")),
                "live": account.get("live", True) is not False,
                "balance": round(balance, 2),
                "floating": round(floating, 2),
                "closed": round(closed, 2),
                "today": today,
                "drawdown": round(dd, 2),
                "peak": round(peak, 2),
                "daily_loss": limit.get("daily_loss"),
                "drawdown_pct": limit.get("drawdown_pct"),
                "daily_used": None,
                "drawdown_used": None,
            }
            if limit.get("daily_loss"):
                row["daily_used"] = round(max(0.0, -today) / limit["daily_loss"], 4)
            if limit.get("drawdown_pct"):
                row["drawdown_used"] = round(dd / limit["drawdown_pct"], 4)
            rows.append(row)
        return rows

    @staticmethod
    def level(used: float | None) -> int:
        if used is None:
            return 0
        return 2 if used >= 1 else 1 if used >= WARN_AT else 0

    def check_risk(self, state: dict, now: float, memory: dict) -> list[int]:
        ids = []
        today = self.local(now).strftime("%Y-%m-%d")
        risk = memory.setdefault("risk", {})
        for row in self.risk_rows(state, now):
            key = str(row["login"])
            seen = risk.setdefault(key, {"day": today, "daily": 0, "drawdown": 0})
            if seen.get("day") != today:
                seen.update(day=today, daily=0)
            if not row["live"]:
                continue  # a closed terminal's figures are old: say nothing until it is back
            for what, used, value, limit in (
                ("daily", row["daily_used"], row["today"], row["daily_loss"]),
                ("drawdown", row["drawdown_used"], row["drawdown"], row["drawdown_pct"]),
            ):
                level = self.level(used)
                if what == "drawdown" and (used is None or used < REARM_BELOW):
                    seen["drawdown"] = 0
                if level <= int(seen.get(what) or 0):
                    continue
                seen[what] = level
                data = {
                    "what": what,
                    "level": level,
                    "value": value,
                    "limit": limit,
                    "name": ("Demo " if row["demo"] else "") + str(row["login"]) + (f" {row['name']}" if row["name"] else ""),
                    "login": row["login"],
                    "currency": row["currency"],
                    "balance": row["balance"],
                    "peak": row["peak"],
                    "floating": row["floating"],
                    "closed": row["closed"],
                }
                ids.append(self.store.add("risk", int(row["login"]), data, ts=now))
        return ids

    # --- reports ----------------------------------------------------------------------------------
    def balances(self, login, balance: float, since: float, until: float, offset: float) -> dict:
        """The balance at the start and end of the period, worked back from the current one through the deals."""
        if self.deals is None:
            return {}
        during = after = cash = 0.0
        for deal in self.deals(login):
            kind = int(_num(deal.get("type")))
            when = _num(deal.get("time")) - offset
            if kind == CREDIT or when < since:
                continue
            amount = sum(_num(deal.get(key)) for key in ("profit", "swap", "commission", "fee"))
            if when >= until:
                after += amount
                continue
            during += amount
            if kind in CASH_TYPES:
                cash += amount
        end = balance - after
        return {"balance": round(end, 2), "start": round(end - during, 2), "cash": round(cash, 2)}

    def summary(self, state: dict, user: dict, since: float, until: float) -> dict[str, dict]:
        """Per live account (that this user may see): closed trades in the period, open trades and balance.

        Demo accounts are left out, because a report adds its accounts up."""
        out = {}
        offsets = self.offsets()
        for account in state.get("accounts") or []:
            login = account.get("login")
            if login is None or account.get("demo") or not allowed(user, login):
                continue
            offset = offsets.get(str(login), 0)
            live = account.get("live", True) is not False
            trades = [t for t in state.get("trades") or [] if t.get("login") == login]
            closed = [t for t in trades if t.get("status") == "closed" and since <= _num(t.get("close_time")) - offset < until]
            opened = [t for t in trades if t.get("status") == "open"]
            if not closed and not opened and not live and _num(account.get("seen_at")) < since:
                continue  # not used in this period; one closed for the weekend still counts in the total balance
            bots = [t for t in closed if int(_num(t.get("magic"))) != 0]
            manual = [t for t in closed if int(_num(t.get("magic"))) == 0]
            best = max(closed, key=lambda t: _num(t.get("net")), default=None)
            worst = min(closed, key=lambda t: _num(t.get("net")), default=None)
            balance = _num(account.get("balance"))
            floating = _num(account.get("equity")) - balance if account.get("equity") is not None else sum(_num(t.get("floating")) for t in opened)
            out[str(login)] = {
                "login": login,
                "name": account.get("name") or "",
                "currency": account.get("currency") or "USD",
                "net": round(sum(_num(t.get("net")) for t in closed), 2),
                "trades": len(closed),
                "wins": sum(1 for t in closed if _num(t.get("net")) > 0),
                "losses": sum(1 for t in closed if _num(t.get("net")) < 0),
                "bots": round(sum(_num(t.get("net")) for t in bots), 2),
                "manual": round(sum(_num(t.get("net")) for t in manual), 2),
                "bot_trades": len(bots),
                "manual_trades": len(manual),
                "best": {"symbol": best.get("symbol") or "?", "net": round(_num(best.get("net")), 2)} if best else None,
                "worst": {"symbol": worst.get("symbol") or "?", "net": round(_num(worst.get("net")), 2)} if worst else None,
                "open": len(opened),
                "floating": round(floating, 2),
                "live": live,
                "balance": round(balance, 2),
                **self.balances(login, balance, since, until, offset),
            }
        return out

    def due(self, now: float, at: str) -> tuple[datetime, float] | None:
        """The day a report set for this time of day is about (its midnight), and where that day's figures end.
        None while today's time has not come."""
        hour, minute = (int(part) for part in at.split(":"))
        local = self.local(now)
        midnight = local.replace(hour=0, minute=0, second=0, microsecond=0)
        if hour >= 12:
            return (midnight, now + 1) if (local.hour, local.minute) >= (hour, minute) else None
        if now < midnight.replace(hour=hour, minute=minute).timestamp() or now < midnight.timestamp() + SETTLE:
            return None
        return midnight - timedelta(days=1), midnight.timestamp()

    def check_reports(self, state: dict, now: float, memory: dict) -> list[int]:
        ids = []
        sent = memory.setdefault("reports", {})
        for user in self.users.list():
            prefs = self.store.extra(user["id"])
            mine = sent.setdefault(user["id"], {})
            # "daily" and "week" remember the last day reported on (not the day it was sent).
            due = self.due(now, prefs["report_time"]) if prefs.get("daily_report") else None
            if due and due[0].weekday() < 5 and mine.get("daily") != due[0].strftime("%Y-%m-%d"):
                day, until = due
                mine["daily"] = day.strftime("%Y-%m-%d")
                # Monday's report includes the weekend (Sunday evening's open).
                since = day.timestamp() - (2 * 86400 if day.weekday() == 0 else 0)
                accounts = self.summary(state, user, since, until)
                if any(a["trades"] or a["open"] or a.get("cash") for a in accounts.values()):
                    data = {"user": user["id"], "period": "day", "label": day.strftime("%a %b %d").replace(" 0", " "), "accounts": accounts}
                    ids.append(self.store.add("report", None, data, ts=now))
            due = self.due(now, prefs["weekly_time"]) if prefs.get("weekly_report") else None
            if due and due[0].weekday() == 4 and mine.get("week") != due[0].strftime("%Y-%m-%d"):
                day, until = due
                mine["week"] = day.strftime("%Y-%m-%d")
                since = self.week_start(day.timestamp()) - 2 * 86400  # from Sunday's open
                accounts = self.summary(state, user, since, until)
                if any(a["trades"] or a["open"] or a.get("cash") for a in accounts.values()):
                    start = self.local(self.week_start(day.timestamp()))
                    data = {"user": user["id"], "period": "week", "label": "Week of " + start.strftime("%b %d").replace(" 0", " "), "accounts": accounts}
                    ids.append(self.store.add("report", None, data, ts=now))
        return ids

    # --- news -------------------------------------------------------------------------------------
    def check_news(self, now: float, memory: dict) -> list[int]:
        ids = []
        wanted = [(user, self.store.extra(user["id"])) for user in self.users.list()]
        wanted = [(user, prefs) for user, prefs in wanted if prefs.get("news_alert")]
        if not wanted or self.news_feed is None:
            return ids
        try:
            calendar = self.news_feed.calendar()
        except Exception as error:  # noqa: BLE001 - no news, no heads-up
            log.warning("news calendar: %s", error)
            return ids
        sent = memory.setdefault("news", {})
        for user, prefs in wanted:
            mine = sent.setdefault(user["id"], {})
            for key, when in list(mine.items()):
                if now - float(when) > NEWS_KEEP:
                    del mine[key]
            minutes = int(prefs.get("news_minutes") or 15)
            currencies = set(prefs.get("news_currencies") or ["USD"])
            for event in calendar:
                if event.get("impact") != "High" or event.get("all_day") or event.get("currency") not in currencies:
                    continue
                left = float(event.get("time") or 0) - now
                if not 0 < left <= minutes * 60 or event["id"] in mine:
                    continue
                mine[event["id"]] = event["time"]
                data = {
                    "user": user["id"],
                    "minutes": max(1, math.ceil(left / 60 - 1e-9)),
                    "time": event["time"],
                    "currency": event.get("currency"),
                    "title": event.get("title"),
                    "impact": event.get("impact"),
                    "forecast": event.get("forecast") or "",
                    "previous": event.get("previous") or "",
                }
                ids.append(self.store.add("news", None, data, ts=now))
        return ids

    # --- the loop ---------------------------------------------------------------------------------
    def check(self) -> list[int]:
        with self._lock:
            now = self.clock()
            memory = self._load()
            before = json.dumps(memory, sort_keys=True)
            state = self.state_fn()
            ids = []
            for step in (lambda: self.check_risk(state, now, memory), lambda: self.check_reports(state, now, memory), lambda: self.check_news(now, memory)):
                try:
                    ids += step()
                except Exception:  # noqa: BLE001 - one failing kind must not stop the others
                    log.exception("alert check failed")
            if json.dumps(memory, sort_keys=True) != before:
                self._save(memory)
        for note_id in ids:
            try:
                self.push(note_id)
            except Exception:  # noqa: BLE001
                log.exception("could not send alert %s", note_id)
        return ids

    def _loop(self) -> None:
        self._stop.wait(20)
        while not self._stop.is_set():
            try:
                self.check()
            except Exception:  # noqa: BLE001
                log.exception("alerts check failed")
            self._stop.wait(CHECK_EVERY)

    def start(self) -> None:
        threading.Thread(target=self._loop, name="journal-alerts", daemon=True).start()

    def stop(self) -> None:
        self._stop.set()
