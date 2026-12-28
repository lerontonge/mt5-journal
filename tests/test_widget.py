"""GET /api/widget: totals only, behind a key that opens nothing else."""

import importlib.util
import json
import shutil
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

pytest.importorskip("httpx")  # FastAPI's test client needs it

from fastapi.testclient import TestClient

from app import backup
from app.book import build_state
from app.widget import KEY_FILE, WidgetKey, build_widget, in_periods

TZ = timezone(timedelta(hours=-4))
APP = Path(__file__).resolve().parent.parent / "app"


def at(*parts):
    return datetime(*parts, tzinfo=TZ).timestamp()


NOW = at(2026, 12, 16, 15)  # a Wednesday; the calendar's week began on Sunday the 13th


def terminal(name):
    return {"id": name, "label": name, "path": f"C:\\{name}\\terminal64.exe"}


def closed(position, net, when, magic):
    """A trade closed with this result."""
    base = {"position_id": position, "volume": 1, "price": 1, "symbol": "XAUUSD", "comment": "secret-comment", "magic": magic}
    return [
        {**base, "ticket": position * 10, "time": when - 60, "type": 0, "entry": 0},
        {**base, "ticket": position * 10 + 1, "time": when, "type": 1, "entry": 1, "profit": net, "magic": 0},
    ]


def snap(login, deals=(), positions=(), currency="USD", balance=1000.0, profit=0.0, mode=2, now=NOW):
    account = {"login": login, "server": "SecretBroker", "name": "Secret Name", "currency": currency,
               "balance": balance, "equity": balance + profit, "profit": profit, "trade_mode": mode}
    return {"updated_at": now, "connected": True, "account": account, "deals": list(deals), "positions": list(positions)}


def position(ticket, profit):
    return {"ticket": ticket, "identifier": ticket, "type": 0, "time": NOW - 500, "volume": 1, "price_open": 1,
            "price_current": 1, "profit": profit, "magic": 7, "symbol": "XAUUSD"}


def widget(snaps, transactions=(), prices=(), now=NOW):
    state = build_state([terminal(name) for name in snaps], snaps, {}, now)
    return build_widget(state, list(transactions), list(prices), now, TZ)


def test_periods_follow_the_calendar():
    def periods(*parts):
        return in_periods(at(*parts), NOW, TZ)

    assert periods(2026, 12, 16, 0) == ["today", "week", "month"]
    assert periods(2026, 12, 15, 23, 59, 59) == ["week", "month"]
    assert periods(2026, 12, 13, 0) == ["week", "month"]  # Sunday starts the week
    assert periods(2026, 12, 12, 23, 59, 59) == ["month"]
    assert periods(2026, 11, 30, 23, 59) == []
    assert periods(2026, 12, 17, 1) == ["month"]  # a broker clock ahead of this PC: not today, as in the calendar
    # on a Sunday the week is that day alone; a week can reach into the month before
    assert in_periods(at(2026, 12, 12, 12), at(2026, 12, 13, 9), TZ) == ["month"]
    assert in_periods(at(2026, 11, 30, 12), at(2026, 12, 1, 9), TZ) == ["week"]


def test_closed_results_split_bot_and_manual():
    deals = (closed(1, 10, at(2026, 12, 16, 9), 7) + closed(2, -4, at(2026, 12, 16, 10), 0)
             + closed(3, 20, at(2026, 12, 14, 9), 7) + closed(4, 100, at(2026, 12, 2, 9), 0)
             + closed(5, 999, at(2026, 11, 2, 9), 7))
    usd = widget({"MT5": snap(1, deals)})["live"]["currencies"]["USD"]
    assert usd["closed"] == {
        "today": {"net": 6, "bot": 10, "manual": -4},
        "week": {"net": 26, "bot": 30, "manual": -4},
        "month": {"net": 126, "bot": 30, "manual": 96},
    }


