"""Friday close-out: before the weekend, tidy the accounts.

At the time you choose on Friday (New York time, default 4:40 PM - ten minutes before the weekend pause closes
the terminals), for every trading account:
  1. every pending order is deleted;
  2. every open position that is in profit (profit + swap) is closed;
  3. positions in a loss are left open and listed for your approval - close them from the Journal, or keep them.

From 4:45 PM until the terminals close at 4:50 PM, every pending order placed since then is deleted too (bots may
add new ones after the close-out).

Terminals in a folder with "demo" in its name are left alone.

Off until you switch it on in Settings. Each run is reported in the bell, by Telegram/ntfy if you use them, and
in data/logs/friday.log.
"""

from __future__ import annotations

import json
import logging
import re
import secrets
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

from app.book import demo_folder
from app.trading import COMMAND_MAX_AGE

log = logging.getLogger("journal.friday")
CHECK_EVERY = 20
RESULT_WAIT = 45  # seconds to wait for a worker to run a command
LATEST_START = (17, 0)  # if the Journal wasn't running at the chosen time, still run until 5:00 PM New York
SWEEP_FROM, SWEEP_UNTIL = (16, 45), (16, 50)  # New York: pending orders are deleted again until the terminals close
TIME = re.compile(r"^([01]?\d|2[0-3]):([0-5]\d)$")


# --- New York time without a time-zone database (Windows Python often has none) ---------------
def _nth_sunday(year: int, month: int, nth: int) -> int:
    first = datetime(year, month, 1).weekday()  # Monday = 0
    return 1 + (6 - first) % 7 + (nth - 1) * 7


def ny_now(now: float | None = None) -> datetime:
    utc = datetime.fromtimestamp(time.time() if now is None else now, timezone.utc)
    year = utc.year
    dst_start = datetime(year, 3, _nth_sunday(year, 3, 2), 7, tzinfo=timezone.utc)  # 2:00 AM EST
    dst_end = datetime(year, 11, _nth_sunday(year, 11, 1), 6, tzinfo=timezone.utc)  # 2:00 AM EDT
    offset = -4 if dst_start <= utc < dst_end else -5
    return (utc + timedelta(hours=offset)).replace(tzinfo=None)


