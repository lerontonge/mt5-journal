"""The kill switch: stop an account, or all of them, now.

Two options, for the accounts you confirm:
  pause  delete every pending order, then switch Algo Trading off;
  close  the same, and close every open position too.

A third one undoes the pause:
  resume  switch Algo Trading on again, only in the terminals where the kill switch switched it off. Deleted orders
          and closed positions don't come back. Those terminals are remembered in data/kill-paused.json.

It runs only when an admin confirms it on the page. Nothing here is on a timer, and a command that a terminal
doesn't pick up within START_WAIT seconds is withdrawn, so it can't run later.

MetaTrader takes the Journal's orders only while Algo Trading is on, so for each account:
  1. Algo Trading goes off in the account's other terminals, so their bots stop first;
  2. one terminal deletes and closes, then its Algo Trading goes off too. If it was off already and there is
     something to do, it goes on for those few seconds;
  3. what is left is read again. If a bot slipped something in before the button went off, step 2 is repeated.

Each run is kept in data/kill-last.json and logged in data/logs/kill.log.
"""

from __future__ import annotations

import json
import logging
import secrets
import threading
import time
from datetime import datetime
from pathlib import Path

from app.procs import terminal_running
from app.trading import close_position, remove_order

log = logging.getLogger("journal.kill")
MODES = ("pause", "close", "resume")
COMMENT = "Journal kill switch"
START_WAIT = 20  # seconds for a terminal to pick the command up; after that it is withdrawn
FINISH_WAIT = 180  # seconds for it to finish once it has started
RESUME_WAIT = 15  # the same for resume: it is quick, and it must not hold up a kill switch pressed after it
SETTLED = 5  # seconds before a snapshot can be trusted to show what a run did
FRESH = 30
ROUNDS = 3  # times Algo Trading may go back on for something a bot slipped in
PASSES = 3  # tries within one round
HOPELESS = {"10018"}  # market closed: trying again now can't help


# --- in the worker: the process attached to one terminal ------------------------------------------
def _read(mt5, name: str) -> list:
    """Orders or positions. An unreadable terminal must never look like an empty one."""
    found = getattr(mt5, name)()
    if found is None:
        error = mt5.last_error()
        if not (isinstance(error, tuple) and error and error[0] == 1):  # 1 = success: there really are none
            raise RuntimeError(f"Couldn't read the account: {error[1] if isinstance(error, tuple) and len(error) > 1 else error}")
        return []
    return list(found)


def _todo(mt5, close: bool) -> list[tuple[str, object]]:
    items = [("order", order) for order in _read(mt5, "orders_get")]
    if close:
        items += [("position", position) for position in _read(mt5, "positions_get")]
    return items


def run_kill(mt5, button, command: dict, pause=time.sleep) -> dict:
    result = {"ok": False, "error": None, "was_on": None, "paused": None, "pause_error": None, "items": [], "left": None}
    mode = command.get("mode")
    if mode not in MODES:
        return {**result, "error": f"Unknown option {mode!r}"}
    account = mt5.account_info()
    if account is None or int(account.login) != int(command["login"]) or str(account.server) != str(command["server"]):
        return {**result, "error": "This terminal is on another account now. Nothing was done here."}

    if mode == "resume":
        problem = button.set(True)
        return {**result, "ok": problem is None, "paused": False if problem is None else None, "error": problem}

    result["was_on"] = button.on()
    done: dict[tuple, dict] = {}
    try:
        if command.get("work"):
            _clear(mt5, button, mode == "close", done, pause)
    except Exception as error:  # noqa: BLE001 - whatever happened, Algo Trading still goes off below
        result["error"] = str(error)
    finally:
        result["pause_error"] = button.set(False)
        result["paused"] = result["pause_error"] is None
    if command.get("work"):
        try:
            result["left"] = _left(mt5, done, pause)
        except Exception as error:  # noqa: BLE001
            result["error"] = result["error"] or str(error)
    left = result["left"] or {"orders": [], "positions": []}
    still = {("order", t) for t in left["orders"]} | {("position", t) for t in left["positions"]}
    for key, item in done.items():
        if not item["ok"] and result["left"] is not None and key not in still:
            item["gone"] = True  # refused, but no longer there: filled, or closed by its stop meanwhile
    result["items"] = list(done.values())
    clean = not command.get("work") or (
        result["left"] is not None and not left["orders"] and not (mode == "close" and left["positions"])
    )
    result["ok"] = bool(result["paused"] and clean and not result["error"])
    return result


