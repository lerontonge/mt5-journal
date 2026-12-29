"""Local trading journal. Binds to localhost and reads terminals already logged in."""

from __future__ import annotations

import gzip
import hashlib
import json
import logging
import os
import sqlite3
import subprocess
import sys
import threading
import time
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel

from app.archive import Archive
from app.brokerclock import BrokerClock
from app import auth, backup, export, network, tls
from app.alerts import Alerts
from app.friday import FridayCloseout
from app.killswitch import Busy, KillSwitch
from app.news import NewsFeed
from app.notify import NotifyStore, Watcher, send_ntfy, send_telegram, link_telegram, TELEGRAM_TOKEN
from app.book import build_state
from app.discovery import discover
from app.investments import InvestStore, install_error_handler, make_router as make_invest_router
from app.journal_api import make_router as make_journal_router
from app.shots import ShotStore
from app.store import JournalStore
from app.watchlist import WatchlistStore
from app import magics, weekend, widget
from app.settings import SettingsStore
from app.stops import StopStore

ROOT = Path(__file__).resolve().parent.parent
STATIC = Path(__file__).resolve().parent / "static"
DATA = ROOT / "data"
SNAP_DIR = DATA / "snaps"
LOG_DIR = DATA / "logs"
QUOTES_DIR = DATA / "quotes"
WATCHLIST_PATH = DATA / "watchlist.json"
QUOTES_STALE_SECONDS = 15
log = logging.getLogger("journal")
# A backup restored from Settings waits until now, before anything below opens the data.
try:
    RESTORED = backup.apply_pending(DATA)
except (OSError, sqlite3.Error):
    RESTORED = []  # start anyway; the backup stays ready and is tried again at the next start
    log.exception("the backup could not be restored")

app = FastAPI(title="Trading Journal")
store = JournalStore(DATA / "journal.sqlite")
stops = StopStore(DATA / "journal.sqlite")  # stop-loss and take-profit levels, kept after a trade closes
magic_names = magics.MagicStore(DATA / "journal.sqlite")
invest = InvestStore(DATA / "journal.sqlite")
install_error_handler(app)
app.include_router(make_invest_router(invest))
shots = ShotStore(DATA / "journal.sqlite", DATA / "shots")  # screenshots attached to trades
app.include_router(make_journal_router(store, shots))
watchlist = WatchlistStore(WATCHLIST_PATH)
_last_watch_touch = 0.0
supervisor = None


class WatchlistOp(BaseModel):
    op: str
    symbol: str | None = None


