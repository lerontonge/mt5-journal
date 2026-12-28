from app.auth import UserStore
from app.notify import NotifyStore, Watcher, render


def trade(key, login, net, close, symbol="XAUUSD"):
    return {"key": key, "login": login, "status": "closed", "net": net, "close_time": close, "symbol": symbol, "currency": "USD"}


def test_watcher(tmp_path):
    users = UserStore(tmp_path)
    admin, _ = users.setup("LT", "1234")
    bob = users.add("Bob", "1111", accounts=[2])
    store = NotifyStore(tmp_path / "j.sqlite")
    now = [50_000.0]
    state = {"trades": [trade("1:1", 1, 5, 49000)], "accounts": [{"login": 1, "balance": 100.0, "currency": "USD"}, {"login": 2, "balance": 50.0, "currency": "USD"}]}
    sent = []
    w = Watcher(store, users, lambda: state, tmp_path / "seen.json", clock=lambda: now[0], sender=lambda *a: sent.append(a))
    assert w.check() == []  # first look: history
    store.prefs(admin["id"]); store.prefs(bob["id"])
    state["trades"] += [trade("1:2", 1, 12.4, 49990), trade("1:3", 1, -2.4, 49995, "EURUSD"), trade("2:9", 2, 3, 49999), trade("1:0", 1, 1, 100)]
    ids = w.check()
    assert len(ids) == 2  # one per account; the very old trade is not news
    items = store.for_user(users.get(admin["id"]))
    titles = [i["title"] for i in items]
    assert "2 trades closed +$10.00 · EURUSD, XAUUSD" in titles
    assert items[0]["body"] == "Total balance $150.00"
    bob_items = store.for_user(users.get(bob["id"]))
    assert [i["title"] for i in bob_items] == ["XAUUSD closed +$3.00"]
    assert bob_items[0]["body"] == "Balance $50.00"
    assert store.summary(users.get(bob["id"]))["unread"] == 1
    store.mark_seen(bob["id"], store.latest_id())
    assert store.summary(users.get(bob["id"]))["unread"] == 0
    # restart: nothing repeats
    w2 = Watcher(store, users, lambda: state, tmp_path / "seen.json", clock=lambda: now[0])
    assert w2.check() == []
    # push only for users who turned it on
    prefs = store.set_prefs(admin["id"], {"ntfy": True})
    assert prefs["topic"].startswith("journal-")
    state["trades"].append(trade("1:4", 1, 1, 49999))
    import time
    w.check(); time.sleep(0.2)
    assert len(sent) == 1 and sent[0][1] == prefs["topic"] and sent[0][2] == "XAUUSD closed +$1.00"


def test_waits_for_closing_deal_and_repairs(tmp_path):
    users = UserStore(tmp_path)
    admin, _ = users.setup("LT", "1234")
    store = NotifyStore(tmp_path / "j.sqlite")
    state = {"trades": [], "accounts": [{"login": 1, "balance": 100.0, "currency": "USD"}]}
    w = Watcher(store, users, lambda: state, tmp_path / "seen.json", clock=lambda: 50_000.0, sender=lambda *a: None)
    w.check()
    pending = trade("1:7", 1, -0.5, 49_000)
    pending["settled"] = False
    state["trades"] = [pending]
    assert w.check() == []  # commission only: not announced yet
    done = trade("1:7", 1, 22.5, 49_990)
    done["settled"] = True
    state["trades"] = [done]
    ids = w.check()
    assert len(ids) == 1
    assert store.for_user(users.get(admin["id"]))[0]["title"] == "XAUUSD closed +$22.50"
    # an older notification with a wrong amount gets corrected
    store.add("closed", 1, {"currency": "USD", "net": -0.5, "balances": {}, "trades": [{"key": "1:8", "symbol": "XAUUSD", "net": -0.5}]})
    fixed = trade("1:8", 1, 15, 49_995)
    state["trades"].append(fixed)
    w._seen.add("1:8")  # it was announced before
    assert w.check() == []
    titles = [n["title"] for n in store.for_user(users.get(admin["id"]))]
    assert titles == ["XAUUSD closed +$15.00", "XAUUSD closed +$22.50"]