class FridayCloseout:
    def __init__(self, data_dir: Path, snapshots_fn, notes_store, watcher, clock=time.time, wait=RESULT_WAIT):
        self.data_dir = data_dir
        self.config_path = data_dir / "friday.json"
        self.state_path = data_dir / "friday-state.json"
        self.log_path = data_dir / "logs" / "friday.log"
        self.snapshots_fn = snapshots_fn
        self.notes = notes_store
        self.watcher = watcher
        self.clock = clock
        self.wait = wait
        self._lock = threading.Lock()
        self._sweep_warned = None
        self._stop = threading.Event()

    # --- settings and state --------------------------------------------------------------------
    def _read(self, path: Path, default: dict) -> dict:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else dict(default)
        except (OSError, ValueError):
            return dict(default)

    def _save(self, path: Path, data: dict) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        temp = path.with_suffix(".tmp")
        temp.write_text(json.dumps(data, indent=1), encoding="utf-8")
        temp.replace(path)

    def config(self) -> dict:
        data = self._read(self.config_path, {})
        return {"enabled": bool(data.get("enabled", False)), "time": data.get("time") or "16:40"}

    def set_config(self, enabled=None, at=None) -> dict:
        current = self.config()
        if enabled is not None:
            current["enabled"] = bool(enabled)
        if at is not None:
            match = TIME.match(str(at).strip())
            if not match:
                raise ValueError("Use a time like 16:40")
            hour, minute = int(match.group(1)), int(match.group(2))
            if not (12 <= hour < 17):
                raise ValueError("Pick a time between 12:00 and 16:59 New York time, before the market closes")
            current["time"] = f"{hour:02d}:{minute:02d}"
        self._save(self.config_path, current)
        return self.status()

    def state(self) -> dict:
        return self._read(self.state_path, {"last_run": None, "report": None, "pending": []})

    def status(self) -> dict:
        state = self.state()
        return {**self.config(), "last_run": state.get("last_run"), "report": state.get("report"), "pending": state.get("pending") or []}

    def _log(self, text: str) -> None:
        try:
            self.log_path.parent.mkdir(parents=True, exist_ok=True)
            with open(self.log_path, "a", encoding="utf-8") as handle:
                handle.write(f"{datetime.now():%Y-%m-%d %H:%M:%S}  {text}\n")
        except OSError:
            pass

    # --- talking to the workers ----------------------------------------------------------------
    def terminals(self) -> dict[int, str]:
        """One connected terminal per account (two terminals logged into the same account act once)."""
        chosen: dict[int, str] = {}
        for terminal_id, snap in sorted(self.snapshots_fn().items()):
            if demo_folder(snap.get("label")):
                continue  # the label is the terminal's folder name
            account = snap.get("account") or {}
            fresh = self.clock() - float(snap.get("updated_at") or 0) < 30
            if snap.get("connected") and fresh and account.get("login") and int(account["login"]) not in chosen:
                chosen[int(account["login"])] = terminal_id
        return chosen

    def send(self, terminal_id: str, action: str, **extra) -> dict:
        folder = self.data_dir / "commands" / terminal_id
        folder.mkdir(parents=True, exist_ok=True)
        command_id = f"{int(self.clock())}-{secrets.token_hex(3)}"
        command = {"id": command_id, "action": action, "created": self.clock(), **extra}
        path = folder / f"{command_id}.json"
        temp = path.with_suffix(".tmp")
        temp.write_text(json.dumps(command), encoding="utf-8")
        temp.replace(path)
        result_path = path.with_suffix(".result")
        deadline = time.monotonic() + self.wait
        while time.monotonic() < deadline:
            if result_path.exists():
                try:
                    result = json.loads(result_path.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    time.sleep(0.3)
                    continue
                try:
                    result_path.unlink()
                except OSError:
                    pass
                return result
            time.sleep(0.5)
        try:
            path.unlink()  # never run it later, when the moment has passed
        except OSError:
            pass
        return {"ok": False, "error": "MetaTrader didn't answer in time", "items": []}

    # --- the close-out -------------------------------------------------------------------------
    def due(self, now: float | None = None) -> bool:
        config = self.config()
        if not config["enabled"]:
            return False
        ny = ny_now(now)
        if ny.weekday() != 4:  # Friday
            return False
        hour, minute = (int(part) for part in config["time"].split(":"))
        start = ny.replace(hour=hour, minute=minute, second=0, microsecond=0)
        latest = ny.replace(hour=LATEST_START[0], minute=LATEST_START[1], second=0, microsecond=0)
        return start <= ny < latest and self.state().get("last_run") != ny.strftime("%Y-%m-%d")

    def sweep_due(self, now: float | None = None) -> bool:
        ny = ny_now(now)
        return self.config()["enabled"] and ny.weekday() == 4 and SWEEP_FROM <= (ny.hour, ny.minute) < SWEEP_UNTIL

    def sweep(self) -> dict:
        """Delete every pending order on every account. Runs on each pass until the terminals close."""
        with self._lock:
            removed, errors = 0, []
            for login, terminal_id in sorted(self.terminals().items()):
                result = self.send(terminal_id, "remove_orders")
                if result.get("error"):
                    errors.append(f"{login}: {result['error']}")
                for item in result.get("items") or []:
                    if item.get("ok"):
                        removed += 1
                    else:
                        errors.append(f"{login}: {item.get('symbol', '')} #{item.get('ticket')}: {item.get('error')}")
            if removed or errors:
                self._log(f"Pending-order check: {removed} orders deleted" + (f"; problems: {'; '.join(errors)}" if errors else ""))
            today = ny_now(self.clock()).strftime("%Y-%m-%d")
            if errors and self._sweep_warned != today:  # tell you once, while there is still time to delete them
                self._sweep_warned = today
                self._announce({"removed": removed, "errors": errors}, [], sweep=True)
            return {"removed": removed, "errors": errors}

    def run(self, manual: bool = False) -> dict:
        with self._lock:
            ny = ny_now(self.clock())
            terminals = self.terminals()
            report = {"at": self.clock(), "manual": manual, "accounts": [], "removed": 0, "closed": 0, "closed_net": 0.0, "errors": []}
            pending: list[dict] = []
            for login, terminal_id in sorted(terminals.items()):
                row = {"login": login, "removed": [], "closed": [], "errors": []}
                orders = self.send(terminal_id, "remove_orders")
                closes = self.send(terminal_id, "close_profitable")
                for result, key in ((orders, "removed"), (closes, "closed")):
                    if result.get("error"):
                        row["errors"].append(result["error"])
                    for item in result.get("items") or []:
                        (row[key] if item.get("ok") else row["errors"]).append(
                            item if item.get("ok") else f"{item.get('symbol', '')} #{item.get('ticket')}: {item.get('error')}"
                        )
                # What is still open now is in a loss: it waits for you.
                for position in self._open_positions(terminal_id):
                    pending.append({"login": login, "terminal": terminal_id, **position})
                report["removed"] += len(row["removed"])
                report["closed"] += len(row["closed"])
                report["closed_net"] = round(report["closed_net"] + sum(i.get("profit") or 0 for i in row["closed"]), 2)
                report["errors"] += [f"{login}: {error}" for error in row["errors"]]
                report["accounts"].append(row)
            if not terminals:
                report["errors"].append("No MetaTrader terminal was connected")
            state = {"last_run": ny.strftime("%Y-%m-%d"), "report": report, "pending": pending}
            self._save(self.state_path, state)
            self._log(
                f"{'Manual' if manual else 'Friday'} close-out: {report['removed']} orders deleted, {report['closed']} closed "
                f"({report['closed_net']:+.2f}), {len(pending)} waiting for approval"
                + (f"; problems: {'; '.join(report['errors'])}" if report["errors"] else "")
            )
            self._announce(report, pending)
            return self.status()

    def _open_positions(self, terminal_id: str) -> list[dict]:
        time.sleep(2.5 if self.wait >= 5 else 0)  # let the worker write a snapshot taken after the closes
        snap = self.snapshots_fn().get(terminal_id) or {}
        out = []
        for position in snap.get("positions") or []:
            out.append({
                "ticket": int(position.get("ticket") or 0),
                "position_id": int(position.get("identifier") or position.get("ticket") or 0),
                "symbol": position.get("symbol"),
                "side": "long" if int(position.get("type") or 0) == 0 else "short",
                "volume": position.get("volume"),
                "profit": round(float(position.get("profit") or 0) + float(position.get("swap") or 0), 2),
            })
        return [p for p in out if p["ticket"] and p["profit"] <= 0]

    def _announce(self, report: dict, pending: list[dict], **extra) -> None:
        try:
            note_id = self.notes.add("friday", None, {"report": report, "pending": len(pending), "currency": "USD", **extra})
            if self.watcher is not None:
                self.watcher.push(note_id)
        except Exception:  # noqa: BLE001
            log.exception("could not announce the close-out")

    # --- your decisions on losing positions ----------------------------------------------------
    def close_pending(self, user_allowed, tickets: list[int] | None = None) -> dict:
        """Close positions waiting for approval (all, or the given tickets) that this user may manage."""
        with self._lock:
            state = self.state()
            pending = state.get("pending") or []
            chosen = [p for p in pending if (tickets is None or p["ticket"] in tickets) and user_allowed(p["login"])]
            if not chosen:
                raise ValueError("Nothing to close")
            by_login: dict[int, list[dict]] = {}
            for item in chosen:
                by_login.setdefault(item["login"], []).append(item)
            terminals = self.terminals()
            results = []
            for login, items in by_login.items():
                terminal_id = terminals.get(login)
                if not terminal_id:
                    results += [{"ticket": i["ticket"], "symbol": i["symbol"], "ok": False, "error": "MetaTrader is closed for this account"} for i in items]
                    continue
                result = self.send(terminal_id, "close_positions", tickets=[i["ticket"] for i in items])
                results += result.get("items") or [{"ticket": i["ticket"], "symbol": i["symbol"], "ok": False, "error": result.get("error")} for i in items]
            done = {r["ticket"] for r in results if r.get("ok") or r.get("error") == "Already closed"}
            state["pending"] = [p for p in pending if p["ticket"] not in done]
            self._save(self.state_path, state)
            for r in results:
                self._log(f"Approved close {r.get('symbol', '')} #{r['ticket']}: {'closed ' + format(r.get('profit') or 0, '+.2f') if r.get('ok') else r.get('error')}")
            return {"results": results, **self.status()}

    def keep_pending(self, user_allowed, tickets: list[int] | None = None) -> dict:
        with self._lock:
            state = self.state()
            pending = state.get("pending") or []
            kept = [p for p in pending if (tickets is None or p["ticket"] in tickets) and user_allowed(p["login"])]
            state["pending"] = [p for p in pending if p not in kept]
            self._save(self.state_path, state)
            for p in kept:
                self._log(f"Kept open over the weekend: {p['symbol']} #{p['ticket']} ({p['profit']:+.2f})")
            return self.status()

    # --- background ----------------------------------------------------------------------------
    def _loop(self) -> None:
        self._stop.wait(15)
        while not self._stop.is_set():
            try:
                if self.due():
                    self.run()
                elif self.sweep_due():
                    self.sweep()
                elif ny_now(self.clock()).weekday() in (5, 6, 0) and self.state().get("pending"):
                    # The weekend is over or the terminals are closed: old approvals no longer apply.
                    if ny_now(self.clock()).weekday() == 0:
                        state = self.state()
                        state["pending"] = []
                        self._save(self.state_path, state)
            except Exception:  # noqa: BLE001
                log.exception("Friday close-out failed")
            self._stop.wait(CHECK_EVERY)

    def start(self) -> None:
        threading.Thread(target=self._loop, name="journal-friday", daemon=True).start()


assert COMMAND_MAX_AGE >= RESULT_WAIT