class Supervisor:
    def __init__(self):
        self._stop = threading.Event()
        self._procs: dict[str, subprocess.Popen] = {}
        self._logs: dict[str, object] = {}
        self._thread = threading.Thread(target=self._loop, name="mt5-supervisor", daemon=True)

    def start(self) -> None:
        SNAP_DIR.mkdir(parents=True, exist_ok=True)
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        QUOTES_DIR.mkdir(parents=True, exist_ok=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        for proc in self._procs.values():
            proc.kill()
        for handle in self._logs.values():
            handle.close()

    def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                found = discover()
                _terminal_cache.update(items=found, at=time.time())
                self._reconcile(found)
            except Exception:
                log.exception("terminal discovery failed")
            self._stop.wait(15)

    def _reconcile(self, terminals: list[dict]) -> None:
        alive = {terminal["id"] for terminal in terminals}
        for terminal in terminals:
            proc = self._procs.get(terminal["id"])
            if proc is not None and proc.poll() is None:
                continue
            self._spawn(terminal)
        for terminal_id in list(self._procs):
            if terminal_id not in alive:
                self._procs.pop(terminal_id).kill()
                handle = self._logs.pop(terminal_id, None)
                if handle is not None:
                    handle.close()

    def _spawn(self, terminal: dict) -> None:
        log_path = LOG_DIR / f"{terminal['id']}.log"
        handle = open(log_path, "a", encoding="utf-8")
        flags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
        env = os.environ.copy()
        env["PYTHONUNBUFFERED"] = "1"
        proc = subprocess.Popen(
            [
                sys.executable,
                "-m",
                "app.worker",
                terminal["path"],
                str(SNAP_DIR / f"{terminal['id']}.json"),
                terminal["label"],
                str(QUOTES_DIR / f"{terminal['id']}.json"),
                str(WATCHLIST_PATH),
            ],
            cwd=str(ROOT),
            stdout=handle,
            stderr=subprocess.STDOUT,
            env=env,
            creationflags=flags,
        )
        self._procs[terminal["id"]] = proc
        self._logs[terminal["id"]] = handle
        log.info("attached %s (%s)", terminal["label"], terminal["path"])


def _snapshots() -> dict[str, dict]:
    snaps = {}
    if not SNAP_DIR.exists():
        return snaps
    for path in SNAP_DIR.glob("*.json"):
        try:
            snaps[path.stem] = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
    return snaps


@app.on_event("startup")
def startup() -> None:
    global supervisor
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    try:
        widget_key.ensure()
    except OSError:
        log.exception("the widget key could not be saved")  # /api/widget stays closed; the rest works
    supervisor = Supervisor()
    supervisor.start()
    if RESTORED:
        log.info("restored %s files from a backup", len(RESTORED))
    watcher.start()  # notifications for closed trades
    alerts.start()  # risk limits, daily and weekly reports, news heads-up
    friday.start()  # Friday close-out (off until switched on in Settings)
    weekend.start(ROOT)  # closes MetaTrader for the weekend and reopens it after (mt5-weekend.ps1)
    backup.start_daily(DATA)  # a copy a day in data/backups
    network.start(app, DATA)  # links through Tailscale and NetBird


@app.on_event("shutdown")
def shutdown() -> None:
    if supervisor is not None:
        supervisor.stop()


KNOWN_TERMINALS = DATA / "known-terminals.json"
STARTED_AT = time.time()
archive = Archive(DATA / "archive")  # accounts and trade history, kept while terminals are closed
users = auth.UserStore(DATA)
widget_key = widget.WidgetKey(DATA)
notes_store = NotifyStore(DATA / "journal.sqlite")
OPEN_API = {"/api/auth/me", "/api/auth/login", "/api/auth/setup", "/api/auth/logout"}


def settings_for(user: dict) -> SettingsStore:
    """Each user has their own display settings (theme, font, hidden amounts...)."""
    return SettingsStore(DATA / "settings" / f"{user['id']}.json")


@app.middleware("http")
async def require_sign_in(request: Request, call_next):
    """Every /api/ call needs a signed-in user, except signing in itself and the widget (which has a key)."""
    path = request.url.path
    if path == widget.PATH:  # the desktop widget: its own key, which nothing else here accepts
        if not widget_key.matches(request.headers.get(widget.HEADER)):
            return JSONResponse({"detail": "Wrong or missing widget key"}, status_code=401)
    elif path.startswith("/api/") and path not in OPEN_API:
        user = users.user_for(request.cookies.get(auth.COOKIE))
        if user is None:
            return JSONResponse({"detail": "Sign in to the journal"}, status_code=401)
        if path.startswith("/api/investments") and not auth.can_see_portfolio(user):
            return JSONResponse({"detail": "The Portfolio is not shared with you"}, status_code=403)
        request.state.user = user
    return await call_next(request)


def _user(request: Request) -> dict:
    return request.state.user


def _set_cookie(response: Response, token: str) -> None:
    response.set_cookie(auth.COOKIE, token, max_age=auth.SESSION_IDLE, httponly=True, samesite="lax", path="/")


def _auth_error(error: Exception) -> HTTPException:
    status = getattr(error, "status", 400)
    return HTTPException(status_code=status, detail=str(error))


class SetupIn(BaseModel):
    name: str
    pin: str


class LoginIn(BaseModel):
    user_id: str
    pin: str


class PinIn(BaseModel):
    current: str
    new: str


class ProfileIn(BaseModel):
    name: str


class UserIn(BaseModel):
    name: str | None = None
    pin: str | None = None
    admin: bool | None = None
    accounts: list[int] | None = None
    all_accounts: bool | None = None
    portfolio: bool | None = None


@app.get("/api/auth/me")
def auth_me(request: Request) -> dict:
    user = users.user_for(request.cookies.get(auth.COOKIE))
    return {
        "user": auth.UserStore.public(user) if user else None,
        "setup": not users.has_users(),
        "users": [] if user else users.roster(),
    }


@app.post("/api/auth/setup")
def auth_setup(body: SetupIn, response: Response) -> dict:
    try:
        user, token = users.setup(body.name, body.pin)
    except (auth.AuthError, ValueError) as error:
        raise _auth_error(error)
    old = DATA / "settings.json"  # settings from before there were users belong to the first user
    if old.exists():
        try:
            target = DATA / "settings" / f"{user['id']}.json"
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(old.read_text(encoding="utf-8"), encoding="utf-8")
        except OSError:
            pass
    _set_cookie(response, token)
    return {"user": auth.UserStore.public(user)}


@app.post("/api/auth/login")
def auth_login(body: LoginIn, response: Response) -> dict:
    try:
        user, token = users.login(body.user_id, body.pin)
    except (auth.AuthError, ValueError) as error:
        raise _auth_error(error)
    _set_cookie(response, token)
    return {"user": auth.UserStore.public(user)}


@app.post("/api/auth/logout")
def auth_logout(request: Request, response: Response) -> dict:
    users.end_session(request.cookies.get(auth.COOKIE))
    response.delete_cookie(auth.COOKIE, path="/")
    return {"ok": True}


@app.put("/api/auth/pin")
def auth_pin(body: PinIn, request: Request) -> dict:
    try:
        users.change_own_pin(_user(request)["id"], body.current, body.new, request.cookies.get(auth.COOKIE))
    except (auth.AuthError, ValueError) as error:
        raise _auth_error(error)
    return {"ok": True}


@app.put("/api/auth/profile")
def auth_profile(body: ProfileIn, request: Request) -> dict:
    user = _user(request)
    try:
        return {"user": users.change(user["id"], {"name": body.name}, {"admin": False})}
    except (auth.AuthError, ValueError) as error:
        raise _auth_error(error)


def _admin(request: Request) -> dict:
    user = _user(request)
    if not user.get("admin"):
        raise HTTPException(status_code=403, detail="Only an admin can manage users")
    return user


def _user_changes(body: UserIn) -> dict:
    changes = {key: value for key, value in body.model_dump().items() if value is not None and key != "all_accounts"}
    if body.all_accounts:
        changes["accounts"] = None
    elif body.accounts is not None:
        changes["accounts"] = body.accounts
    return changes


@app.get("/api/users")
def list_users(request: Request) -> dict:
    _admin(request)
    return {"users": users.list()}


@app.post("/api/users")
def add_user(body: UserIn, request: Request) -> dict:
    _admin(request)
    try:
        return users.add(
            body.name, body.pin, admin=bool(body.admin),
            accounts=None if body.all_accounts or body.accounts is None else body.accounts,
            portfolio=True if body.portfolio is None else body.portfolio,
        )
    except (auth.AuthError, ValueError) as error:
        raise _auth_error(error)


@app.put("/api/users/{user_id}")
def change_user(user_id: str, body: UserIn, request: Request) -> dict:
    actor = _admin(request)
    keep = request.cookies.get(auth.COOKIE) if user_id == actor["id"] else None
    try:
        return users.change(user_id, _user_changes(body), actor, keep)
    except (auth.AuthError, ValueError) as error:
        raise _auth_error(error)


@app.delete("/api/users/{user_id}")
def remove_user(user_id: str, request: Request) -> dict:
    actor = _admin(request)
    try:
        users.remove(user_id, actor)
    except (auth.AuthError, ValueError) as error:
        raise _auth_error(error)
    return {"ok": True}


class SettingsIn(BaseModel):
    values: dict[str, str | None]


@app.get("/api/settings")
def get_settings(request: Request) -> dict:
    return settings_for(_user(request)).get()


@app.put("/api/settings")
def put_settings(body: SettingsIn, request: Request) -> dict:
    try:
        return settings_for(_user(request)).update(body.values)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error))


