"""Notifications: a message each time a closed trade changes the balance.

A background thread looks at the journal state every few seconds. Trades that closed since the last look become
notifications (several closing together on one account become one). They are kept in SQLite for the bell in the
page, and - for users who switched it on - also sent as phone push messages through ntfy (https://ntfy.sh).
"""

from __future__ import annotations

import json
import logging
import re
import secrets
import sqlite3
import threading
import time
import urllib.error
import urllib.request

from app import tls
from pathlib import Path

from app.auth import allowed

log = logging.getLogger("journal.notify")

CHECK_EVERY = 5  # seconds
RECENT = 6 * 3600  # a newly seen closed trade is only announced if it closed within this window
KEEP = 500  # notifications kept
NTFY_SERVER = "https://ntfy.sh"
TELEGRAM_API = "https://api.telegram.org"
TELEGRAM_TOKEN = re.compile(r"^\d{5,12}:[A-Za-z0-9_-]{30,64}$")
# More kinds of message, each switched on or off per user (Settings > Notifications).
EXTRA_DEFAULTS = {
    "risk": True,  # risk limit warnings (limits are set per account in Settings > Risk alerts)
    "daily_report": False,  # end-of-day summary, Monday to Friday
    "weekly_report": False,  # week summary, Fridays
    "report_time": "18:00",  # local time on this PC
    "news_alert": False,  # heads-up before high-impact releases
    "news_minutes": 15,
    "news_currencies": ["USD"],
}
NEWS_CURRENCIES = ("USD", "EUR", "GBP", "JPY", "CNY", "CAD", "AUD", "NZD", "CHF")
TIME_TEXT = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")


def money(value: float, currency: str) -> str:
    sign = "+" if value > 0 else "-" if value < 0 else ""
    amount = f"{abs(value):,.2f}"
    return f"{sign}${amount}" if currency in ("USD", "") else f"{sign}{amount} {currency}"


def balance_text(value: float, currency: str) -> str:
    return f"${value:,.2f}" if currency in ("USD", "") else f"{value:,.2f} {currency}"


