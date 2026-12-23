import json
import threading
import time
from datetime import datetime, timezone
from types import SimpleNamespace as NS

from app import trading
from app.friday import FridayCloseout, ny_now
from app.notify import render
from app.weekend import until_next


class FakeMT5:
    TRADE_ACTION_REMOVE, TRADE_ACTION_DEAL = 8, 1
    POSITION_TYPE_BUY = 0
    ORDER_TYPE_BUY, ORDER_TYPE_SELL = 0, 1
    ORDER_FILLING_FOK, ORDER_FILLING_IOC, ORDER_FILLING_RETURN = 0, 1, 2
    ORDER_TIME_GTC = 0
    TRADE_RETCODE_DONE, TRADE_RETCODE_INVALID_FILL = 10009, 10030

    def __init__(self):
        self.orders = [NS(ticket=11, symbol="XAUUSD", volume_current=0.1, price_open=2650.0)]
        self.positions = [
            NS(ticket=21, type=0, symbol="XAUUSD", volume=0.1, profit=12.5, swap=-0.5, magic=26101),
            NS(ticket=22, type=1, symbol="XAUUSD", volume=0.2, profit=-8.0, swap=0.0, magic=26102),
            NS(ticket=23, type=0, symbol="EURUSD", volume=0.1, profit=0.3, swap=-0.4, magic=0),  # net loss
        ]
        self.sent = []

    def orders_get(self): return list(self.orders)
    def positions_get(self): return list(self.positions)
    def symbol_info(self, symbol): return NS(filling_mode=2)  # IOC only
    def symbol_info_tick(self, symbol): return NS(bid=2650.0, ask=2650.3)
    def last_error(self): return (1, "x")

    def order_send(self, request):
        self.sent.append(dict(request))
        if request["action"] == self.TRADE_ACTION_REMOVE:
            self.orders = [o for o in self.orders if o.ticket != request["order"]]
            return NS(retcode=10009, comment="done")
        if request.get("type_filling") != self.ORDER_FILLING_IOC:
            return NS(retcode=10030, comment="Unsupported filling mode")
        self.positions = [p for p in self.positions if p.ticket != request["position"]]
        return NS(retcode=10009, comment="done")


def test_ny_time_and_dst():
    assert ny_now(datetime(2026, 12, 4, 21, 40, tzinfo=timezone.utc).timestamp()).strftime("%a %H:%M") == "Fri 16:40"
    assert ny_now(datetime(2026, 7, 3, 20, 40, tzinfo=timezone.utc).timestamp()).strftime("%a %H:%M") == "Fri 16:40"


def test_worker_commands(tmp_path):
    mt5 = FakeMT5()
    folder = tmp_path / "commands" / "t1"
    folder.mkdir(parents=True)
    (folder / "a.json").write_text(json.dumps({"id": "a", "action": "remove_orders", "created": time.time()}))
    (folder / "b.json").write_text(json.dumps({"id": "b", "action": "close_profitable", "created": time.time()}))
    (folder / "c.json").write_text(json.dumps({"id": "c", "action": "close_positions", "tickets": [22], "created": time.time() - 9999}))
    assert trading.process_commands(mt5, folder) == 3
    a = json.loads((folder / "a.result").read_text())
    b = json.loads((folder / "b.result").read_text())
    c = json.loads((folder / "c.result").read_text())
    assert a["ok"] and a["items"][0]["ticket"] == 11 and not mt5.orders
    assert [i["ticket"] for i in b["items"]] == [21] and b["items"][0]["profit"] == 12.0  # profit + swap
    assert not c["ok"] and "too old" in c["error"]  # stale: not run
    assert {p.ticket for p in mt5.positions} == {22, 23}
    assert mt5.sent[-1]["type"] == mt5.ORDER_TYPE_SELL and mt5.sent[-1]["type_filling"] == mt5.ORDER_FILLING_IOC
    assert not list(folder.glob("*.json"))


