"""The kill switch, against a pretend MetaTrader. Nothing here touches a real terminal."""

import json
import threading
import time
from types import SimpleNamespace as NS

import pytest

from app import trading
from app.algo import AlgoButton
from app.killswitch import Busy, KillSwitch, run_kill
from tests.test_friday import FakeMT5

A, B = {"login": 1001, "server": "Test-Live"}, {"login": 1002, "server": "Test-Live"}
KEY_A, KEY_B = "1001@Test-Live", "1002@Test-Live"


class Terminal(FakeMT5):
    """One terminal. Like the real one, it refuses the Journal's orders while Algo Trading is off."""

    def __init__(self, account=A, algo=True):
        super().__init__()
        self.account, self.algo, self.presses, self.bot = account, algo, 0, None
        self.refuse = {}

    def account_info(self): return NS(**self.account)
    def terminal_info(self): return NS(trade_allowed=self.algo)

    def press(self, path):
        self.presses += 1
        self.algo = not self.algo

    def order_send(self, request):
        if not self.algo:
            return NS(retcode=10027, comment="AutoTrading disabled by client")
        ticket = request.get("order") or request.get("position")
        if self.refuse.get(ticket):
            return NS(retcode=self.refuse[ticket], comment="Refused")
        result = super().order_send(request)
        if self.bot:
            self.bot(self)
        return result

    def button(self, press=None): return AlgoButton(self, "x", press=press or self.press, settle=0.05)

    def kill(self, mode, work=True, press=None):
        return run_kill(self, self.button(press), {"mode": mode, "work": work, **A}, pause=lambda s: None)


def test_pause_deletes_orders_and_leaves_positions():
    mt5 = Terminal()
    result = mt5.kill("pause")
    assert result["ok"] and result["paused"] and not mt5.algo
    assert not mt5.orders and len(mt5.positions) == 3
    assert [i["ticket"] for i in result["items"]] == [11] and result["left"] == {"orders": [], "positions": [21, 22, 23]}
    assert mt5.sent[0]["comment"] == "Journal kill switch"


def test_close_also_closes_winners_and_losers():
    mt5 = Terminal()
    result = mt5.kill("close")
    assert result["ok"] and not mt5.algo and not mt5.orders and not mt5.positions
    assert {i["ticket"] for i in result["items"]} == {11, 21, 22, 23}


def test_closing_after_an_earlier_pause():
    mt5 = Terminal(algo=False)
    assert mt5.kill("close")["ok"]
    assert not mt5.positions and not mt5.algo and mt5.presses == 2  # on for the work, then off again


def test_nothing_to_do_never_switches_algo_trading_on():
    mt5 = Terminal(algo=False)
    mt5.orders = []
    assert mt5.kill("pause")["ok"] and mt5.presses == 0


def test_other_terminals_only_get_paused():
    mt5 = Terminal()
    assert mt5.kill("close", work=False)["ok"]
    assert not mt5.algo and not mt5.sent and mt5.orders and mt5.positions


def test_a_bot_that_puts_an_order_back():
    mt5 = Terminal()

    def again(terminal):
        terminal.bot = None
        terminal.orders.append(NS(ticket=99, symbol="XAUUSD", volume_current=0.1, price_open=2600.0))

    mt5.bot = again
    assert mt5.kill("pause")["ok"] and not mt5.orders and not mt5.algo


def test_a_bot_that_never_stops_still_ends_with_algo_trading_off():
    mt5 = Terminal()
    tickets = iter(range(100, 999))
    mt5.bot = lambda t: t.orders.append(NS(ticket=next(tickets), symbol="XAUUSD", volume_current=0.1, price_open=1.0))
    result = mt5.kill("pause")
    assert not mt5.algo and not result["ok"] and result["left"]["orders"]


def test_refused_closes_are_reported():
    mt5 = Terminal()
    mt5.refuse = {22: 10018, 23: 10004}
    result = mt5.kill("close")
    failed = {i["ticket"]: i["error"] for i in result["items"] if not i["ok"]}
    assert not result["ok"] and set(failed) == {22, 23} and result["left"]["positions"] == [22, 23]
    assert result["paused"] and not mt5.algo


def test_an_unreadable_account_is_not_an_empty_one():
    mt5 = Terminal()
    mt5.orders_get = lambda: None
    mt5.last_error = lambda: (-10004, "No IPC connection")
    result = mt5.kill("pause")
    assert not result["ok"] and "No IPC connection" in result["error"] and result["left"] is None
    assert not mt5.algo  # paused all the same