def test_one_account_in_two_terminals_counts_once():
    one = snap(1, closed(1, 10, at(2026, 12, 16, 9), 7), [position(50, 5.5)], profit=5.5)
    usd = widget({"MT5": one, "MT5_2": dict(one, updated_at=NOW - 1)})["live"]["currencies"]["USD"]
    assert (usd["balance"], usd["equity"], usd["open_pl"], usd["open_count"]) == (1000, 1005.5, 5.5, 1)
    assert usd["closed"]["today"]["net"] == 10


def test_live_demo_and_currencies_stay_apart():
    out = widget({
        "A": snap(1), "B": snap(2, balance=500.0), "C": snap(3, currency="EUR", balance=70.0),
        "D": snap(4, closed(1, 300, at(2026, 12, 16, 9), 7), [position(51, -2)], balance=9000.0, profit=-2.0, mode=0),
    })
    assert {code: row["balance"] for code, row in out["live"]["currencies"].items()} == {"USD": 1500, "EUR": 70}
    assert out["live"]["currencies"]["USD"]["closed"]["month"]["net"] == 0
    demo = out["demo"]["currencies"]
    assert list(demo) == ["USD"] and demo["USD"]["balance"] == 9000 and demo["USD"]["open_count"] == 1
    assert demo["USD"]["closed"]["today"]["bot"] == 300


def test_connected_is_told_per_book():
    state = build_state([terminal("D")], {"D": snap(4, mode=0)}, {}, NOW)
    state["accounts"].append({**state["accounts"][0], "login": 5, "demo": False, "live": False})  # a saved copy
    out = build_widget(state, [], [], NOW, TZ)
    assert out["connected"] and out["demo"]["connected"] and not out["live"]["connected"]
    assert widget({})["connected"] is False


def trade(side, quantity, price, when, symbol="ANTH", currency="USD", fee=0):
    return {"id": int(when), "symbol": symbol, "name": "", "kind": "stock", "platform": "", "side": side,
            "quantity": quantity, "price": price, "fee": fee, "currency": currency, "time": when, "note": ""}


def test_investments():
    transactions = [trade("buy", 10, 50, at(2026, 12, 1, 9)), trade("buy", 5, 62, at(2026, 12, 16, 10), fee=1),
                    trade("sell", 5, 70, at(2026, 12, 16, 12)), trade("buy", 1, 30, at(2026, 12, 2), "EUF", "EUR")]
    prices = [{"symbol": "ANTH", "time": at(2026, 12, 15, 16), "price": 60},
              {"symbol": "ANTH", "time": at(2026, 12, 16, 14), "price": 65}]
    out = widget({}, transactions, prices)["investments"]
    # 10 held from 60 to 65 (+50); of the 5 bought today at 62 (+1 fee), 5 left at 70: 10*65 + 350 - 600 - 311 = 89
    assert out["USD"] == {"value": 650, "today_change": 89, "total_gain": 189}
    assert out["EUR"] == {"value": 30, "today_change": 0, "total_gain": 0}


# --- the address itself ----------------------------------------------------------------------------
@pytest.fixture()
def journal(tmp_path, monkeypatch):
    """The real app on an empty data folder of its own. (Not used with `with`, so no background work starts.)"""
    spec = importlib.util.spec_from_file_location("journal_widget_test", tmp_path / "app" / "main.py")
    (tmp_path / "app").mkdir()
    shutil.copy(APP / "main.py", tmp_path / "app" / "main.py")
    main = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(__import__("sys").modules, spec.name, main)
    spec.loader.exec_module(main)
    assert main.DATA == tmp_path / "data"
    main._terminal_cache.update(items=[terminal("MT5")], at=time.time())
    main.SNAP_DIR.mkdir(parents=True)
    now = time.time()
    data = snap(75123456, closed(987654, 12, int(now) - 5, 7), currency="USD", now=now)
    (main.SNAP_DIR / "MT5.json").write_text(json.dumps(data), encoding="utf-8")
    main.widget_key.ensure()
    return main


def key_of(main):
    return (main.DATA / KEY_FILE).read_text()