class NotifyPrefsIn(BaseModel):
    closed: bool | None = None
    ntfy: bool | None = None
    server: str | None = None
    new_topic: bool | None = None
    risk: bool | None = None
    daily_report: bool | None = None
    weekly_report: bool | None = None
    report_time: str | None = None
    weekly_time: str | None = None
    news_alert: bool | None = None
    news_minutes: int | None = None
    news_currencies: list[str] | None = None


class SeenIn(BaseModel):
    id: int


news_feed = NewsFeed()


@app.get("/api/news")
def get_news(refresh: bool = False) -> dict:
    """Economic calendar and headlines about the US dollar, gold and US indices (fetched when the page asks)."""
    return news_feed.news(force=refresh)


@app.get("/api/network")
def network_links() -> dict:
    """How to open the journal from your other devices (Tailscale and NetBird)."""
    return network.info()


@app.get("/api/notifications")
def list_notifications(request: Request, limit: int = 60) -> dict:
    user = _user(request)
    prefs = notes_store.prefs(user["id"])
    items = notes_store.for_user(user, max(1, min(limit, 200)))
    if not prefs["closed"]:
        items = [item for item in items if item["kind"] != "closed"]
    return {"items": items, **notes_store.summary(user)}


@app.post("/api/notifications/seen")
def notifications_seen(body: SeenIn, request: Request) -> dict:
    user = _user(request)
    notes_store.mark_seen(user["id"], body.id)
    return notes_store.summary(user)