def test_friday_flow(tmp_path):
    mt5 = FakeMT5()
    snaps_dir = tmp_path / "snaps"
    stop = threading.Event()

    def snapshots():
        positions = [{"ticket": p.ticket, "identifier": p.ticket, "type": p.type, "symbol": p.symbol, "volume": p.volume, "profit": p.profit, "swap": p.swap} for p in mt5.positions]
        return {"t1": {"connected": True, "updated_at": time.time(), "account": {"login": 75099404}, "positions": positions},
                "t2": {"connected": True, "updated_at": time.time(), "account": {"login": 75099404}, "positions": positions}}

    def worker():
        while not stop.is_set():
            trading.process_commands(mt5, tmp_path / "commands" / "t1")
            time.sleep(0.05)

    class Notes:
        def __init__(self): self.added = []
        def add(self, kind, login, data, ts=None): self.added.append((kind, data)); return 1

    notes = Notes()
    threading.Thread(target=worker, daemon=True).start()
    fc = FridayCloseout(tmp_path, snapshots, notes, None, wait=5)
    assert fc.config() == {"enabled": False, "time": "16:40"}
    friday = datetime(2026, 12, 4, 21, 41, tzinfo=timezone.utc).timestamp()
    assert not fc.due(friday)  # off by default
    fc.set_config(True, "16:40")
    assert fc.due(friday) and not fc.due(datetime(2026, 12, 4, 21, 30, tzinfo=timezone.utc).timestamp())
    assert not fc.due(datetime(2026, 12, 4, 22, 5, tzinfo=timezone.utc).timestamp())  # after 5 PM NY
    status = fc.run()
    report = status["report"]
    assert report["removed"] == 1 and report["closed"] == 1 and report["closed_net"] == 12.0
    assert {p["ticket"] for p in status["pending"]} == {22, 23}  # losers wait for approval
    assert notes.added[0][0] == "friday" and notes.added[0][1]["pending"] == 2
    assert not fc.terminals().get(0) and list(fc.terminals().values()) == ["t1"]  # one terminal per account
    # approve one, keep the other
    result = fc.close_pending(lambda login: True, [22])
    assert result["results"][0]["ok"] and [p["ticket"] for p in result["pending"]] == [23]
    assert {p.ticket for p in mt5.positions} == {23}
    assert fc.keep_pending(lambda login: True)["pending"] == []
    assert "Approved close XAUUSD #22" in (tmp_path / "logs" / "friday.log").read_text()
    stop.set()


def test_demo_terminals_are_left_out(tmp_path):
    def snap(label, login):
        return {"label": label, "connected": True, "updated_at": time.time(), "account": {"login": login}}

    snaps = {"a": snap("MetaTrader 5_Demo_1", 1), "b": snap("MetaTrader 5_4", 2), "c": snap("MetaTrader 5_3", 3)}
    assert FridayCloseout(tmp_path, lambda: snaps, None, None).terminals() == {2: "b", 3: "c"}


def test_pending_orders_are_swept_before_the_terminals_close(tmp_path):
    def at(hour, minute, day=4):
        return datetime(2026, 12, day, hour, minute, tzinfo=timezone.utc).timestamp()  # New York is UTC-5

    snaps = {"a": {"label": "MetaTrader 5_4", "connected": True, "updated_at": time.time(), "account": {"login": 2}}}
    added = []
    notes = NS(add=lambda kind, login, data: added.append(data) or 1)
    fc = FridayCloseout(tmp_path, lambda: snaps, notes, None)
    assert not fc.sweep_due(at(21, 46))  # off with the close-out
    fc.set_config(True)
    assert fc.sweep_due(at(21, 45)) and fc.sweep_due(at(21, 49))
    assert not fc.sweep_due(at(21, 44)) and not fc.sweep_due(at(21, 50)) and not fc.sweep_due(at(21, 46, day=3))

    fc.send = lambda terminal_id, action: {"error": None, "items": [{"ok": True}]} if action == "remove_orders" else 1 / 0
    assert fc.sweep() == {"removed": 1, "errors": []} and not added
    fc.send = lambda terminal_id, action: {"error": "AutoTrading disabled", "items": []}
    fc.sweep()
    fc.sweep()
    assert len(added) == 1 and added[0]["sweep"]  # warned once, not on every pass
    assert "AutoTrading disabled" in render({"id": 1, "ts": 0, "kind": "friday", "login": None, "data": added[0]}, {})["body"]


def test_weekend_checks_land_on_ten_minute_marks():
    assert until_next(1200.0) == 603 and until_next(1799.0) == 4
