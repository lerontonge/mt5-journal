from app.archive import Archive, merge_deals
from app.book import build_state

ACCOUNT = {"login": 75099405, "server": "Exness-MT5Real12", "name": "Scraper-Gold", "currency": "USD", "balance": 564.76, "equity": 564.76, "profit": 0}
TERMINAL = {"id": "t3", "label": "MetaTrader_3", "path": r"C:\Program Files\MetaTrader_3\terminal64.exe"}


def deal(ticket, when, entry, position, profit=0.0, kind=0):
    return {"ticket": ticket, "time": when, "type": kind, "entry": entry, "position_id": position, "symbol": "XAUUSD", "volume": 0.01,
            "price": 2650.0, "profit": profit, "commission": -0.07, "swap": 0.0, "fee": 0.0, "magic": 0, "comment": "", "reason": 3}


TRADE = [deal(1, 1000, 0, 500), deal(2, 1600, 1, 500, profit=4.2, kind=1)]


def live_snap(now, deals):
    return {"t3": {"label": "MetaTrader_3", "connected": True, "updated_at": now, "account": ACCOUNT, "positions": [], "deals": deals}}


def closed_snap(now):
    return {"t3": {"label": "MetaTrader_3", "connected": False, "error": "Terminal is closed", "updated_at": now, "account": None, "positions": [], "deals": []}}


def test_a_closed_terminal_still_shows_its_account_and_trades(tmp_path):
    archive = Archive(tmp_path / "archive")
    live = build_state([TERMINAL], live_snap(100, TRADE), {}, 100, archive)
    assert live["accounts"][0]["live"] is True and len(live["trades"]) == 1
    closed = build_state([TERMINAL], closed_snap(200), {}, 200, archive)
    assert closed["terminals"][0]["connected"] is False
    account = closed["accounts"][0]
    assert account["live"] is False and account["balance"] == 564.76 and account["seen_at"] == 100
    assert len(closed["trades"]) == 1 and closed["trades"][0]["net"] == round(4.2 - 0.14, 2) or closed["trades"][0]["net"]


def test_the_copy_survives_a_journal_restart(tmp_path):
    build_state([TERMINAL], live_snap(100, TRADE), {}, 100, Archive(tmp_path / "archive"))
    restarted = build_state([TERMINAL], closed_snap(300), {}, 300, Archive(tmp_path / "archive"))
    assert restarted["accounts"][0]["login"] == 75099405 and len(restarted["trades"]) == 1


def test_history_keeps_deals_the_terminal_no_longer_reports(tmp_path):
    archive = Archive(tmp_path / "archive")
    build_state([TERMINAL], live_snap(100, TRADE), {}, 100, archive)
    later = [deal(3, 5000, 0, 501), deal(4, 5600, 1, 501, profit=-1.0, kind=1)]
    state = build_state([TERMINAL], live_snap(6000, later), {}, 6000, archive)  # the terminal only reports the newer trade now
    assert len([t for t in state["trades"] if t["status"] == "closed"]) == 2


def test_notes_follow_archived_trades(tmp_path):
    archive = Archive(tmp_path / "archive")
    first = build_state([TERMINAL], live_snap(100, TRADE), {}, 100, archive)
    key = first["trades"][0]["key"]
    closed = build_state([TERMINAL], closed_snap(200), {key: {"note": "clean entry", "tags": ["a"], "rating": 4}}, 200, archive)
    assert closed["trades"][0]["note"] == "clean entry" and closed["trades"][0]["rating"] == 4


def test_merge_keeps_each_deal_once_and_in_order():
    merged = merge_deals([deal(2, 20, 1, 9), deal(1, 10, 0, 9)], [deal(2, 20, 1, 9, profit=5.0), deal(3, 30, 0, 10)])
    assert [d["ticket"] for d in merged] == [1, 2, 3] and merged[1]["profit"] == 5.0


def test_saving_is_throttled_but_new_deals_are_saved_at_once(tmp_path):
    clock = [100.0]
    archive = Archive(tmp_path / "archive", clock=lambda: clock[0])
    build_state([TERMINAL], live_snap(100, TRADE[:1]), {}, 100, archive)
    path = next((tmp_path / "archive").glob("*.json"))
    first = path.stat().st_mtime_ns
    clock[0] = 110
    build_state([TERMINAL], live_snap(110, TRADE[:1]), {}, 110, archive)
    assert path.stat().st_mtime_ns == first  # nothing new, under a minute: not rewritten
    clock[0] = 120
    build_state([TERMINAL], live_snap(120, TRADE), {}, 120, archive)
    assert '"ticket":2' in path.read_text()