@app.get("/api/notifications/prefs")
def get_notify_prefs(request: Request) -> dict:
    return notes_store.prefs(_user(request)["id"])


@app.put("/api/notifications/prefs")
def put_notify_prefs(body: NotifyPrefsIn, request: Request) -> dict:
    try:
        return notes_store.set_prefs(_user(request)["id"], body.model_dump())
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error))


class TelegramIn(BaseModel):
    enabled: bool | None = None
    token: str | None = None
    forget: bool | None = None


@app.get("/api/notifications/telegram")
def get_telegram(request: Request) -> dict:
    return notes_store.telegram(_user(request)["id"])


@app.put("/api/notifications/telegram")
def put_telegram(body: TelegramIn, request: Request) -> dict:
    user_id = _user(request)["id"]
    if body.forget:
        return notes_store.set_telegram(user_id, enabled=False, token="", bot="", chat_id="", chat_name="")
    if body.token is not None:
        token = body.token.strip()
        if not TELEGRAM_TOKEN.match(token):
            raise HTTPException(status_code=400, detail="That doesn't look like a bot token from BotFather (numbers, a colon, then letters)")
        try:
            found = link_telegram(token)
        except Exception as error:  # noqa: BLE001
            raise HTTPException(status_code=400, detail=f"Telegram didn't accept the token: {error} (checked with {tls.source()})")
        notes_store.set_telegram(user_id, token=token, bot=found["bot"], chat_id="", chat_name="")
    if body.enabled is not None:
        notes_store.set_telegram(user_id, enabled=body.enabled)
    return notes_store.telegram(user_id)


@app.post("/api/notifications/telegram/connect")
def connect_telegram(request: Request) -> dict:
    """Find your chat with the bot (after you pressed Start in Telegram) and send a first message."""
    user_id = _user(request)["id"]
    tg = notes_store.telegram(user_id, secret=True)
    if not tg["token"]:
        raise HTTPException(status_code=400, detail="Save your bot token first")
    try:
        found = link_telegram(tg["token"])
    except Exception as error:  # noqa: BLE001
        raise HTTPException(status_code=502, detail=f"Could not reach Telegram: {error}")
    chat = found["chat"]
    if not chat:
        raise HTTPException(status_code=409, detail=f"Open @{found['bot'] or 'your bot'} in Telegram, press Start (or send it any message), then try again")
    name = " ".join(part for part in (chat.get("first_name"), chat.get("last_name")) if part) or chat.get("username") or "you"
    notes_store.set_telegram(user_id, enabled=True, bot=found["bot"], chat_id=str(chat["id"]), chat_name=name)
    try:
        send_telegram(tg["token"], str(chat["id"]), "✅ Journal connected", "You'll get a message here each time a closed trade changes your balance.")
    except Exception as error:  # noqa: BLE001
        raise HTTPException(status_code=502, detail=f"Connected, but the first message failed: {error}")
    return notes_store.telegram(user_id)