def _clear(mt5, button, close: bool, done: dict, pause) -> None:
    for _ in range(ROUNDS):
        if not [1 for kind, item in _todo(mt5, close) if (kind, int(item.ticket)) not in done]:
            return
        problem = button.set(True)
        if problem:
            raise RuntimeError(f"{problem}, so MetaTrader takes no orders from the Journal")
        try:
            for attempt in range(PASSES):
                if attempt:
                    pause(0.4)
                work = [(kind, item) for kind, item in _todo(mt5, close) if _worth_trying(done.get((kind, int(item.ticket))))]
                if not work:
                    break
                for kind, item in work:
                    sent = (remove_order if kind == "order" else close_position)(mt5, item, COMMENT)
                    done[(kind, int(item.ticket))] = {"kind": kind, **sent}
        finally:
            problem = button.set(False)
        if problem:
            return  # still on: run_kill tries once more and reports it
        pause(0.4)


def _worth_trying(before: dict | None) -> bool:
    return before is None or (not before["ok"] and not any(f"({code})" in str(before["error"]) for code in HOPELESS))


def _left(mt5, done: dict, pause) -> dict:
    """What is still there. MetaTrader can list something for a moment after it is gone, so look a few times."""
    for attempt in range(6):
        if attempt:
            pause(0.4)
        orders = [int(item.ticket) for item in _read(mt5, "orders_get")]
        positions = [int(item.ticket) for item in _read(mt5, "positions_get")]
        present = {("order", t) for t in orders} | {("position", t) for t in positions}
        if not any(item["ok"] and key in present for key, item in done.items()):
            break
    return {"orders": orders, "positions": positions}


# --- in the server -------------------------------------------------------------------------------
class Busy(Exception):
    pass


def account_key(login, server) -> str:
    return f"{int(login)}@{server}"


