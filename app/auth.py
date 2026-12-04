"""Users and PIN sign-in.

Each person who uses the journal has a name, a 4-8 digit PIN and a list of the trading accounts they may see
(None = all). The first user created is an admin and can add, change and remove users. Users live in
data/users.json (PINs are stored as salted PBKDF2 hashes, never as digits); sign-ins are random tokens kept in
data/sessions.json and handed to the browser as an HttpOnly cookie.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import re
import secrets
import threading
import time
from pathlib import Path

COOKIE = "journal_session"
SESSION_IDLE = 30 * 24 * 3600  # a sign-in lasts until 30 days without any use (or until you sign out or lock)
PIN = re.compile(r"^\d{4,8}$")
ITERATIONS = 200_000
MAX_FAILS = 5  # wrong PINs in a row before a pause
NAME_MAX = 40


def hash_pin(pin: str, salt: bytes | None = None) -> str:
    salt = salt or secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", pin.encode(), salt, ITERATIONS)
    return f"pbkdf2${ITERATIONS}${salt.hex()}${digest.hex()}"


def check_pin(pin: str, stored: str) -> bool:
    try:
        _, rounds, salt, digest = stored.split("$")
        test = hashlib.pbkdf2_hmac("sha256", pin.encode(), bytes.fromhex(salt), int(rounds))
        return hmac.compare_digest(test.hex(), digest)
    except (ValueError, AttributeError):
        return False


def clean_name(name) -> str:
    name = " ".join(str(name or "").split())[:NAME_MAX]
    if not name:
        raise ValueError("Enter a name")
    return name


def clean_pin(pin) -> str:
    pin = str(pin or "")
    if not PIN.match(pin):
        raise ValueError("The PIN must be 4 to 8 digits")
    return pin


def clean_accounts(accounts):
    if accounts is None:
        return None
    if not isinstance(accounts, list):
        raise ValueError("Bad account list")
    out = []
    for item in accounts:
        login = int(item)
        if login > 0 and login not in out:
            out.append(login)
    return out


class AuthError(Exception):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


class UserStore:
    def __init__(self, data_dir: Path, clock=time.time):
        self.users_path = data_dir / "users.json"
        self.sessions_path = data_dir / "sessions.json"
        self.clock = clock
        self._lock = threading.Lock()
        self._fails: dict[str, tuple[int, float]] = {}  # user id -> (wrong PINs in a row, locked until)
        self._touched: dict[str, float] = {}

    # --- storage -------------------------------------------------------------------------------
    def _load(self, path: Path, default):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            return data if isinstance(data, type(default)) else default
        except (OSError, ValueError):
            return default

    def _save(self, path: Path, data) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        temp = path.with_suffix(".tmp")
        temp.write_text(json.dumps(data, indent=1), encoding="utf-8")
        temp.replace(path)

    def _users(self) -> list[dict]:
        return self._load(self.users_path, [])

    def _sessions(self) -> dict:
        return self._load(self.sessions_path, {})

    # --- public views --------------------------------------------------------------------------
    @staticmethod
    def public(user: dict) -> dict:
        return {
            "id": user["id"],
            "name": user["name"],
            "admin": bool(user.get("admin")),
            "accounts": user.get("accounts"),
            "portfolio": bool(user.get("admin") or user.get("portfolio", True)),
            "created_at": user.get("created_at"),
        }

    def has_users(self) -> bool:
        with self._lock:
            return bool(self._users())

    def roster(self) -> list[dict]:
        """Names for the sign-in screen."""
        with self._lock:
            return [{"id": user["id"], "name": user["name"]} for user in self._users()]

    def list(self) -> list[dict]:
        with self._lock:
            return [self.public(user) for user in self._users()]

    def get(self, user_id: str) -> dict | None:
        with self._lock:
            return next((user for user in self._users() if user["id"] == user_id), None)

    # --- sessions ------------------------------------------------------------------------------
    def _new_session(self, user_id: str) -> str:
        token = secrets.token_urlsafe(32)
        sessions = self._sessions()
        now = self.clock()
        sessions = {key: row for key, row in sessions.items() if now - float(row.get("seen", 0)) < SESSION_IDLE}
        sessions[token] = {"user": user_id, "created": now, "seen": now}
        self._save(self.sessions_path, sessions)
        return token

    def user_for(self, token: str | None) -> dict | None:
        if not token:
            return None
        with self._lock:
            sessions = self._sessions()
            row = sessions.get(token)
            if not row:
                return None
            now = self.clock()
            if now - float(row.get("seen", 0)) >= SESSION_IDLE:
                sessions.pop(token, None)
                self._save(self.sessions_path, sessions)
                return None
            user = next((user for user in self._users() if user["id"] == row.get("user")), None)
            if user is None:
                return None
            if now - self._touched.get(token, 0) > 3600:  # note the last use at most hourly
                self._touched[token] = now
                row["seen"] = now
                self._save(self.sessions_path, sessions)
            return user

    def end_session(self, token: str | None) -> None:
        if not token:
            return
        with self._lock:
            sessions = self._sessions()
            if sessions.pop(token, None) is not None:
                self._save(self.sessions_path, sessions)

    def _end_user_sessions(self, user_id: str, keep: str | None = None) -> None:
        sessions = {key: row for key, row in self._sessions().items() if row.get("user") != user_id or key == keep}
        self._save(self.sessions_path, sessions)

    # --- sign in -------------------------------------------------------------------------------
    def setup(self, name, pin) -> tuple[dict, str]:
        """Create the first user (an admin). Only allowed while there are no users."""
        name, pin = clean_name(name), clean_pin(pin)
        with self._lock:
            if self._users():
                raise AuthError("The journal already has users", 409)
            user = {
                "id": secrets.token_hex(6),
                "name": name,
                "pin": hash_pin(pin),
                "admin": True,
                "accounts": None,
                "portfolio": True,
                "created_at": self.clock(),
            }
            self._save(self.users_path, [user])
            return user, self._new_session(user["id"])

    def login(self, user_id, pin) -> tuple[dict, str]:
        user_id, pin = str(user_id or ""), str(pin or "")
        with self._lock:
            now = self.clock()
            fails, until = self._fails.get(user_id, (0, 0.0))
            if until > now:
                raise AuthError(f"Too many wrong PINs. Try again in {int(until - now) + 1} seconds", 429)
            user = next((user for user in self._users() if user["id"] == user_id), None)
            if user is None or not check_pin(pin, user.get("pin", "")):
                fails += 1
                wait = 0.0
                if fails >= MAX_FAILS:
                    wait = min(900.0, 30.0 * 2 ** (fails - MAX_FAILS))  # 30 s, 1 min, 2 min ... up to 15 min
                self._fails[user_id] = (fails, now + wait)
                if wait:
                    raise AuthError(f"Too many wrong PINs. Try again in {int(wait)} seconds", 429)
                raise AuthError("Wrong PIN", 401)
            self._fails.pop(user_id, None)
            return user, self._new_session(user["id"])

    # --- changes -------------------------------------------------------------------------------
    def add(self, name, pin, admin=False, accounts=None, portfolio=True) -> dict:
        name, pin, accounts = clean_name(name), clean_pin(pin), clean_accounts(accounts)
        with self._lock:
            users = self._users()
            if any(user["name"].lower() == name.lower() for user in users):
                raise AuthError("There is already a user with that name", 409)
            user = {
                "id": secrets.token_hex(6),
                "name": name,
                "pin": hash_pin(pin),
                "admin": bool(admin),
                "accounts": None if admin else accounts,
                "portfolio": bool(portfolio),
                "created_at": self.clock(),
            }
            users.append(user)
            self._save(self.users_path, users)
            return self.public(user)

    def change(self, user_id: str, changes: dict, actor: dict, keep_session: str | None = None) -> dict:
        with self._lock:
            users = self._users()
            user = next((user for user in users if user["id"] == user_id), None)
            if user is None:
                raise AuthError("No such user", 404)
            if "name" in changes and changes["name"] is not None:
                name = clean_name(changes["name"])
                if any(other["id"] != user_id and other["name"].lower() == name.lower() for other in users):
                    raise AuthError("There is already a user with that name", 409)
                user["name"] = name
            if changes.get("pin") is not None:
                user["pin"] = hash_pin(clean_pin(changes["pin"]))
                self._end_user_sessions(user_id, keep=keep_session)  # other devices must sign in with the new PIN
            if actor.get("admin"):
                if changes.get("admin") is not None:
                    if not changes["admin"] and user.get("admin") and sum(1 for u in users if u.get("admin")) == 1:
                        raise AuthError("The journal needs at least one admin")
                    user["admin"] = bool(changes["admin"])
                if "accounts" in changes:
                    user["accounts"] = clean_accounts(changes["accounts"])
                if changes.get("portfolio") is not None:
                    user["portfolio"] = bool(changes["portfolio"])
                if user.get("admin"):
                    user["accounts"] = None
            self._save(self.users_path, users)
            return self.public(user)

    def change_own_pin(self, user_id: str, current, new, keep_session: str | None) -> None:
        user = self.get(user_id)
        if user is None or not check_pin(str(current or ""), user.get("pin", "")):
            raise AuthError("Your current PIN is wrong", 401)
        self.change(user_id, {"pin": clean_pin(new)}, {"admin": False}, keep_session)

    def remove(self, user_id: str, actor: dict) -> None:
        with self._lock:
            users = self._users()
            user = next((user for user in users if user["id"] == user_id), None)
            if user is None:
                raise AuthError("No such user", 404)
            if user_id == actor["id"]:
                raise AuthError("You can't remove yourself")
            users = [other for other in users if other["id"] != user_id]
            self._save(self.users_path, users)
            self._end_user_sessions(user_id)


def allowed(user: dict, login) -> bool:
    """May this user see the trading account with this number?"""
    accounts = user.get("accounts")
    if user.get("admin") or accounts is None:
        return True
    try:
        return int(login) in accounts
    except (TypeError, ValueError):
        return False


def can_see_portfolio(user: dict) -> bool:
    return bool(user.get("admin") or user.get("portfolio", True))


def filter_state(state: dict, user: dict) -> dict:
    """Only the accounts, trades and terminals this user may see."""
    if user.get("admin") or user.get("accounts") is None:
        return state
    state = dict(state)
    state["accounts"] = [a for a in state.get("accounts") or [] if allowed(user, a.get("login"))]
    state["trades"] = [t for t in state.get("trades") or [] if allowed(user, t.get("login"))]
    known = state.get("known_terminals") or {}
    state["known_terminals"] = {path: login for path, login in known.items() if allowed(user, login)}
    terminals = []
    for row in state.get("terminals") or []:
        account = row.get("account") or {}
        login = account.get("login") or known.get(row.get("path"))
        if login is not None and allowed(user, login):
            terminals.append(row)
    state["terminals"] = terminals
    return state
