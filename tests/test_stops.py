import sqlite3
from types import SimpleNamespace

import pytest

from app.book import group_account
from app.magics import MagicStore, for_trades
from app.stops import StopStore, StopTracker, opening_levels

ACCOUNT = {"login": 1000001, "server": "Example-Demo", "name": "Example", "currency": "USD"}


def position(sl=0.0, tp=0.0, number=500):
    return {"identifier": number, "ticket": number, "sl": sl, "tp": tp}


def deal(ticket, entry, price, profit=0.0, side=0, volume=0.1, number=500, comment="", commission=0.0, symbol="XAUUSD"):
    return {"ticket": ticket, "time": 1000 + ticket, "type": side, "entry": entry, "position_id": number, "symbol": symbol,
            "volume": volume, "price": price, "profit": profit, "commission": commission, "swap": 0.0, "fee": 0.0,
            "magic": 7, "comment": comment, "reason": 3}


def snap(stops, now=100.0, connected=True):
    return {"t1": {"connected": connected, "updated_at": now, "account": ACCOUNT if connected else None, "stops": stops}}


def test_the_opening_order_gives_the_first_levels():
    orders = [
        SimpleNamespace(ticket=500, position_id=500, sl=1990.0, tp=2020.0),
        SimpleNamespace(ticket=501, position_id=500, sl=1.0, tp=1.0),  # the order that closed it
        SimpleNamespace(ticket=600, position_id=600, sl=0.0, tp=0.0),
        SimpleNamespace(ticket=700, position_id=0, sl=5.0, tp=0.0),  # a pending order that was deleted
    ]
    assert opening_levels(orders) == {500: {"order_sl": 1990.0, "order_tp": 2020.0}}
    assert opening_levels(None) == {}


def test_tracker_keeps_the_first_stop_and_follows_the_last():
    tracker = StopTracker()
    tracker.look([], 0)
    tracker.look([position()], 2)
    tracker.look([position(sl=1990, tp=2020)], 4)
    tracker.look([position(sl=2005, tp=0)], 6)
    tracker.look([], 8)
    assert tracker.snapshot()["500"] == {"first_sl": 1990.0, "first_tp": 2020.0, "sl": 2005.0, "tp": 0.0}
    tracker.look([], 8 + 601)
    assert tracker.snapshot() == {}


def test_a_stop_that_may_have_moved_before_is_not_called_the_first():
    tracker = StopTracker()
    tracker.look([position(sl=2005)], 0)  # open before the journal started looking
    tracker.look([position(sl=2010)], 2)
    assert tracker.snapshot()["500"]["first_sl"] is None and tracker.snapshot()["500"]["sl"] == 2010.0
    tracker.look([position(sl=2010), position(sl=9, number=501)], 100)  # 501 opened while nobody looked
    assert tracker.snapshot()["501"]["first_sl"] is None


def test_another_account_starts_empty():
    tracker = StopTracker()
    tracker.account((1, "a"))
    tracker.orders({500: {"order_sl": 1.0, "order_tp": None}})
    tracker.account((1, "a"))
    assert "500" in tracker.snapshot()
    tracker.account((2, "a"))
    assert tracker.snapshot() == {}


def test_levels_stay_after_the_position_closed_and_after_a_restart(tmp_path):
    path = tmp_path / "journal.sqlite"
    store = StopStore(path)
    store.merge(snap({"500": {"first_sl": 1990.0, "first_tp": None, "sl": 1990.0, "tp": 0.0}}), 100)
    store.merge(snap({"500": {"first_sl": 1995.0, "first_tp": 2020.0, "sl": 2005.0, "tp": 2020.0}}), 100)
    store.merge(snap({}, connected=False), 100)
    store.merge(snap({"500": {"sl": 1.0}}, now=10), 100)  # a stalled terminal says nothing new
    row = StopStore(path).all()["1000001:500"]
    assert (row["first_sl"], row["first_tp"], row["sl"], row["tp"]) == (1990.0, 2020.0, 2005.0, 2020.0)


def test_closed_trade_shows_stop_target_risk_and_r():
    levels = {"1000001:500": {"order_sl": 1990.0, "order_tp": 2020.0, "sl": 2005.0, "tp": 2020.0}}
    deals = [deal(1, 0, 2000.0, commission=-1.0), deal(2, 1, 2020.0, profit=200.0, side=1)]
    trade = group_account(ACCOUNT, deals, [], levels)[0][0]
    assert (trade["sl"], trade["tp"], trade["initial_sl"], trade["initial_tp"]) == (2005.0, 2020.0, 1990.0, 2020.0)
    assert trade["risk"] == 100.0 and trade["r"] == 1.99  # after the commission
    assert not any(key.startswith("_") for key in trade)