class NotifyStore:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(path, check_same_thread=False)
        self._conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS notifications (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts REAL NOT NULL,
                kind TEXT NOT NULL,
                login INTEGER,
                data TEXT NOT NULL DEFAULT '{}'
            );
            CREATE TABLE IF NOT EXISTS notify_telegram (
                user_id TEXT PRIMARY KEY,
                enabled INTEGER NOT NULL DEFAULT 0,
                token TEXT NOT NULL DEFAULT '',
                bot TEXT NOT NULL DEFAULT '',
                chat_id TEXT NOT NULL DEFAULT '',
                chat_name TEXT NOT NULL DEFAULT ''
            );
            CREATE TABLE IF NOT EXISTS notify_prefs (
                user_id TEXT PRIMARY KEY,
                seen_id INTEGER NOT NULL DEFAULT 0,
                closed INTEGER NOT NULL DEFAULT 1,
                ntfy INTEGER NOT NULL DEFAULT 0,
                topic TEXT NOT NULL DEFAULT '',
                server TEXT NOT NULL DEFAULT ''
            );
            CREATE TABLE IF NOT EXISTS notify_extra (
                user_id TEXT PRIMARY KEY,
                data TEXT NOT NULL DEFAULT '{}'
            );
            """
        )
        self._conn.commit()

    # --- notifications -------------------------------------------------------------------------
    def add(self, kind: str, login: int | None, data: dict, ts: float | None = None) -> int:
        with self._lock:
            cursor = self._conn.execute(
                "INSERT INTO notifications (ts, kind, login, data) VALUES (?, ?, ?, ?)",
                (ts or time.time(), kind, login, json.dumps(data)),
            )
            self._conn.execute(
                "DELETE FROM notifications WHERE id <= (SELECT MAX(id) FROM notifications) - ?", (KEEP,)
            )
            self._conn.commit()
            return int(cursor.lastrowid)

    def update_data(self, note_id: int, data: dict) -> None:
        with self._lock:
            self._conn.execute("UPDATE notifications SET data = ? WHERE id = ?", (json.dumps(data), note_id))
            self._conn.commit()

    def _rows(self, where: str = "", args: tuple = (), limit: int = 60) -> list[dict]:
        with self._lock:
            rows = self._conn.execute(
                f"SELECT id, ts, kind, login, data FROM notifications {where} ORDER BY id DESC LIMIT ?",
                (*args, limit),
            ).fetchall()
        return [
            {"id": row[0], "ts": row[1], "kind": row[2], "login": row[3], "data": json.loads(row[4] or "{}")}
            for row in rows
        ]

    def for_user(self, user: dict, limit: int = 60) -> list[dict]:
        prefs = self.prefs(user["id"])
        rows = [row for row in self._rows(limit=KEEP) if visible(row, user, prefs)]
        return [render(row, user) for row in rows[:limit]]

    def latest_id(self) -> int:
        with self._lock:
            row = self._conn.execute("SELECT MAX(id) FROM notifications").fetchone()
        return int(row[0] or 0)

    # --- per-user preferences ------------------------------------------------------------------
    def prefs(self, user_id: str) -> dict:
        with self._lock:
            row = self._conn.execute(
                "SELECT seen_id, closed, ntfy, topic, server FROM notify_prefs WHERE user_id = ?", (user_id,)
            ).fetchone()
            if row is None:
                # A new user starts with everything so far already read.
                latest = self._conn.execute("SELECT MAX(id) FROM notifications").fetchone()[0] or 0
                row = (int(latest), 1, 0, "", "")
                self._conn.execute(
                    "INSERT INTO notify_prefs (user_id, seen_id, closed, ntfy, topic, server) VALUES (?, ?, ?, ?, ?, ?)",
                    (user_id, *row),
                )
                self._conn.commit()
        return {
            "seen_id": int(row[0]),
            "closed": bool(row[1]),
            "ntfy": bool(row[2]),
            "topic": row[3],
            "server": row[4] or NTFY_SERVER,
            **self.extra(user_id),
        }

    def extra(self, user_id: str) -> dict:
        with self._lock:
            row = self._conn.execute("SELECT data FROM notify_extra WHERE user_id = ?", (user_id,)).fetchone()
        try:
            saved = json.loads(row[0]) if row else {}
        except ValueError:
            saved = {}
        out = json.loads(json.dumps(EXTRA_DEFAULTS))
        for key in out:
            if key in saved:
                out[key] = saved[key]
        return out

    def set_extra(self, user_id: str, values: dict) -> dict:
        current = self.extra(user_id)
        for key in ("risk", "daily_report", "weekly_report", "news_alert"):
            if values.get(key) is not None:
                current[key] = bool(values[key])
        if values.get("report_time") is not None:
            text = str(values["report_time"]).strip()
            if not TIME_TEXT.match(text):
                raise ValueError("The report time must look like 18:00")
            current["report_time"] = text
        if values.get("news_minutes") is not None:
            minutes = int(values["news_minutes"])
            if not 1 <= minutes <= 120:
                raise ValueError("The news heads-up must be 1 to 120 minutes before")
            current["news_minutes"] = minutes
        if values.get("news_currencies") is not None:
            picked = [str(c).upper() for c in values["news_currencies"] if str(c).upper() in NEWS_CURRENCIES]
            current["news_currencies"] = sorted(set(picked), key=NEWS_CURRENCIES.index) or ["USD"]
        with self._lock:
            self._conn.execute(
                "INSERT INTO notify_extra (user_id, data) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET data = excluded.data",
                (user_id, json.dumps(current)),
            )
            self._conn.commit()
        return current

    def set_prefs(self, user_id: str, values: dict) -> dict:
        self.set_extra(user_id, values)  # checks its values before anything is saved
        current = self.prefs(user_id)
        for key in ("closed", "ntfy"):
            if values.get(key) is not None:
                current[key] = bool(values[key])
        if values.get("server") is not None:
            server = str(values["server"]).strip().rstrip("/") or NTFY_SERVER
            if not server.startswith(("https://", "http://")) or len(server) > 200:
                raise ValueError("The ntfy server must be a web address")
            current["server"] = server
        if values.get("new_topic") or (current["ntfy"] and not current["topic"]):
            current["topic"] = "journal-" + secrets.token_urlsafe(12).replace("_", "x").replace("-", "x").lower()
        with self._lock:
            self._conn.execute(
                "UPDATE notify_prefs SET closed = ?, ntfy = ?, topic = ?, server = ? WHERE user_id = ?",
                (int(current["closed"]), int(current["ntfy"]), current["topic"], current["server"], user_id),
            )
            self._conn.commit()
        return current

    # --- Telegram (the bot token is a secret: it never leaves the server) -------------------------
    def telegram(self, user_id: str, secret: bool = False) -> dict:
        with self._lock:
            row = self._conn.execute(
                "SELECT enabled, token, bot, chat_id, chat_name FROM notify_telegram WHERE user_id = ?", (user_id,)
            ).fetchone()
        enabled, token, bot, chat_id, chat_name = row or (0, "", "", "", "")
        result = {"enabled": bool(enabled), "has_token": bool(token), "bot": bot, "chat": bool(chat_id), "chat_name": chat_name}
        if secret:
            result.update(token=token, chat_id=chat_id)
        return result

    def set_telegram(self, user_id: str, **values) -> dict:
        current = self.telegram(user_id, secret=True)
        current.update({key: value for key, value in values.items() if value is not None})
        with self._lock:
            self._conn.execute(
                "INSERT INTO notify_telegram (user_id, enabled, token, bot, chat_id, chat_name) VALUES (?, ?, ?, ?, ?, ?) "
                "ON CONFLICT(user_id) DO UPDATE SET enabled = excluded.enabled, token = excluded.token, bot = excluded.bot, "
                "chat_id = excluded.chat_id, chat_name = excluded.chat_name",
                (user_id, int(bool(current["enabled"])), current["token"], current["bot"], str(current["chat_id"]), current["chat_name"]),
            )
            self._conn.commit()
        return self.telegram(user_id)

    def mark_seen(self, user_id: str, seen_id: int) -> None:
        self.prefs(user_id)
        with self._lock:
            self._conn.execute(
                "UPDATE notify_prefs SET seen_id = MAX(seen_id, ?) WHERE user_id = ?", (int(seen_id), user_id)
            )
            self._conn.commit()

    def summary(self, user: dict) -> dict:
        prefs = self.prefs(user["id"])
        rows = [row for row in self._rows("WHERE id > ?", (prefs["seen_id"],), limit=KEEP) if visible(row, user, prefs)]
        return {"unread": len(rows), "latest": self.latest_id(), "seen": prefs["seen_id"]}


def visible(row: dict, user: dict, prefs: dict) -> bool:
    """Is this notification for this user? (their accounts, addressed to them, and a kind they want)"""
    if row["login"] is not None and not allowed(user, row["login"]):
        return False
    target = (row.get("data") or {}).get("user")
    if target and target != user["id"]:
        return False
    if row["kind"] == "closed" and not prefs.get("closed", True):
        return False
    if row["kind"] == "risk" and not prefs.get("risk", True):
        return False
    return True


def _clock(ts: float) -> str:
    """9:30 AM, in this PC's time zone."""
    from datetime import datetime

    return datetime.fromtimestamp(ts).strftime("%I:%M %p").lstrip("0")