def test_the_key_is_required(journal):
    client = TestClient(journal.app)
    key = key_of(journal)
    for headers in ({}, {"X-Widget-Key": ""}, {"X-Widget-Key": "wrong"}, {"X-Widget-Key": key[:-1]},
                    {"X-Widget-Key": key + "x"}, {"Authorization": f"Bearer {key}"}, {"X-Widget-Key": "\u00e9".encode("latin-1")}):
        assert client.get("/api/widget", headers=headers).status_code == 401
    assert client.get("/api/widget", params={"key": key}).status_code == 401
    good = client.get("/api/widget", headers={"X-Widget-Key": key})
    assert good.status_code == 200 and good.headers["cache-control"] == "no-store"
    for method in ("POST", "PUT", "DELETE", "PATCH"):
        assert client.request(method, "/api/widget", headers={"X-Widget-Key": key}).status_code == 405


def test_the_answer_has_totals_only(journal):
    answer = TestClient(journal.app).get("/api/widget", headers={"X-Widget-Key": key_of(journal)})
    out = answer.json()
    assert set(out) == {"as_of", "connected", "live", "demo", "investments"}
    assert set(out["live"]) == {"connected", "currencies"}
    assert set(out["live"]["currencies"]["USD"]) == {"balance", "equity", "open_pl", "open_count", "closed"}
    assert out["connected"] is True and out["live"]["currencies"]["USD"]["balance"] == 1000
    for secret in ("75123456", "987654", "Secret", "secret", "XAUUSD", "MT5"):
        assert secret not in answer.text


def test_the_key_opens_nothing_else(journal):
    client = TestClient(journal.app)
    headers = {"X-Widget-Key": key_of(journal), "Cookie": f"journal_session={key_of(journal)}"}
    checked = 0
    for path, methods in journal.app.openapi()["paths"].items():
        if not path.startswith("/api/") or path in journal.OPEN_API or path == "/api/widget":
            continue
        for method in methods:
            url = path.replace("{", "").replace("}", "")
            assert client.request(method, url, headers=headers).status_code == 401, (method, path)
            checked += 1
    assert checked > 30
    assert client.get("/api/auth/me", headers=headers).json()["user"] is None


def test_signing_in_still_works_and_does_not_open_the_widget(journal):
    client = TestClient(journal.app)
    assert client.get("/api/state").status_code == 401
    user = client.post("/api/auth/setup", json={"name": "LT", "pin": "2468"}).json()["user"]
    client.post("/api/auth/logout")
    assert client.get("/api/state").status_code == 401
    assert client.post("/api/auth/login", json={"user_id": user["id"], "pin": "1111"}).status_code == 401
    assert client.post("/api/auth/login", json={"user_id": user["id"], "pin": "2468"}).status_code == 200
    first = client.get("/api/state")
    assert first.json()["accounts"][0]["login"] == 75123456 and first.json()["trades"][0]["shots"] == []
    # nothing changed: a short answer; a new note: all of it again
    assert client.get("/api/state", headers={"If-None-Match": first.headers["etag"]}).status_code == 304
    trade = first.json()["trades"][0]
    assert client.put(f"/api/notes/{trade['login']}/{trade['position_id']}", json={"note": "x"}).status_code == 200
    assert client.get("/api/state", headers={"If-None-Match": first.headers["etag"]}).status_code == 200
    assert client.get("/api/investments").status_code == 200
    assert client.get("/api/widget").status_code == 401


def test_key_file(tmp_path):
    key = WidgetKey(tmp_path)
    assert not key.matches("") and not key.matches(None) and not key.matches("anything")  # no file: closed
    key.ensure()
    made = (tmp_path / KEY_FILE).read_text()
    assert len(made) >= 60 and key.matches(made)
    key.ensure()
    assert (tmp_path / KEY_FILE).read_text() == made  # kept over restarts
    (tmp_path / KEY_FILE).write_text("")
    assert not key.matches("")
    (tmp_path / KEY_FILE).write_text("short")
    assert not key.matches("short")
    assert not backup.allowed_name(KEY_FILE)