def test_telegram(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    import app.main as main
    from app import notify
    calls = []
    def fake_call(token, method, payload=None, timeout=15.0):
        calls.append((method, payload))
        if method == "getMe": return {"username": "lt_journal_bot"}
        if method == "getUpdates": return [{"message": {"chat": {"id": 42, "type": "private", "first_name": "LT"}}}]
        return {}
    monkeypatch.setattr(notify, "telegram_call", fake_call)
    monkeypatch.setattr(main, "users", UserStore(tmp_path))
    monkeypatch.setattr(main, "notes_store", NotifyStore(tmp_path / "n.sqlite"))
    monkeypatch.setattr(main, "DATA", tmp_path)
    client = TestClient(main.app)
    client.post("/api/auth/setup", json={"name": "LT", "pin": "2468"})
    assert client.put("/api/notifications/telegram", json={"token": "nope"}).status_code == 400
    token = "123456789:" + "A" * 35
    r = client.put("/api/notifications/telegram", json={"token": token}).json()
    assert r["has_token"] and r["bot"] == "lt_journal_bot" and "token" not in r
    r = client.post("/api/notifications/telegram/connect").json()
    assert r["enabled"] and r["chat"] and r["chat_name"] == "LT"
    assert calls[-1][0] == "sendMessage" and calls[-1][1]["chat_id"] == "42"
    assert client.post("/api/notifications/telegram/test").status_code == 200
    # a closed trade goes to Telegram
    sent = []
    user = main.users.list()[0]
    w = Watcher(main.notes_store, main.users, lambda: {"trades": [], "accounts": []}, tmp_path / "s.json", telegram=lambda *a: sent.append(a))
    note = main.notes_store.add("closed", 1, {"currency": "USD", "net": 5, "balances": {}, "trades": [{"key": "1:1", "symbol": "XAUUSD", "net": 5}]})
    w.push(note)
    import time; time.sleep(0.2)
    assert sent and sent[0][1] == "42" and sent[0][2] == "XAUUSD closed +$5.00"
    assert client.put("/api/notifications/telegram", json={"forget": True}).json()["has_token"] is False


def test_telegram_gets_the_detail(tmp_path):
    users = UserStore(tmp_path)
    admin, _ = users.setup("LT", "1234")
    store = NotifyStore(tmp_path / "j.sqlite")
    store.set_telegram(admin["id"], enabled=True, token="t", chat_id="42")
    now = 1_800_000_000.0
    state = {"trades": [], "magic_names": {"7": "Gold bot"}, "accounts": [
        {"login": 1, "name": "Main", "balance": 105.0, "equity": 103.0, "currency": "USD"},
        {"login": 2, "balance": 50.0, "equity": 50.0, "currency": "USD"},
        {"login": 9, "balance": 900.0, "equity": 900.0, "currency": "USD", "demo": True},
    ]}
    sent = []
    w = Watcher(store, users, lambda: state, tmp_path / "seen.json", clock=lambda: now, telegram=lambda *a: sent.append(a))
    w.check()
    full = {**trade("1:1", 1, 5, now - 10), "side": "short", "volume": 0.02, "open_price": 2650.1, "close_price": 2647.55,
            "open_time": now - 10 - 45 * 60, "exit": "stop loss", "commission": -0.1, "swap": 0, "fee": 0, "magic": 7}
    state["trades"] = [full]
    w.check()
    import time; time.sleep(0.2)
    title, body = sent[0][2:]
    assert title == "XAUUSD closed +$5.00"
    assert body.split("\n") == [
        "Short 0.02 lot · 2,650.10 → 2,647.55 · 45m · stop loss · Gold bot",
        "Commission, swap and fees -$0.10 (already in the result)",
        "",
        "1 Main",
        "Balance $105.00 (+5.00%)",
        "Open trades -$2.00",
        "Today +$5.00 · 1 trade, 1 won",
        "",
        "Total balance $155.00",  # the demo account is never added
    ]
    assert store.for_user(users.get(admin["id"]))[0]["body"] == "Total balance $155.00"  # the bell stays short


def test_long_telegram_message_is_cut(monkeypatch):
    from app import notify
    calls = []
    monkeypatch.setattr(notify, "telegram_call", lambda *a: calls.append(a[2]["text"]))
    notify.send_telegram("t", "1", "Title", "line\n" * 2000)
    assert len(calls[0]) <= 4096 and calls[0].endswith("… more in the Journal")


def test_tiny_change_has_no_percentage():
    from app.notify import _percent
    assert _percent(-0.02, 925.37) == "" and _percent(5, 0) == ""
    assert _percent(5, 100) == " (+5.00%)"