def _render_risk(data: dict) -> tuple[str, str]:
    currency = data.get("currency") or "USD"
    who = data.get("name") or str(data.get("login") or "")
    hit = int(data.get("level") or 0) >= 2
    if data.get("what") == "drawdown":
        dd, limit = float(data.get("value") or 0), float(data.get("limit") or 0)
        title = f"{'Drawdown limit hit' if hit else 'Drawdown warning'} on {who}: {dd:.1f}% (limit {limit:g}%)"
        body = f"Open trades {money(float(data.get('floating') or 0), currency)} · Balance {balance_text(float(data.get('balance') or 0), currency)}"
    else:
        today, limit = float(data.get("value") or 0), float(data.get("limit") or 0)
        title = f"{'Daily loss limit hit' if hit else 'Daily loss warning'} on {who}: {money(today, currency)} of {money(-limit, currency)}"
        body = (
            f"Closed today {money(float(data.get('closed') or 0), currency)}, open trades {money(float(data.get('floating') or 0), currency)}"
            f" · Balance {balance_text(float(data.get('balance') or 0), currency)}"
        )
    return title, body


def _render_report(data: dict, user: dict) -> tuple[str, str]:
    accounts = [a for login, a in (data.get("accounts") or {}).items() if allowed(user, login)]
    label = data.get("label") or ""
    kind = "Weekly report" if data.get("period") == "week" else "Daily report"
    currencies = sorted({a.get("currency") or "USD" for a in accounts}) or ["USD"]
    totals = []
    for currency in currencies:
        mine = [a for a in accounts if (a.get("currency") or "USD") == currency]
        totals.append(money(round(sum(float(a.get("net") or 0) for a in mine), 2), currency))
    title = f"{kind} · {label}: {', '.join(totals)}"
    count = sum(int(a.get("trades") or 0) for a in accounts)
    wins = sum(int(a.get("wins") or 0) for a in accounts)
    lines = [f"{count} trade{'s' if count != 1 else ''} closed" + (f" · {wins} won ({wins / count * 100:.0f}%)" if count else "")]
    best = max((a["best"] for a in accounts if a.get("best")), key=lambda t: t["net"], default=None)
    worst = min((a["worst"] for a in accounts if a.get("worst")), key=lambda t: t["net"], default=None)
    cur = currencies[0]
    if best and best["net"] > 0:
        lines.append(f"Best {best['symbol']} {money(best['net'], cur)}" + (f" · Worst {worst['symbol']} {money(worst['net'], cur)}" if worst and worst["net"] < 0 else ""))
    elif worst and worst["net"] < 0:
        lines.append(f"Worst {worst['symbol']} {money(worst['net'], cur)}")
    bots = sum(float(a.get("bots") or 0) for a in accounts)
    manual = sum(float(a.get("manual") or 0) for a in accounts)
    if any(a.get("manual_trades") for a in accounts) and any(a.get("bot_trades") for a in accounts):
        lines.append(f"Bots {money(round(bots, 2), cur)} · Manual {money(round(manual, 2), cur)}")
    if len(accounts) > 1:
        for a in sorted(accounts, key=lambda a: str(a.get("login"))):
            lines.append(f"{a.get('login')}{' ' + a['name'] if a.get('name') else ''}: {money(float(a.get('net') or 0), a.get('currency') or 'USD')} ({int(a.get('trades') or 0)} trades)")
    open_count = sum(int(a.get("open") or 0) for a in accounts)
    if open_count:
        floating = round(sum(float(a.get("floating") or 0) for a in accounts), 2)
        lines.append(f"Open: {open_count} trade{'s' if open_count != 1 else ''}, {money(floating, cur)} floating")
    for currency in currencies:
        balance = sum(float(a.get("balance") or 0) for a in accounts if (a.get("currency") or "USD") == currency)
        lines.append(f"{'Total balance' if len(accounts) > 1 else 'Balance'} {balance_text(balance, currency)}")
    return title, "\n".join(lines)