def test_the_closing_comment_gives_the_stop_that_was_hit():
    deals = [deal(1, 0, 2000.0, side=1), deal(2, 1, 1995.5, profit=45.0, comment="[sl 1995.500]")]
    trade = group_account(ACCOUNT, deals, [], {"1000001:500": {"order_sl": 2010.0}})[0][0]
    assert trade["sl"] == 1995.5 and trade["risk"] == 100.0 and trade["r"] == 0.45
    old = group_account(ACCOUNT, deals, [])[0][0]
    assert old["sl"] == 1995.5 and old["initial_sl"] is None and old["risk"] is None and old["r"] is None


def test_a_removed_stop_is_not_shown_but_still_counts_as_the_first_risk():
    deals = [deal(1, 0, 2000.0), deal(2, 1, 1980.0, profit=-200.0, side=1)]
    trade = group_account(ACCOUNT, deals, [], {"1000001:500": {"order_sl": 1990.0, "sl": 0.0, "tp": 0.0}})[0][0]
    assert trade["sl"] is None and trade["r"] == -2.0


def test_a_tiny_result_uses_the_other_trades_in_the_symbol():
    deals = [deal(1, 0, 2000.0), deal(2, 1, 2000.0, side=1),
             deal(3, 0, 2000.0, number=600), deal(4, 1, 2010.0, profit=100.0, side=1, number=600)]
    levels = {"1000001:500": {"order_sl": 1995.0}}
    trades = {trade["position_id"]: trade for trade in group_account(ACCOUNT, deals, [], levels)[0]}
    assert trades[500]["risk"] == 50.0 and trades[500]["r"] == 0.0
    alone = group_account(ACCOUNT, deals[:2], [], levels)[0][0]
    assert alone["risk"] is None and alone["r"] is None


def test_partial_closes_use_the_whole_size():
    deals = [deal(1, 0, 2000.0, volume=0.2), deal(2, 1, 2010.0, profit=100.0, side=1, volume=0.1),
             deal(3, 1, 1990.0, profit=-100.0, side=1, volume=0.1)]
    trade = group_account(ACCOUNT, deals, [], {"1000001:500": {"order_sl": 1990.0}})[0][0]
    assert trade["risk"] == 200.0 and trade["r"] == 0.0


def test_a_stop_in_profit_is_no_risk():
    deals = [deal(1, 0, 2000.0), deal(2, 1, 2010.0, profit=100.0, side=1)]
    assert group_account(ACCOUNT, deals, [], {"1000001:500": {"first_sl": 2001.0}})[0][0]["risk"] is None


def test_an_open_trade_has_its_risk_too():
    now = {**position(sl=2001, tp=2030), "type": 0, "volume": 0.1, "price_open": 2000.0, "price_current": 2005.0,
           "profit": 50.0, "swap": 0.0, "symbol": "XAUUSD", "time": 1001, "magic": 7}
    trade = group_account(ACCOUNT, [deal(1, 0, 2000.0)], [now], {"1000001:500": {"order_sl": 1990.0}})[0][0]
    assert trade["sl"] == 2001 and trade["initial_sl"] == 1990.0 and trade["risk"] == 100.0 and trade["r"] == 0.5


def test_magic_names(tmp_path):
    path = tmp_path / "journal.sqlite"
    names = MagicStore(path)
    assert names.set("26103", "  Gold   scalper ") == {"26103": "Gold scalper"}
    names.set("7", "x" * 80)
    assert len(MagicStore(path).all()["7"]) == 40
    assert for_trades(names.all(), [{"magic": 26103}, {"magic": 0}]) == {"26103": "Gold scalper"}
    assert names.set("7", " ") == {"26103": "Gold scalper"}
    for bad in ("0", "abc", "", "1;2", "1" * 30):
        with pytest.raises(ValueError):
            names.set(bad, "name")


def test_new_tables_leave_the_notes_alone(tmp_path):
    from app.store import JournalStore

    path = tmp_path / "journal.sqlite"
    JournalStore(path).upsert("1:2", "kept", ["a"], 4)
    StopStore(path), MagicStore(path)
    assert JournalStore(path).all_notes()["1:2"]["note"] == "kept"
    tables = {row[0] for row in sqlite3.connect(path).execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert tables == {"notes", "stops", "magic_names"}