@app.post("/api/notifications/telegram/test")
def test_telegram(request: Request) -> dict:
    tg = notes_store.telegram(_user(request)["id"], secret=True)
    if not (tg["token"] and tg["chat_id"]):
        raise HTTPException(status_code=400, detail="Connect Telegram first")
    try:
        send_telegram(tg["token"], tg["chat_id"], "🔔 Test notification", "Notifications from the Journal are working.")
    except Exception as error:  # noqa: BLE001
        raise HTTPException(status_code=502, detail=f"Telegram: {error}")
    return {"ok": True}


@app.post("/api/notifications/test")
def test_notification(request: Request) -> dict:
    """Send a test push to this user's phone (ntfy). Waits for the answer so the page can say if it worked."""
    prefs = notes_store.prefs(_user(request)["id"])
    if not prefs["topic"]:
        raise HTTPException(status_code=400, detail="Turn on phone push first")
    try:
        send_ntfy(prefs["server"], prefs["topic"], "Test notification", "Notifications from the Journal are working.", ["white_check_mark"])
    except Exception as error:  # noqa: BLE001
        raise HTTPException(status_code=502, detail=f"Could not reach {prefs['server']}: {error}")
    return {"ok": True}



def _known_terminals(terminals: list[dict]) -> dict[str, str]:
    """Terminal path -> account number, for every terminal ever seen logged in (kept on disk).

    Lets the page warn "MetaTrader offline: <account>" while the market is open, even though an offline
    terminal no longer reports its account.
    """
    try:
        known = json.loads(KNOWN_TERMINALS.read_text(encoding="utf-8"))
        if not isinstance(known, dict):
            known = {}
    except (OSError, ValueError):
        known = {}
    changed = False
    for terminal in terminals:
        account = terminal.get("account") or {}
        login = account.get("login")
        if terminal.get("connected") and login and known.get(terminal.get("path")) != str(login):
            known[terminal.get("path")] = str(login)
            changed = True
    if changed:
        try:
            KNOWN_TERMINALS.parent.mkdir(parents=True, exist_ok=True)
            KNOWN_TERMINALS.write_text(json.dumps(known, indent=1), encoding="utf-8")
        except OSError:
            pass
    return known


# The installed terminals, as last found by the supervisor (every 15 s). Finding them runs PowerShell, which takes
# a second or two on Windows, so a page refresh must never wait for it.
_terminal_cache: dict = {"items": None, "at": 0.0}
_terminal_lock = threading.Lock()


def _terminals() -> list[dict]:
    if _terminal_cache["items"] is None:
        with _terminal_lock:
            if _terminal_cache["items"] is None:
                _terminal_cache.update(items=discover(), at=time.time())
    return _terminal_cache["items"]


def _full_state() -> dict:
    snapshots, now = _snapshots(), time.time()
    result = build_state(_terminals(), snapshots, store.all_notes(), now, archive, stops.merge(snapshots, now))
    pictures = shots.all()
    for trade in result["trades"]:
        trade["shots"] = pictures.get(trade["key"], [])
    result["magic_names"] = magic_names.all()
    result["known_terminals"] = _known_terminals(result.get("terminals") or [])
    return result


broker_clock = BrokerClock(QUOTES_DIR, DATA / "broker-clock.json")
watcher = Watcher(notes_store, users, _full_state, DATA / "notify-seen.json", offsets=broker_clock.offsets)
friday = FridayCloseout(DATA, _snapshots, notes_store, watcher)
kill_switch = KillSwitch(DATA, _full_state, _snapshots)
alerts = Alerts(notes_store, users, _full_state, DATA, push=lambda note_id: watcher.push(note_id), news_feed=news_feed,
                offsets=broker_clock.offsets, deals=archive.deals)


# --- risk limits ---------------------------------------------------------------------------------
class RiskIn(BaseModel):
    daily_loss: float | None = None
    drawdown_pct: float | None = None


def _risk_view(user: dict) -> dict:
    rows = [row for row in alerts.risk_rows(_full_state(), time.time()) if auth.allowed(user, row["login"])]
    return {"accounts": rows, "can_edit": bool(user.get("admin")), "warn_at": 0.8}


