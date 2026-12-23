"""Demo accounts are marked, and stay out of every figure that adds accounts up."""

from datetime import datetime, timezone

from app.alerts import Alerts
from app.archive import Archive
from app.auth import UserStore
from app.book import build_state
from app.notify import NotifyStore, Watcher

NOW = datetime(2026, 12, 16, 20, tzinfo=timezone.utc).timestamp()


def terminal(name):
    return {"id": name, "label": name, "path": f"C:\\{name}\\terminal64.exe"}


def snap(login, mode=None, at=NOW, connected=True, balance=100.0):
    account = {"login": login, "server": "Broker", "currency": "USD", "balance": balance, "equity": balance}
    if mode is not None:
        account["trade_mode"] = mode
    deals = [
        {"ticket": login * 10, "time": at - 60, "type": 0, "entry": 0, "position_id": 5, "volume": 1, "price": 1, "symbol": "XAUUSD"},
        {"ticket": login * 10 + 1, "time": at - 30, "type": 1, "entry": 1, "position_id": 5, "volume": 1, "price": 2, "profit": 7, "symbol": "XAUUSD"},
    ]
    return {"updated_at": at, "connected": connected, "account": account if connected else None, "deals": deals, "positions": []}


def flags(state, kind, key):
    return {row[key]: row["demo"] for row in state[kind]}


def test_metatrader_decides_and_the_folder_name_fills_in():
    terminals = [terminal(name) for name in ("MT5", "MT5_2", "MT5_Demo_1", "MT5_Demo_2", "MT5_Demo_3", "MT5_3")]
    snaps = {
        "MT5": snap(1, 2),
        "MT5_2": snap(2, 0),  # a demo account in an ordinary folder
        "MT5_Demo_1": snap(3, 2),  # a real account in a demo folder is real money
        "MT5_Demo_2": snap(4),  # saved before the account type was recorded
    }
    state = build_state(terminals, snaps, {}, NOW)
    assert flags(state, "accounts", "login") == {1: False, 2: True, 3: False, 4: True}
    assert flags(state, "trades", "login") == {1: False, 2: True, 3: False, 4: True}
    assert flags(state, "terminals", "label") == {
        "MT5": False, "MT5_2": True, "MT5_Demo_1": False, "MT5_Demo_2": True, "MT5_Demo_3": True, "MT5_3": False,
    }


def test_a_closed_terminal_stays_in_its_book(tmp_path):
    archive = Archive(tmp_path)
    build_state([terminal("MT5_2")], {"MT5_2": snap(2, 0)}, {}, NOW, archive)
    later = NOW + 3600
    state = build_state([terminal("MT5_2")], {"MT5_2": snap(2, at=later, connected=False)}, {}, later, Archive(tmp_path))
    assert state["accounts"][0]["demo"] is True and state["accounts"][0]["live"] is False
    assert state["terminals"][0]["demo"] is True


def world(tmp_path):
    users = UserStore(tmp_path)
    admin, _ = users.setup("LT", "1234")
    store = NotifyStore(tmp_path / "j.sqlite")
    state = {
        "accounts": [
            {"login": 1, "balance": 100.0, "equity": 100.0, "currency": "USD", "demo": False},
            {"login": 2, "balance": 50.0, "equity": 50.0, "currency": "USD", "demo": False},
            {"login": 9, "balance": 10000.0, "equity": 10000.0, "currency": "USD", "demo": True},
        ],
        "trades": [],
    }
    return users, admin, store, state


def close(login, net):
    return {"key": f"{login}:1", "login": login, "status": "closed", "net": net, "close_time": NOW - 10, "symbol": "XAUUSD", "currency": "USD"}


def test_notification_balances_do_not_mix(tmp_path):
    users, admin, store, state = world(tmp_path)
    watcher = Watcher(store, users, lambda: state, tmp_path / "seen.json", clock=lambda: NOW, sender=lambda *a: None)
    watcher.check()
    store.prefs(admin["id"])
    state["trades"] = [close(1, 5), close(9, 300)]
    watcher.check()
    shown = {item["title"]: item["body"] for item in store.for_user(users.get(admin["id"]))}
    assert shown == {
        "XAUUSD closed +$5.00": "Total balance $150.00",
        "Demo: XAUUSD closed +$300.00": "Demo balance $10,000.00",
    }


def test_reports_leave_demo_out_and_risk_alerts_say_demo(tmp_path):
    users, admin, store, state = world(tmp_path)
    alerts = Alerts(store, users, lambda: state, tmp_path, push=lambda note_id: None, clock=lambda: NOW, tz=timezone.utc)
    state["trades"] = [close(1, 5), close(9, -300)]
    report = alerts.summary(state, users.get(admin["id"]), NOW - 3600, NOW + 1)
    assert sorted(report) == ["1", "2"]
    alerts.limits.set(9, 100, None)
    alerts.check_risk(state, NOW, {})
    titles = [item["title"] for item in store.for_user(users.get(admin["id"]))]
    assert titles == ["Daily loss limit hit on Demo 9: -$300.00 of -$100.00"]