class KillSwitch:
    def __init__(self, data_dir: Path, state_fn, snapshots_fn, clock=time.time, start_wait=START_WAIT, finish_wait=FINISH_WAIT, running_fn=terminal_running):
        self.data_dir = data_dir
        self.last_path = data_dir / "kill-last.json"
        self.paused_path = data_dir / "kill-paused.json"
        self.log_path = data_dir / "logs" / "kill.log"
        self.state_fn = state_fn
        self.snapshots_fn = snapshots_fn
        self.clock = clock
        self.start_wait = start_wait
        self.finish_wait = finish_wait
        self.running_fn = running_fn
        self._lock = threading.Lock()
        self._report = self._load()
        self._paused = self._load_paused()  # terminal id -> {"key", "at"}: switched off by the kill switch

    # --- what the page shows ---------------------------------------------------------------------
    def accounts(self) -> list[dict]:
        state = self.state_fn()
        snaps = self.snapshots_fn()
        rows = []
        for account in state["accounts"]:
            key = account_key(account["login"], account["server"])
            terminals = self._terminals(key, snaps)
            resumable = {terminal_id for terminal_id, _ in self._resumable(key, terminals)}
            first = terminals[0][1] if terminals else {}
            rows.append({
                "key": key,
                "login": account["login"],
                "server": account["server"],
                "name": account["name"],
                "demo": account["demo"],
                "terminals": [{"label": snap.get("label"), "algo": snap.get("algo"), "resume": terminal_id in resumable} for terminal_id, snap in terminals],
                "positions": len(first.get("positions") or []) if terminals else None,
                "orders": first.get("orders") if terminals else None,
                "unreached": self._unreached(key, account["login"], state, snaps),
            })
        return rows

    def report(self) -> dict | None:
        with self._lock:
            return json.loads(json.dumps(self._report))

    def _terminals(self, key: str, snaps: dict) -> list[tuple[str, dict]]:
        """Every connected terminal on this account: bots can run in any of them."""
        out = []
        for terminal_id, snap in sorted(snaps.items()):
            account = snap.get("account") or {}
            fresh = self.clock() - float(snap.get("updated_at") or 0) < FRESH
            if snap.get("connected") and fresh and account.get("login") and account_key(account["login"], account.get("server")) == key:
                out.append((terminal_id, snap))
        return out

    def _resumable(self, key: str, terminals: list[tuple[str, dict]]) -> list[tuple[str, dict]]:
        """The account's terminals that the kill switch switched off and that are still off."""
        out = []
        with self._lock:
            for terminal_id, snap in terminals:
                mark = self._paused.get(terminal_id)
                if not mark or mark["key"] != key:
                    continue
                if snap.get("algo") and float(snap.get("updated_at") or 0) > mark["at"] + SETTLED:
                    del self._paused[terminal_id]  # you switched it on yourself: from now on it is yours again
                    self._write(self.paused_path, self._paused)
                else:
                    out.append((terminal_id, snap))
        return out

    def _unreached(self, key: str, login, state: dict, snaps: dict) -> list[str]:
        """Terminals last seen on this account that are open but not connected to the Journal: it can't stop those."""
        connected = {snap.get("path") for _, snap in self._terminals(key, snaps)}
        known = state.get("known_terminals") or {}
        out = []
        for terminal in state.get("terminals") or []:
            path = terminal["path"]
            if known.get(path) != str(login) or path in connected or terminal.get("connected"):
                continue
            if self.running_fn(path) is not False:
                out.append(terminal["label"])
        return out

    # --- the run ---------------------------------------------------------------------------------
    def start(self, mode: str, keys: list[str], by: str) -> dict:
        if mode not in MODES:
            raise ValueError("Choose what the kill switch should do")
        known = {row["key"]: row for row in self.accounts()}
        keys = list(dict.fromkeys(keys))
        if not keys or any(key not in known for key in keys):
            raise ValueError("Choose an account")
        if mode == "resume" and not all(any(t["resume"] for t in known[key]["terminals"]) for key in keys):
            raise ValueError("There is nothing to resume: the kill switch didn't switch Algo Trading off there")
        report = {
            "id": secrets.token_hex(4), "at": self.clock(), "finished": None, "running": True, "mode": mode, "by": by,
            "accounts": [
                {"key": key, "login": known[key]["login"], "server": known[key]["server"], "demo": known[key]["demo"], "running": True, "ok": None,
                 "terminals": [], "items": [], "left": None, "errors": []}
                for key in keys
            ],
        }
        with self._lock:
            if self._report and self._report["running"]:
                raise Busy("The kill switch is already running")
            self._report = report
            self._save()
        self._log(f"{by} {'pressed Resume trading' if mode == 'resume' else f'pressed the kill switch ({mode})'} for {', '.join(keys)}")
        threading.Thread(target=self._run, args=(report,), name="journal-kill", daemon=True).start()
        return self.report()

    def _run(self, report: dict) -> None:
        threads = [threading.Thread(target=self._account, args=(row, report["mode"]), daemon=True) for row in report["accounts"]]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        with self._lock:
            report.update(running=False, finished=self.clock())
            self._save()

    def _account(self, row: dict, mode: str) -> None:
        result = {"ok": False, "terminals": [], "items": [], "left": None, "errors": []}
        try:
            (self._resume_account if mode == "resume" else self._stop_account)(row, mode, result)
        except Exception as error:  # noqa: BLE001
            log.exception("kill switch failed for %s", row["key"])
            result["errors"].append(f"Stopped by an error: {error}. Check MetaTrader.")
            result["ok"] = False
        with self._lock:
            row.update(result, running=False)
            self._save()
        for item in result["items"]:
            what = "order" if item["kind"] == "order" else "position"
            self._log(f"{row['key']}: {what} {item.get('symbol')} #{item['ticket']} {'done' if item['ok'] else 'gone' if item.get('gone') else item['error']}")
        paused = ", ".join(f"{t['label']}: {'Algo Trading off' if t['paused'] else 'Algo Trading on' if mode == 'resume' and t['paused'] is False else 'NOT CONFIRMED'}" for t in result["terminals"])
        self._log(f"{row['key']}: {'done' if result['ok'] else 'NOT complete'}; {paused or 'no terminal'}; left {result['left']}" + (f"; {'; '.join(result['errors'])}" if result["errors"] else ""))

    def _resume_account(self, row: dict, mode: str, result: dict) -> None:
        terminals = self._resumable(row["key"], self._terminals(row["key"], self.snapshots_fn()))
        if not terminals:
            result["errors"].append("No connected MetaTrader to resume: nothing was done")
            return
        answers: dict[str, dict] = {}

        def resume(terminal_id: str) -> None:
            answers[terminal_id] = self._send(terminal_id, {"mode": mode, "login": row["login"], "server": row["server"]}, min(RESUME_WAIT, self.finish_wait))

        threads = [threading.Thread(target=resume, args=(terminal_id,), daemon=True) for terminal_id, _ in terminals]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        for terminal_id, snap in terminals:
            answer = answers.get(terminal_id) or {"error": "No answer"}
            label = snap.get("label") or terminal_id
            result["terminals"].append({"label": label, "paused": False if answer.get("ok") else None})
            if answer.get("ok"):
                with self._lock:
                    self._paused.pop(terminal_id, None)
                    self._write(self.paused_path, self._paused)
            else:
                result["errors"].append(f"{label}: {answer.get('error')}")
        result["ok"] = not result["errors"]

    def _stop_account(self, row: dict, mode: str, result: dict) -> None:
        snaps = self.snapshots_fn()
        terminals = [(tid, snap.get("label") or tid) for tid, snap in self._terminals(row["key"], snaps)]
        unreached = self._unreached(row["key"], row["login"], self.state_fn(), snaps)
        for label in unreached:
            result["errors"].append(f"{label} is open but not connected, so it wasn't paused")
        if not terminals:
            result["errors"].append("No connected MetaTrader for this account: nothing was done")
            return
        command = {"mode": mode, "login": row["login"], "server": row["server"]}

        def record(terminal_id: str, label: str, answer: dict) -> bool:
            if answer.get("was_on") and answer.get("paused"):
                with self._lock:
                    self._paused[terminal_id] = {"key": row["key"], "at": self.clock()}
                    self._write(self.paused_path, self._paused)
            result["terminals"].append({"label": label, "paused": bool(answer.get("paused"))})
            for problem in (answer.get("error"), answer.get("pause_error")):
                if problem:
                    result["errors"].append(f"{label}: {problem}")
            return bool(answer.get("ok"))

        # 1. The other terminals first, all at once, so their bots can't add to what the last one clears.
        others = [None] * (len(terminals) - 1)

        def stop_other(index: int, terminal_id: str) -> None:
            others[index] = self._send(terminal_id, {**command, "work": False})

        threads = [threading.Thread(target=stop_other, args=(i, tid), daemon=True) for i, (tid, _) in enumerate(terminals[1:])]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        stopped = [record(terminal_id, label, answer or {"error": "No answer"}) for (terminal_id, label), answer in zip(terminals[1:], others)]

        # 2. One terminal does the work. If it never starts, another one of this account takes over.
        for terminal_id, label in terminals:
            answer = self._send(terminal_id, {**command, "work": True})
            result["terminals"] = [t for t in result["terminals"] if t["label"] != label]
            stopped.append(record(terminal_id, label, answer))
            if answer.get("started", True):
                result["items"] = answer.get("items") or []
                result["left"] = answer.get("left")
                break
        result["ok"] = all(stopped) and not unreached and result["left"] is not None

    def _send(self, terminal_id: str, command: dict, finish_wait: float | None = None) -> dict:
        folder = self.data_dir / "commands" / terminal_id
        folder.mkdir(parents=True, exist_ok=True)
        now = self.clock()
        name = f"{int(now)}-{secrets.token_hex(3)}"
        path = folder / f"{name}.json"
        temp = path.with_suffix(".tmp")
        temp.write_text(json.dumps({"id": name, "action": "kill", "created": now, "expires": now + self.start_wait, **command}), encoding="utf-8")
        temp.replace(path)
        answer = path.with_suffix(".result")
        start_by = time.monotonic() + self.start_wait
        finish_by = start_by + (self.finish_wait if finish_wait is None else finish_wait)
        started = False
        while time.monotonic() < finish_by:
            if answer.exists():
                try:
                    result = json.loads(answer.read_text(encoding="utf-8"))
                    answer.unlink()
                    return result
                except (OSError, ValueError):
                    pass
            elif not started and time.monotonic() >= start_by:
                try:
                    path.unlink()  # not picked up: take it back, so it can't run later
                    return {"ok": False, "started": False, "error": "MetaTrader didn't answer. Nothing was done here."}
                except FileNotFoundError:
                    started = True  # the worker took it just now: wait for it to finish
                except OSError:
                    pass
            time.sleep(0.2)
        return {"ok": False, "error": "It started but didn't report back. Check MetaTrader."}

    # --- files -----------------------------------------------------------------------------------
    def _load(self) -> dict | None:
        try:
            report = json.loads(self.last_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        if not isinstance(report, dict) or "accounts" not in report:
            return None
        if report.get("running"):  # the Journal stopped in the middle: it is not resumed
            report["running"] = False
            for row in report["accounts"]:
                if row.get("running"):
                    row.update(running=False, ok=False, errors=[*row.get("errors", []), "The Journal stopped during this. Check MetaTrader."])
        return report

    def _load_paused(self) -> dict:
        try:
            marks = json.loads(self.paused_path.read_text(encoding="utf-8"))
            return {str(tid): {"key": str(mark["key"]), "at": float(mark["at"])} for tid, mark in marks.items()}
        except (OSError, ValueError, AttributeError, KeyError, TypeError):
            return {}

    def _save(self) -> None:
        self._write(self.last_path, self._report)

    def _write(self, path: Path, data) -> None:
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            temp = path.with_suffix(".tmp")
            temp.write_text(json.dumps(data), encoding="utf-8")
            temp.replace(path)
        except OSError:
            log.exception("%s could not be saved", path.name)

    def _log(self, text: str) -> None:
        try:
            self.log_path.parent.mkdir(parents=True, exist_ok=True)
            with open(self.log_path, "a", encoding="utf-8") as handle:
                handle.write(f"{datetime.now():%Y-%m-%d %H:%M:%S}  {text}\n")
        except OSError:
            pass