@app.get("/api/risk")
def get_risk(request: Request) -> dict:
    return _risk_view(_user(request))


@app.put("/api/risk/{login}")
def put_risk(login: int, body: RiskIn, request: Request) -> dict:
    user = _user(request)
    if not user.get("admin"):
        raise HTTPException(status_code=403, detail="Only an admin can change risk limits")
    if login <= 0:
        raise HTTPException(status_code=400, detail="Invalid account")
    try:
        alerts.limits.set(login, body.daily_loss, body.drawdown_pct)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error))
    return _risk_view(user)


# --- names for magic numbers ---------------------------------------------------------------------
class MagicIn(BaseModel):
    name: str = ""


@app.put("/api/magics/{magic}")
def put_magic(magic: str, body: MagicIn, request: Request) -> dict:
    if not _user(request).get("admin"):
        raise HTTPException(status_code=403, detail="Only an admin can name magic numbers")
    try:
        return {"magic_names": magic_names.set(magic, body.name)}
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error))


# --- export --------------------------------------------------------------------------------------
class ExportIn(BaseModel):
    name: str = "trades"
    sheet: str = "Trades"
    columns: list[str]
    rows: list[list[str | float | int | bool | None]]


@app.post("/api/export/xlsx")
def export_xlsx(body: ExportIn) -> Response:
    """An Excel file of the rows the page sends (the trades it shows, as filtered there)."""
    if len(body.rows) > export.MAX_ROWS or len(body.columns) > export.MAX_COLUMNS:
        raise HTTPException(status_code=400, detail="Too many rows to export")
    name = "".join(ch for ch in body.name if ch.isalnum() or ch in "-_ ").strip()[:80] or "trades"
    return Response(
        export.xlsx(body.columns, body.rows, body.sheet),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{name}.xlsx"', "Cache-Control": "no-store"},
    )


# --- backup and restore ----------------------------------------------------------------------------
def _backup_admin(request: Request) -> dict:
    user = _user(request)
    if not user.get("admin"):
        raise HTTPException(status_code=403, detail="Only an admin can back up or restore the Journal")
    return user


@app.get("/api/backup")
def download_backup(request: Request) -> Response:
    _backup_admin(request)
    name = time.strftime("journal-backup-%Y-%m-%d-%H%M.zip")
    return Response(
        backup.make(DATA),
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{name}"', "Cache-Control": "no-store"},
    )


@app.get("/api/backup/status")
def backup_status(request: Request) -> dict:
    _backup_admin(request)
    return {"pending": backup.pending(DATA), "restored": len(RESTORED), "daily": backup.daily_status(DATA)}


@app.post("/api/backup/restore")
async def restore_backup(request: Request) -> dict:
    """The zip is the request body. It is checked now and put in place the next time the Journal starts."""
    _backup_admin(request)
    blob = await request.body()
    if not blob:
        raise HTTPException(status_code=400, detail="Choose a backup file first")
    if len(blob) > 500 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="That backup is too large")
    try:
        result = backup.stage(DATA, blob)
    except backup.BackupError as error:
        raise HTTPException(status_code=400, detail=str(error))
    return {"ok": True, **result, "pending": backup.pending(DATA)}


@app.delete("/api/backup/pending")
def cancel_restore(request: Request) -> dict:
    _backup_admin(request)
    backup.cancel(DATA)
    return {"pending": None}


class FridayIn(BaseModel):
    enabled: bool | None = None
    time: str | None = None


class TicketsIn(BaseModel):
    tickets: list[int] | None = None


def _friday_view(user: dict) -> dict:
    status = friday.status()
    status["pending"] = [p for p in status["pending"] if auth.allowed(user, p["login"])]
    status["can_edit"] = bool(user.get("admin"))
    return status


@app.get("/api/friday")
def get_friday(request: Request) -> dict:
    return _friday_view(_user(request))


@app.put("/api/friday")
def put_friday(body: FridayIn, request: Request) -> dict:
    user = _user(request)
    if not user.get("admin"):
        raise HTTPException(status_code=403, detail="Only an admin can change the Friday close-out")
    try:
        friday.set_config(body.enabled, body.time)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error))
    return _friday_view(user)