def test_wrong_account_is_left_alone():
    mt5 = Terminal(account=B)
    result = mt5.kill("close")
    assert not result["ok"] and "another account" in result["error"]
    assert mt5.algo and not mt5.sent and mt5.presses == 0


def test_a_press_that_does_nothing_is_reported_and_not_repeated():
    mt5, presses = Terminal(), []
    result = mt5.kill("pause", press=presses.append)
    assert not result["ok"] and not result["paused"] and result["pause_error"]
    assert not mt5.orders and len(presses) == 1  # a second press could undo a late first one


def test_a_late_press_is_waited_for():
    mt5, presses = Terminal(), []
    button = mt5.button(presses.append)
    assert button.set(False)
    mt5.algo = False  # the terminal wakes up
    assert button.set(False) is None and len(presses) == 1


# --- the server side -----------------------------------------------------------------------------
class Desk:
    """Terminals with their workers, as the server sees them."""

    def __init__(self, tmp_path, terminals):
        self.dir, self.terminals, self.stop = tmp_path, terminals, threading.Event()
        self.known, self.rows = {}, []
        for name, mt5 in terminals.items():
            threading.Thread(target=self.work, args=(name, mt5), daemon=True).start()

    def work(self, name, mt5):
        while not self.stop.is_set():
            trading.process_commands(mt5, self.dir / "commands" / name, kill=lambda c: run_kill(mt5, mt5.button(), c, pause=lambda s: None))
            time.sleep(0.02)

    def snapshots(self):
        return {name: {"label": name, "path": name, "connected": True, "updated_at": time.time(), "account": mt5.account,
                       "positions": [{}] * len(mt5.positions), "orders": len(mt5.orders), "algo": mt5.algo}
                for name, mt5 in self.terminals.items()}

    def state(self):
        accounts = [{**a, "name": "", "demo": False} for a in (A, B)]
        return {"accounts": accounts, "terminals": self.rows, "known_terminals": self.known}

    def switch(self, **extra):
        return KillSwitch(self.dir, self.state, self.snapshots, **{"start_wait": 3, "finish_wait": 3, "running_fn": lambda path: True, **extra})


def finish(switch):
    for _ in range(200):
        if not switch.report()["running"]:
            return switch.report()
        time.sleep(0.05)
    raise AssertionError("still running")


def test_every_terminal_of_the_account_and_no_other(tmp_path):
    t1, t2, t3 = Terminal(), Terminal(), Terminal(account=B)
    desk = Desk(tmp_path, {"t1": t1, "t2": t2, "t3": t3})
    switch = desk.switch()
    switch.start("close", [KEY_A], "Test")
    row = finish(switch)["accounts"][0]
    desk.stop.set()
    assert row["ok"] and {t["label"] for t in row["terminals"]} == {"t1", "t2"} and all(t["paused"] for t in row["terminals"])
    assert not t1.algo and not t2.algo and not t2.sent  # the work was done once
    assert t3.algo and not t3.sent and t3.positions  # not confirmed, not touched
    assert "Test pressed the kill switch (close)" in (tmp_path / "logs" / "kill.log").read_text()


def test_all_accounts(tmp_path):
    t1, t3 = Terminal(), Terminal(account=B)
    desk = Desk(tmp_path, {"t1": t1, "t3": t3})
    switch = desk.switch()
    switch.start("pause", [KEY_A, KEY_B], "Test")
    report = finish(switch)
    desk.stop.set()
    assert all(row["ok"] for row in report["accounts"]) and not t1.orders and not t3.orders and len(t3.positions) == 3
    assert json.loads((tmp_path / "kill-last.json").read_text())["accounts"][1]["login"] == 1002


def test_resume_only_what_the_kill_switch_stopped(tmp_path):
    t1, t2, t3 = Terminal(), Terminal(algo=False), Terminal(account=B)
    desk = Desk(tmp_path, {"t1": t1, "t2": t2, "t3": t3})
    switch = desk.switch()
    with pytest.raises(ValueError):
        switch.start("resume", [KEY_A], "Test")  # nothing was stopped yet
    switch.start("close", [KEY_A], "Test")
    finish(switch)
    switch = desk.switch()  # remembered across a restart of the Journal
    assert {t["label"]: t["resume"] for t in switch.accounts()[0]["terminals"]} == {"t1": True, "t2": False}
    sent = len(t1.sent)
    switch.start("resume", [KEY_A], "Test")
    row = finish(switch)["accounts"][0]
    desk.stop.set()
    assert row["ok"] and row["terminals"] == [{"label": "t1", "paused": False}]
    assert t1.algo and not t2.algo and len(t1.sent) == sent and t3.presses == 0  # t2 was off before: it stays off
    assert not any(t["resume"] for t in switch.accounts()[0]["terminals"])