def _render_news(data: dict) -> tuple[str, str]:
    minutes = int(data.get("minutes") or 0)
    title = f"In {minutes} min: {data.get('currency') or ''} {data.get('title') or 'news'}".replace("  ", " ")
    parts = [f"{data.get('impact') or 'High'} impact", f"at {_clock(float(data.get('time') or 0))}"]
    if data.get("forecast"):
        parts.append(f"Forecast {data['forecast']}")
    if data.get("previous"):
        parts.append(f"Previous {data['previous']}")
    return title, " · ".join(parts)


def render(row: dict, user: dict) -> dict:
    """Title and text of a notification, with the balance of the accounts this user can see."""
    data = row["data"]
    currency = data.get("currency") or "USD"
    title = body = ""
    if row["kind"] == "closed":
        trades = data.get("trades") or []
        net = float(data.get("net") or 0)
        if len(trades) == 1:
            title = f"{trades[0].get('symbol') or 'Trade'} closed {money(net, currency)}"
        else:
            symbols = sorted({t.get("symbol") or "?" for t in trades})
            title = f"{len(trades)} trades closed {money(net, currency)}"
            if len(symbols) <= 3:
                title += f" · {', '.join(symbols)}"
        if data.get("demo"):
            title = f"Demo: {title}"
        balances = data.get("balances") or {}
        mine = [
            float(item.get("balance") or 0)
            for login, item in balances.items()
            if allowed(user, login) and (item.get("currency") or "USD") == currency
        ]
        word = "Total balance" if len(mine) > 1 else "Balance"
        if data.get("demo"):
            word = f"Demo {word.lower()}"
        body = f"{word} {balance_text(sum(mine), currency)}"
    elif row["kind"] == "friday" and data.get("sweep"):
        title = "Pending orders may still be open"
        body = "The 4:45 PM check had problems: " + "; ".join((data.get("report") or {}).get("errors", [])[:3])
    elif row["kind"] == "friday":
        report = data.get("report") or {}
        parts = [f"{report.get('removed', 0)} pending order{'s' if report.get('removed', 0) != 1 else ''} deleted"]
        if report.get("closed"):
            parts.append(f"{report['closed']} trade{'s' if report['closed'] != 1 else ''} closed {money(float(report.get('closed_net') or 0), currency)}")
        title = "Friday close-out: " + ", ".join(parts)
        waiting = int(data.get("pending") or 0)
        lines = []
        if waiting:
            lines.append(f"{waiting} losing trade{'s' if waiting != 1 else ''} need{'s' if waiting == 1 else ''} your OK in the Journal (Dashboard)")
        else:
            lines.append("No losing trades left open")
        if report.get("errors"):
            lines.append("Problems: " + "; ".join(report["errors"][:3]))
        body = ". ".join(lines)
    elif row["kind"] == "test":
        title, body = "Test notification", "Notifications from the Journal are working."
    elif row["kind"] == "risk":
        title, body = _render_risk(data)
    elif row["kind"] == "report":
        title, body = _render_report(data, user)
    elif row["kind"] == "news":
        title, body = _render_news(data)
    return {
        "id": row["id"],
        "ts": row["ts"],
        "kind": row["kind"],
        "login": row["login"],
        "title": title,
        "body": body,
        "trades": [t.get("key") for t in data.get("trades") or []],
        "net": data.get("net"),
    }