@app.post("/api/friday/close")
def friday_close(body: TicketsIn, request: Request) -> dict:
    """You approved closing losing positions left open by the Friday close-out."""
    user = _user(request)
    try:
        result = friday.close_pending(lambda login: auth.allowed(user, login), body.tickets)
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error))
    return {"results": result["results"], **_friday_view(user)}


@app.post("/api/friday/keep")
def friday_keep(body: TicketsIn, request: Request) -> dict:
    user = _user(request)
    friday.keep_pending(lambda login: auth.allowed(user, login), body.tickets)
    return _friday_view(user)


# --- kill switch ---------------------------------------------------------------------------------
class KillIn(BaseModel):
    mode: str
    accounts: list[str]  # exactly the accounts named in the confirmation
    confirmed: bool = False


@app.get("/api/kill")
def get_kill(request: Request) -> dict:
    if not _user(request).get("admin"):
        return {"can_use": False, "accounts": [], "report": None}
    return {"can_use": True, "accounts": kill_switch.accounts(), "report": kill_switch.report()}


@app.post("/api/kill")
def press_kill(body: KillIn, request: Request) -> dict:
    """You confirmed the kill switch on the page. It runs in the background; GET /api/kill has the report."""
    user = _user(request)
    if not user.get("admin"):
        raise HTTPException(status_code=403, detail="Only an admin can use the kill switch")
    if not body.confirmed:
        raise HTTPException(status_code=400, detail="Confirm the kill switch first")
    try:
        return {"report": kill_switch.start(body.mode, body.accounts, user["name"])}
    except Busy as error:
        raise HTTPException(status_code=409, detail=str(error))
    except ValueError as error:
        raise HTTPException(status_code=400, detail=str(error))


def _state_reply(request: Request, result: dict) -> Response:
    """The page asks every 3 seconds. When nothing changed since the answer it has, it gets a short "not modified"."""
    steady = {key: value for key, value in result.items() if key != "as_of"}
    steady["terminals"] = [{key: value for key, value in row.items() if key != "updated_at"} for row in result["terminals"]]
    steady["accounts"] = [{key: value for key, value in row.items() if key != "seen_at" or not row.get("live")} for row in result["accounts"]]
    tag = '"' + hashlib.sha256(json.dumps(steady, sort_keys=True).encode("utf-8")).hexdigest()[:32] + '"'
    headers = {"ETag": tag, "Cache-Control": "no-store", "Vary": "Accept-Encoding"}
    if request.headers.get("if-none-match") == tag:
        return Response(status_code=304, headers=headers)
    blob = json.dumps(result, separators=(",", ":")).encode("utf-8")
    if "gzip" in request.headers.get("accept-encoding", ""):
        blob = gzip.compress(blob, 1)
        headers["Content-Encoding"] = "gzip"
    return Response(blob, media_type="application/json", headers=headers)


@app.get("/api/state")
def state(request: Request) -> Response:
    user = _user(request)
    result = auth.filter_state(_full_state(), user)
    result["server"] = {"started_at": STARTED_AT, "pid": os.getpid()}
    result["notifications"] = notes_store.summary(user)
    magics.label_trades(result["trades"], result["magic_names"])
    result["magic_names"] = magics.for_trades(result["magic_names"], result["trades"])
    result["choices"] = store.choices()
    return _state_reply(request, result)


@app.get(widget.PATH)
def get_widget(response: Response) -> dict:
    """Totals only, for a desktop widget. The key is checked in require_sign_in."""
    response.headers["Cache-Control"] = "no-store"
    return widget.build_widget(_full_state(), invest.transactions(), invest.prices(), time.time())


def _touch_watch() -> None:
    """Tell the terminal workers a page is watching prices, so they refresh every second instead of every few."""
    global _last_watch_touch
    moment = time.monotonic()
    if moment - _last_watch_touch < 1.0:
        return
    _last_watch_touch = moment
    try:
        QUOTES_DIR.mkdir(parents=True, exist_ok=True)
        (QUOTES_DIR / ".watching").touch()
    except OSError:
        pass