def test_a_second_press_keeps_the_way_back_and_your_own_press_ends_it(tmp_path):
    t1 = Terminal()
    desk = Desk(tmp_path, {"t1": t1})
    switch = desk.switch()
    for mode in ("pause", "close"):  # paused first, closed later
        switch.start(mode, [KEY_A], "Test")
        assert finish(switch)["accounts"][0]["ok"]
    desk.stop.set()
    assert switch.accounts()[0]["terminals"][0]["resume"]
    t1.algo = True  # you press it in MetaTrader
    switch._paused["t1"]["at"] -= 60
    assert not switch.accounts()[0]["terminals"][0]["resume"]
    t1.algo = False  # and off again: your choice, not the kill switch
    assert not switch.accounts()[0]["terminals"][0]["resume"]


def test_resume_leaves_another_account_alone():
    mt5 = Terminal(account=B, algo=False)
    assert not mt5.kill("resume")["ok"] and not mt5.algo and mt5.presses == 0


def test_a_silent_terminal_can_not_act_later(tmp_path):
    desk = Desk(tmp_path, {})
    desk.terminals = {"t1": Terminal()}  # connected, but its worker never picks anything up
    switch = desk.switch(start_wait=0.3)
    switch.start("close", [KEY_A], "Test")
    with pytest.raises(Busy):
        switch.start("close", [KEY_A], "Test")
    row = finish(switch)["accounts"][0]
    assert not row["ok"] and "Nothing was done" in " ".join(row["errors"])
    assert not list((tmp_path / "commands" / "t1").iterdir())


def test_an_expired_command_is_not_run(tmp_path):
    folder = tmp_path / "commands" / "t1"
    folder.mkdir(parents=True)
    (folder / "k.json").write_text(json.dumps({"id": "k", "action": "kill", "mode": "close", "created": time.time() - 30, "expires": time.time() - 10, "work": True, **A}))
    trading.process_commands(None, folder, kill=lambda command: 1 / 0)
    assert "too old" in json.loads((folder / "k.result").read_text())["error"]


def test_offline_and_unconnected_terminals_are_named(tmp_path):
    desk = Desk(tmp_path, {"t1": Terminal()})
    desk.known, desk.rows = {"p2": "1001"}, [{"path": "p2", "label": "MT5_2", "connected": False}]
    switch = desk.switch()
    switch.start("pause", [KEY_A, KEY_B], "Test")
    first, second = finish(switch)["accounts"]
    desk.stop.set()
    assert not first["ok"] and "MT5_2 is open but not connected" in first["errors"][0]
    assert not second["ok"] and "nothing was done" in second["errors"][0]


def test_an_interrupted_run_is_not_resumed(tmp_path):
    (tmp_path / "kill-last.json").write_text(json.dumps({"running": True, "accounts": [{"running": True, "errors": []}]}))
    report = Desk(tmp_path, {}).switch().report()
    assert not report["running"] and "Check MetaTrader" in report["accounts"][0]["errors"][0]
    assert not (tmp_path / "commands").exists()


def test_unknown_accounts_and_options_are_refused(tmp_path):
    switch = Desk(tmp_path, {}).switch()
    for mode, keys in (("explode", [KEY_A]), ("pause", []), ("pause", ["9@x"])):
        with pytest.raises(ValueError):
            switch.start(mode, keys, "Test")
    assert switch.report() is None


def test_only_an_admin_who_confirmed():
    from fastapi import HTTPException
    from app import main

    calls = []
    main_switch, main.kill_switch = main.kill_switch, NS(start=lambda *a: calls.append(a) or {}, accounts=list, report=lambda: None)
    try:
        def ask(admin, confirmed):
            request = NS(state=NS(user={"admin": admin, "name": "Test"}))
            return main.press_kill(main.KillIn(mode="pause", accounts=[KEY_A], confirmed=confirmed), request)

        for admin, confirmed, status in ((False, True, 403), (True, False, 400)):
            with pytest.raises(HTTPException) as error:
                ask(admin, confirmed)
            assert error.value.status_code == status
        assert not calls
        ask(True, True)
        assert calls == [("pause", [KEY_A], "Test")]
    finally:
        main.kill_switch = main_switch
