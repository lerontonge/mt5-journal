"""A copy on disk of every account the journal has seen, so its data stays when the terminal is closed.

While a terminal is logged in, its account details, open positions and deal history are saved here (deals are
added to, never removed, so history also grows past what the terminal itself keeps). When the terminal is
closed - over the weekend, for example - the journal shows the saved copy, marked as not live.
"""

from __future__ import annotations

import json
import re
import threading
import time
from pathlib import Path

SAVE_EVERY = 60  # seconds: account figures are re-saved at most this often when no new deal arrived


def account_key(login, server) -> tuple[int, str]:
    return int(login), str(server)


def _file_name(key: tuple[int, str]) -> str:
    return f"{key[0]}@{re.sub(r'[^A-Za-z0-9._-]+', '_', key[1])}.json"


def _deal_id(deal: dict) -> str:
    ticket = deal.get("ticket")
    if ticket:
        return f"t{int(ticket)}"
    return "x" + json.dumps(deal, sort_keys=True, default=str)


def merge_deals(old: list[dict], new: list[dict]) -> list[dict]:
    """Every deal from both lists once (newer copies win), oldest first."""
    merged = {_deal_id(deal): deal for deal in old}
    for deal in new:
        merged[_deal_id(deal)] = deal
    return sorted(merged.values(), key=lambda deal: (float(deal.get("time") or 0), int(deal.get("ticket") or 0)))


class Archive:
    def __init__(self, folder: Path, clock=time.time):
        self.folder = folder
        self.clock = clock
        self._lock = threading.Lock()
        self._cache: dict[tuple[int, str], dict] | None = None
        self._saved: dict[tuple[int, str], tuple[int, float]] = {}

    def _load(self) -> dict[tuple[int, str], dict]:
        if self._cache is None:
            self._cache = {}
            for path in sorted(self.folder.glob("*.json")) if self.folder.exists() else []:
                try:
                    bundle = json.loads(path.read_text(encoding="utf-8"))
                    account = bundle["account"]
                    key = account_key(account["login"], account["server"])
                except (OSError, ValueError, KeyError, TypeError):
                    continue
                self._cache[key] = bundle
                self._saved[key] = (len(bundle.get("deals") or []), float(bundle.get("saved_at") or 0))
        return self._cache

    def sync(self, live: dict[tuple[int, str], dict]) -> dict[tuple[int, str], dict]:
        """Save the live accounts and return every account: live ones with their full history, the rest from disk.

        A bundle has account, deals, positions, terminals and updated_at; the result adds "live": True/False.
        """
        with self._lock:
            stored = self._load()
            result: dict[tuple[int, str], dict] = {}
            for key, bundle in live.items():
                previous = stored.get(key) or {}
                deals = merge_deals(previous.get("deals") or [], bundle.get("deals") or [])
                terminals = list(dict.fromkeys(list(bundle.get("terminals") or []) + list(previous.get("terminals") or [])))
                copy = {**bundle, "deals": deals, "terminals": terminals}
                stored[key] = copy
                self._save(key, copy)
                result[key] = {**copy, "live": True}
            for key, bundle in stored.items():
                if key not in result:
                    result[key] = {**bundle, "live": False}
            return result

    def deals(self, login) -> list[dict]:
        """Every saved deal of an account, oldest first (balance operations included)."""
        with self._lock:
            return [deal for key, bundle in self._load().items() if key[0] == int(login) for deal in bundle.get("deals") or []]

    def _save(self, key: tuple[int, str], bundle: dict) -> None:
        now = self.clock()
        count, last = self._saved.get(key, (-1, 0.0))
        if count == len(bundle["deals"]) and now - last < SAVE_EVERY:
            return
        data = {**bundle, "saved_at": now}
        try:
            self.folder.mkdir(parents=True, exist_ok=True)
            path = self.folder / _file_name(key)
            temp = path.with_suffix(".tmp")
            temp.write_text(json.dumps(data, separators=(",", ":"), default=str), encoding="utf-8")
            temp.replace(path)
            self._saved[key] = (len(bundle["deals"]), now)
        except OSError:
            pass