@app.get("/api/quotes")
def quotes(request: Request) -> dict:
    user = _user(request)
    _touch_watch()
    now = time.time()
    terminals = []
    if QUOTES_DIR.exists():
        for path in sorted(QUOTES_DIR.glob("*.json")):
            try:
                snap = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            fresh = now - float(snap.get("updated_at") or 0) <= QUOTES_STALE_SECONDS
            connected = bool(snap.get("connected")) and fresh
            login = (snap.get("account") or {}).get("login")
            if login is not None and not auth.allowed(user, login):
                continue
            terminals.append(
                {
                    "id": path.stem,
                    "label": snap.get("label") or path.stem,
                    "connected": connected,
                    "error": None if connected else (snap.get("error") or "Prices stalled"),
                    "updated_at": snap.get("updated_at"),
                    "account": snap.get("account") if connected else None,
                    "quotes": snap.get("quotes") or {} if connected else {},
                    "missing": snap.get("missing") or [] if connected else [],
                }
            )
    return {"as_of": now, "terminals": terminals}


@app.get("/sw.js")
def service_worker() -> FileResponse:
    """Shows notifications on phones (Android only shows them through a service worker)."""
    return FileResponse(STATIC / "sw.js", media_type="text/javascript", headers={"Cache-Control": "no-cache"})


@app.get("/api/watchlist")
def get_watchlist() -> dict:
    return watchlist.get()


@app.post("/api/watchlist")
def change_watchlist(body: WatchlistOp) -> dict:
    try:
        return watchlist.apply(body.op, body.symbol)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/")
def home() -> FileResponse:
    # Browsers must check for a newer page each time (a quick "not modified" when nothing changed), so phones
    # pick up an update without a hard refresh. The page names its script and styles with ?v= versions.
    return FileResponse(STATIC / "index.html", headers={"Cache-Control": "no-cache"})


@app.get("/styles.css")
def styles() -> FileResponse:
    return FileResponse(STATIC / "styles.css")


@app.get("/app.js")
def script() -> FileResponse:
    return FileResponse(STATIC / "app.js")


# Home-screen icons, web manifest and the bundled fonts. Only these exact names are served.
ASSETS = {
    "icon.svg": "image/svg+xml",
    "icon-192.png": "image/png",
    "icon-512.png": "image/png",
    "icon-maskable-512.png": "image/png",
    "apple-touch-icon.png": "image/png",
    "favicon-32.png": "image/png",
    "favicon.ico": "image/x-icon",
    "manifest.webmanifest": "application/manifest+json",
}
FONTS = {
    "Manrope-Variable.woff2",
    "PlusJakartaSans-Variable.woff2",
    "SpaceGrotesk-Variable.woff2",
    "Sora-Variable.woff2",
    "IBMPlexSans-Regular.woff2",
    "IBMPlexSans-Medium.woff2",
    "IBMPlexSans-SemiBold.woff2",
    "IBMPlexSans-Bold.woff2",
    "Inter-Regular.woff",
    "Inter-Medium.woff",
    "Inter-SemiBold.woff",
    "Inter-Bold.woff",
}


@app.get("/fonts/{name}")
def font(name: str) -> FileResponse:
    if name not in FONTS:
        raise HTTPException(status_code=404, detail="Not found")
    media_type = "font/woff2" if name.endswith(".woff2") else "font/woff"
    return FileResponse(STATIC / "fonts" / name, media_type=media_type)


# iOS looks for these names at the site root when a page is added to the Home Screen.
ICON_ALIASES = {
    "apple-touch-icon-precomposed.png": "apple-touch-icon.png",
    "apple-touch-icon-180x180.png": "apple-touch-icon.png",
    "apple-touch-icon-180x180-precomposed.png": "apple-touch-icon.png",
}


@app.api_route("/{name}", methods=["GET", "HEAD"])
def asset(name: str) -> FileResponse:
    name = ICON_ALIASES.get(name, name)
    media_type = ASSETS.get(name)
    if media_type is None:
        raise HTTPException(status_code=404, detail="Not found")
    return FileResponse(STATIC / name, media_type=media_type, headers={"Cache-Control": "public, max-age=86400"})


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("app.main:app", host="127.0.0.1", port=8765, reload=False)