def send_ntfy(server: str, topic: str, title: str, body: str, tags: list[str], timeout: float = 10.0) -> None:
    payload = json.dumps({"topic": topic, "title": title, "message": body, "tags": tags}).encode()
    request = urllib.request.Request(
        server.rstrip("/") + "/", data=payload, headers={"Content-Type": "application/json"}, method="POST"
    )
    with urllib.request.urlopen(request, timeout=timeout, context=tls.context()) as response:
        response.read()


def telegram_call(token: str, method: str, payload: dict | None = None, timeout: float = 15.0) -> dict:
    request = urllib.request.Request(
        f"{TELEGRAM_API}/bot{token}/{method}",
        data=json.dumps(payload or {}).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout, context=tls.context()) as response:
            data = json.loads(response.read().decode() or "{}")
    except urllib.error.HTTPError as error:  # Telegram explains itself in the body
        try:
            data = json.loads(error.read().decode() or "{}")
        except ValueError:
            data = {}
        raise RuntimeError(data.get("description") or f"Telegram answered {error.code}") from None
    if not data.get("ok"):
        raise RuntimeError(data.get("description") or "Telegram refused the request")
    return data.get("result")


def send_telegram(token: str, chat_id: str, title: str, body: str) -> None:
    telegram_call(token, "sendMessage", {"chat_id": chat_id, "text": f"{title}\n{body}", "disable_web_page_preview": True})


def link_telegram(token: str) -> dict:
    """Check the bot token and find the chat of whoever last wrote to the bot (you, after pressing Start)."""
    me = telegram_call(token, "getMe")
    updates = telegram_call(token, "getUpdates", {"limit": 100, "allowed_updates": ["message"]}) or []
    chat = None
    for update in reversed(updates):
        message = update.get("message") or {}
        if (message.get("chat") or {}).get("type") == "private":
            chat = message["chat"]
            break
    return {"bot": me.get("username") or "", "chat": chat}


class Watcher:
    """Turns newly closed trades into notifications and pushes them."""

    def __init__(self, store: NotifyStore, users, state_fn, seen_path: Path, clock=time.time, sender=send_ntfy, telegram=send_telegram):
        self.store = store
        self.users = users
        self.state_fn = state_fn
        self.seen_path = seen_path
        self.clock = clock
        self.sender = sender
        self.telegram = telegram
        self._seen: set[str] | None = None
        self._stop = threading.Event()

    def _load_seen(self) -> set[str] | None:
        try:
            data = json.loads(self.seen_path.read_text(encoding="utf-8"))
            return set(data.get("closed") or [])
        except (OSError, ValueError, AttributeError):
            return None

    def _save_seen(self) -> None:
        try:
            self.seen_path.parent.mkdir(parents=True, exist_ok=True)
            temp = self.seen_path.with_suffix(".tmp")
            temp.write_text(json.dumps({"closed": sorted(self._seen or [])}), encoding="utf-8")
            temp.replace(self.seen_path)
        except OSError:
            log.exception("could not save notification state")

    def check(self) -> list[int]:
        """One look at the state. Returns the ids of new notifications."""
        state = self.state_fn()
        closed = [t for t in state.get("trades") or [] if t.get("status") == "closed"]
        if self._seen is None:
            self._seen = self._load_seen()
        if self._seen is None:  # first run ever: everything so far is history, not news
            self._seen = {t["key"] for t in closed}
            self._save_seen()
            return []
        self.repair(closed)
        now = self.clock()
        fresh: dict[int, list[dict]] = {}
        for trade in closed:
            if trade["key"] in self._seen:
                continue
            if not trade.get("settled", True):
                continue  # the position is gone but its closing deal (with the profit) hasn't reached the history yet
            self._seen.add(trade["key"])
            if now - float(trade.get("close_time") or 0) <= RECENT:
                fresh.setdefault(int(trade["login"]), []).append(trade)
        if not fresh and len(self._seen) <= len(closed) + 2000:
            return []
        self._save_seen()
        accounts = state.get("accounts") or []
        demo_logins = {int(a["login"]) for a in accounts if a.get("demo")}
        ids = []
        for login, trades in sorted(fresh.items()):
            trades.sort(key=lambda t: t.get("close_time") or 0)
            net = round(sum(float(t.get("net") or 0) for t in trades), 2)
            demo = login in demo_logins
            # The message ends with a total balance: live accounts add up with live ones, demo with demo.
            balances = {
                str(a["login"]): {"balance": a.get("balance"), "currency": a.get("currency") or "USD"}
                for a in accounts
                if bool(a.get("demo")) == demo
            }
            data = {
                "currency": trades[0].get("currency") or "USD",
                "net": net,
                "demo": demo,
                "balances": balances,
                "trades": [
                    {
                        "key": t["key"],
                        "symbol": t.get("symbol"),
                        "side": t.get("side"),
                        "volume": t.get("volume"),
                        "net": t.get("net"),
                        "exit": t.get("exit"),
                    }
                    for t in trades
                ],
            }
            note_id = self.store.add("closed", login, data, ts=max(float(t.get("close_time") or 0) for t in trades))
            ids.append(note_id)
            self.push(note_id)
        return ids

    def repair(self, closed: list[dict]) -> None:
        """Bring recent notifications up to date if a trade's result changed after it was announced
        (e.g. one sent before its closing deal arrived, showing only the commission)."""
        current = {t["key"]: t for t in closed if t.get("settled", True)}
        for row in self.store._rows("WHERE kind = 'closed'", limit=50):
            data = row["data"]
            changed = False
            for item in data.get("trades") or []:
                trade = current.get(item.get("key"))
                if trade and round(float(trade.get("net") or 0), 2) != round(float(item.get("net") or 0), 2):
                    item["net"], item["exit"], item["volume"] = trade.get("net"), trade.get("exit"), trade.get("volume")
                    changed = True
            if changed:
                data["net"] = round(sum(float(item.get("net") or 0) for item in data["trades"]), 2)
                self.store.update_data(row["id"], data)

    def push(self, note_id: int) -> None:
        rows = self.store._rows("WHERE id = ?", (note_id,), limit=1)
        if not rows:
            return
        row = rows[0]
        for user in self.users.list():
            prefs = self.store.prefs(user["id"])
            if not visible(row, user, prefs):
                continue
            message = render(row, user)
            if prefs["ntfy"] and prefs["topic"]:
                net = float(row["data"].get("net") or 0)
                tags = ["chart_with_upwards_trend"] if net > 0 else ["chart_with_downwards_trend"] if net < 0 else []
                tags = {"risk": ["warning"], "news": ["newspaper"], "report": ["bar_chart"]}.get(row["kind"], tags)
                threading.Thread(
                    target=self._send, args=(prefs["server"], prefs["topic"], message["title"], message["body"], tags),
                    daemon=True,
                ).start()
            tg = self.store.telegram(user["id"], secret=True)
            if tg["enabled"] and tg["token"] and tg["chat_id"]:
                threading.Thread(
                    target=self._send_telegram, args=(tg["token"], tg["chat_id"], message["title"], message["body"]),
                    daemon=True,
                ).start()

    def _send(self, server, topic, title, body, tags) -> None:
        try:
            self.sender(server, topic, title, body, tags)
        except Exception as error:  # noqa: BLE001 - a failed push must never stop the journal
            log.warning("ntfy push failed: %s", error)

    def _send_telegram(self, token, chat_id, title, body) -> None:
        try:
            self.telegram(token, chat_id, title, body)
        except Exception as error:  # noqa: BLE001
            log.warning("telegram message failed: %s", error)

    def _loop(self) -> None:
        self._stop.wait(10)
        while not self._stop.is_set():
            try:
                self.check()
            except Exception:
                log.exception("notification check failed")
            self._stop.wait(CHECK_EVERY)

    def start(self) -> None:
        threading.Thread(target=self._loop, name="journal-notify", daemon=True).start()

    def stop(self) -> None:
        self._stop.set()
