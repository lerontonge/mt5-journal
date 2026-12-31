import json
from datetime import datetime, timedelta, timezone

import pytest

from app.alerts import Alerts, RiskLimits, closed_drawdown
from app.auth import UserStore
from app.brokerclock import BrokerClock
from app.notify import NotifyStore, render

TZ = timezone(timedelta(hours=-4))  # La Paz


def at(y, m, d, hh, mm=0):
    return datetime(y, m, d, hh, mm, tzinfo=TZ).timestamp()


def closed(key, login, net, when, symbol="XAUUSD", magic=777):
    return {"key": key, "login": login, "status": "closed", "net": net, "close_time": when, "symbol": symbol, "magic": magic}


def opened(key, login, floating, symbol="NAS100"):
    return {"key": key, "login": login, "status": "open", "net": floating, "floating": floating, "symbol": symbol, "magic": 777}


@pytest.fixture
def world(tmp_path):
    users = UserStore(tmp_path)
    admin, _ = users.setup("LT", "1234")
    bob = users.add("Bob", "1111", accounts=[2])
    store = NotifyStore(tmp_path / "j.sqlite")
    now = [at(2026, 12, 16, 10)]
    state = {
        "accounts": [
            {"login": 1, "name": "Main", "balance": 10_000.0, "equity": 10_000.0, "currency": "USD"},
            {"login": 2, "name": "Prop", "balance": 5_000.0, "equity": 5_000.0, "currency": "USD"},
        ],
        "trades": [],
    }
    pushed = []
    alerts = Alerts(store, users, lambda: state, tmp_path, push=pushed.append, clock=lambda: now[0], tz=TZ)
    return dict(users=users, admin=admin, bob=bob, store=store, now=now, state=state, alerts=alerts, pushed=pushed, tmp=tmp_path)


def titles(world, who="admin"):
    user = world["users"].get(world[who]["id"])
    return [item["title"] for item in world["store"].for_user(user)]


def test_limits_are_checked_and_saved(tmp_path):
    limits = RiskLimits(tmp_path / "risk.json")
    assert limits.all() == {}
    limits.set(1, 500, 10)
    limits.set(2, None, 5.5)
    assert limits.all() == {"1": {"daily_loss": 500.0, "drawdown_pct": 10.0}, "2": {"drawdown_pct": 5.5}}
    limits.set(2, None, None)  # both off: the account has no limits
    assert limits.all() == {"1": {"daily_loss": 500.0, "drawdown_pct": 10.0}}
    with pytest.raises(ValueError):
        limits.set(1, -5, None)
    with pytest.raises(ValueError):
        limits.set(1, None, 150)


def test_daily_loss_warns_then_hits_once_a_day(world):
    a, state, now = world["alerts"], world["state"], world["now"]
    a.limits.set(1, 500, None)
    yesterday = at(2026, 12, 15, 15)
    state["trades"] = [closed("1:1", 1, -900, yesterday)]  # yesterday's loss does not count today
    assert a.check() == []
    state["trades"].append(closed("1:2", 1, -300, at(2026, 12, 16, 9)))
    state["accounts"][0]["equity"] = 10_000 - 110  # open trades -110: today -410 = 82% of the limit
    ids = a.check()
    assert len(ids) == 1 and world["pushed"] == ids
    assert titles(world)[0] == "Daily loss warning on 1 Main: -$410.00 of -$500.00"
    assert a.check() == []  # said once
    state["accounts"][0]["equity"] = 10_000 - 250  # -550: hit
    assert len(a.check()) == 1
    assert titles(world)[0] == "Daily loss limit hit on 1 Main: -$550.00 of -$500.00"
    state["accounts"][0]["equity"] = 10_000 - 120  # recovers a bit and falls again: nothing more today
    a.check()
    state["accounts"][0]["equity"] = 10_000 - 400
    assert a.check() == []
    # Bob may only see account 2: not told about account 1
    assert titles(world, "bob") == []
    # next day starts fresh (yesterday's trades no longer count)
    now[0] = at(2026, 12, 17, 9)
    state["accounts"][0]["equity"] = 10_000 - 450  # 90%
    assert len(a.check()) == 1
    assert titles(world)[0].startswith("Daily loss warning on 1 Main: -$450.00")


def deal(when, amount, kind=0, comment=""):
    return {"time": when, "type": kind, "profit": amount, "comment": comment}


def test_drawdown_counts_closed_trades_and_rearms_after_recovery(world):
    a, state = world["alerts"], world["state"]
    a.limits.set(2, None, 10)
    deals = [deal(at(2026, 12, 15, 9), 5_000, 2)]
    a.deals = lambda login: deals if login == 2 else []

    def close(amount):
        deals.append(deal(at(2026, 12, 16, 9, len(deals)), amount))
        state["accounts"][1]["balance"] += amount
        state["accounts"][1]["equity"] = state["accounts"][1]["balance"]
        return a.check()

    state["accounts"][1]["equity"] = 3_000  # open trades 40% down: not a closed loss
    assert a.check() == []
    assert len(close(-420)) == 1  # 8.4% of the 5,000 at midnight
    assert titles(world, "bob")[0] == "Drawdown warning on 2 Prop: 8.4% (limit 10%)"
    user = world["users"].get(world["bob"]["id"])
    assert world["store"].for_user(user)[0]["body"] == "Closed trades -$420.00 from the highest midnight balance · Balance $4,580.00"
    assert len(close(-100)) == 1  # 10.4%: hit
    assert close(220) == []  # 6%: still above half the limit, nothing
    assert close(-200) == []  # not re-armed yet
    assert close(400) == []  # 2%: recovered
    assert len(close(-350)) == 1  # can warn again


@pytest.mark.parametrize(
    "deals, percent, peak",
    [
        ([], 0, 1_000),  # no history: today's balance is the peak
        ([deal(1, 1_000, 2), deal(2, 1_000), deal(3, -500)], 25, 2_000),
        ([deal(3, -500), deal(1, 1_000, 2), deal(2, 1_000)], 25, 2_000),  # any order
        ([deal(1, 1_000, 2), deal(2, -100), deal(3, 1_000, 2)], 5, 2_000),  # a deposit is not a recovery
        ([deal(1, 1_000, 2), deal(2, -100), deal(3, -450, 2)], 10, 500),  # a withdrawal is not a loss
        ([deal(1, 1_000, 2), deal(2, -100), deal(3, -900, 2)], 0, 0),  # emptied
        ([deal(1, 1_000, 2), deal(2, -1_000), deal(3, 500, 2), deal(4, -50)], 10, 500),  # lost it all, then started again
        ([deal(1, 1_000, 2), deal(2, 500, 3)], 0, 1_000),  # broker credit is not balance
        ([deal(1, 1_000, 2), deal(2, -100, 2, "Tax")], 10, 1_000),  # tax is a cost
    ],
)
def test_closed_drawdown(deals, percent, peak):
    balance = sum(d["profit"] for d in deals if d["type"] != 3) if deals else 1_000
    assert closed_drawdown(balance, deals, lambda ts: ts, 99) == pytest.approx((percent, peak))  # each deal on its own day


def test_the_peak_is_the_balance_at_midnight(world):
    a, state, now = world["alerts"], world["state"], world["now"]
    deals = [
        deal(at(2026, 12, 14, 9), 1_000, 2),
        deal(at(2026, 12, 15, 9), 500),  # 1,500 during the day...
        deal(at(2026, 12, 15, 15), -300),  # ...but 1,200 at midnight
        deal(at(2026, 12, 16, 9), 200),  # 1,400 today does not count yet
        deal(at(2026, 12, 16, 9, 30), -320),
    ]
    a.deals = lambda login: deals if login == 1 else []
    state["accounts"][0].update(balance=1_080.0, equity=1_080.0)

    def drawdown():
        row = a.risk_rows(state, now[0])[0]
        return row["drawdown"], row["peak"]

    assert drawdown() == (10.0, 1_200.0)
    deals.append(deal(at(2026, 12, 16, 9, 45), 420))
    state["accounts"][0].update(balance=1_500.0, equity=1_500.0)
    assert drawdown() == (0.0, 1_200.0)  # above it, but the day is not over
    now[0] = at(2026, 12, 17, 0, 1)
    assert drawdown() == (0.0, 1_500.0)  # midnight passed
    # a broker whose clock is 2 hours ahead: 1:30 AM on its clock on the 17th is still the 16th here
    now[0] = at(2026, 12, 17, 9)
    deals.append(deal(at(2026, 12, 17, 1, 30), 100))
    state["accounts"][0].update(balance=1_600.0, equity=1_600.0)
    assert drawdown() == (0.0, 1_500.0)
    a.offsets = lambda: {"1": 7200}
    assert drawdown() == (0.0, 1_600.0)


def test_old_figures_of_a_closed_terminal_say_nothing(world):
    a, state = world["alerts"], world["state"]
    a.limits.set(1, 100, None)
    state["accounts"][0].update(live=False, equity=9_000)
    assert a.check() == []
    rows = a.risk_rows(state, world["now"][0])
    assert rows[0]["today"] == -1000 and rows[0]["daily_used"] == 10


def test_restart_does_not_repeat(world, tmp_path):
    a, state = world["alerts"], world["state"]
    a.limits.set(1, 500, None)
    state["accounts"][0]["equity"] = 10_000 - 600
    assert len(a.check()) == 1
    again = Alerts(world["store"], world["users"], lambda: state, tmp_path, push=lambda i: None, clock=lambda: world["now"][0], tz=TZ)
    assert again.check() == []


def test_turning_risk_off_hides_and_stops_sending(world):
    a, state, store = world["alerts"], world["state"], world["store"]
    store.set_prefs(world["admin"]["id"], {"risk": False})
    a.limits.set(1, 100, None)
    state["accounts"][0]["equity"] = 9_800
    assert len(a.check()) == 1
    assert titles(world) == []


def test_daily_and_weekly_reports(world):
    a, state, now, store = world["alerts"], world["state"], world["now"], world["store"]
    admin = world["admin"]["id"]
    store.set_prefs(admin, {"daily_report": True, "weekly_report": True, "report_time": "18:00"})
    state["trades"] = [
        closed("1:1", 1, 80.1, at(2026, 12, 18, 9), "XAUUSD"),
        closed("1:2", 1, -30, at(2026, 12, 18, 11), "NAS100", magic=0),
        closed("2:1", 2, 25.5, at(2026, 12, 18, 12), "US500"),
        closed("1:3", 1, 200, at(2026, 12, 15, 10)),  # Tuesday: only in the week
        opened("1:9", 1, 12.5),
    ]
    state["accounts"][0]["equity"] = 10_012.5
    now[0] = at(2026, 12, 18, 17, 59)  # Friday, before the report time
    assert a.check() == []
    now[0] = at(2026, 12, 18, 18, 0)
    ids = a.check()
    assert len(ids) == 2  # the day and the week
    items = store.for_user(world["users"].get(admin))
    week, day = items[0], items[1]
    assert day["title"] == "Daily report · Fri Dec 18: +$75.60"
    assert day["body"].split("\n") == [
        "3 trades closed · 2 won (67%)",
        "Best XAUUSD +$80.10 · Worst NAS100 -$30.00",
        "Bots +$105.60 · Manual -$30.00",
        "1 Main: +$50.10 (2 trades)",
        "2 Prop: +$25.50 (1 trades)",
        "Open: 1 trade, +$12.50 floating",
        "Total balance $15,000.00",
    ]
    assert week["title"] == "Weekly report · Week of Dec 14: +$275.60"
    assert a.check() == []  # once
    # Bob does not get the admin's reports, and has none of his own
    assert titles(world, "bob") == []
    # Saturday: nothing
    now[0] = at(2026, 12, 19, 19)
    assert a.check() == []


def test_no_report_on_a_quiet_day(world):
    a, store, now = world["alerts"], world["store"], world["now"]
    store.set_prefs(world["admin"]["id"], {"daily_report": True, "report_time": "17:30"})
    now[0] = at(2026, 12, 16, 18)
    assert a.check() == []


class FakeNews:
    def __init__(self, events):
        self.events = events

    def calendar(self):
        return self.events


def test_news_heads_up(world):
    a, store, now = world["alerts"], world["store"], world["now"]
    cpi = at(2026, 12, 16, 8, 30)
    a.news_feed = FakeNews([
        {"id": "USD-cpi", "time": cpi, "currency": "USD", "title": "CPI m/m", "impact": "High", "forecast": "0.3%", "previous": "0.2%", "all_day": False},
        {"id": "USD-claims", "time": cpi, "currency": "USD", "title": "Unemployment Claims", "impact": "Medium", "all_day": False},
        {"id": "EUR-ecb", "time": cpi, "currency": "EUR", "title": "ECB Press Conference", "impact": "High", "all_day": False},
    ])
    now[0] = cpi - 20 * 60
    assert a.check() == []  # off by default
    store.set_prefs(world["admin"]["id"], {"news_alert": True, "news_minutes": 15})
    assert a.check() == []  # 20 minutes out
    now[0] = cpi - 14 * 60 - 30
    ids = a.check()
    assert len(ids) == 1
    item = store.for_user(world["users"].get(world["admin"]["id"]))[0]
    assert item["title"] == "In 15 min: USD CPI m/m"
    assert item["body"].startswith("High impact · at ") and item["body"].endswith("Forecast 0.3% · Previous 0.2%")
    now[0] = cpi - 60
    assert a.check() == []  # once
    assert titles(world, "bob") == []
    store.set_prefs(world["admin"]["id"], {"news_currencies": ["USD", "EUR"]})
    assert len(a.check()) == 1  # the ECB, now that EUR is followed


def test_extra_prefs_are_checked(world):
    store = world["store"]
    uid = world["admin"]["id"]
    prefs = store.prefs(uid)
    assert prefs["risk"] is True and prefs["daily_report"] is False and prefs["report_time"] == "00:00" and prefs["weekly_time"] == "18:00" and prefs["news_currencies"] == ["USD"]
    with pytest.raises(ValueError):
        store.set_prefs(uid, {"report_time": "25:00"})
    with pytest.raises(ValueError):
        store.set_prefs(uid, {"news_minutes": 0})
    out = store.set_prefs(uid, {"news_currencies": ["eur", "XXX", "USD"], "closed": False})
    assert out["news_currencies"] == ["USD", "EUR"] and out["closed"] is False
    assert store.prefs(uid)["news_currencies"] == ["USD", "EUR"]


def test_midnight_report_covers_the_day_that_ended(world):
    a, state, now, store = world["alerts"], world["state"], world["now"], world["store"]
    admin = world["admin"]["id"]
    store.set_prefs(admin, {"daily_report": True, "weekly_report": True})
    assert store.extra(admin)["report_time"] == "00:00" and store.extra(admin)["weekly_time"] == "18:00"
    state["accounts"][0].update(balance=10_170.0, equity=10_170.0)
    late = {**closed("1:2", 1, 100, at(2026, 12, 17, 23, 30)), "side": "long", "volume": 0.5, "open_time": at(2026, 12, 17, 21, 18),
            "open_price": 2650.1, "close_price": 2652.1, "exit": "take profit", "commission": -2.0, "r": 1.5}
    state["trades"] = [
        closed("1:0", 1, 40, at(2026, 12, 16, 23, 59)),  # the day before
        late,
        closed("1:3", 1, -30, at(2026, 12, 17, 9), "NAS100"),
        closed("1:4", 1, 60, at(2026, 12, 18, 1)),  # already the next day
    ]
    deals = {1: [
        {"time": at(2026, 12, 17, 9), "type": 1, "profit": -30.0},
        {"time": at(2026, 12, 17, 12), "type": 2, "profit": 500.0},
        {"time": at(2026, 12, 17, 13), "type": 3, "profit": 999.0},  # credit is not balance
        {"time": at(2026, 12, 17, 23, 30), "type": 1, "profit": 102.0, "commission": -2.0},
        {"time": at(2026, 12, 18, 1), "type": 1, "profit": 60.0},
    ]}
    a.deals = lambda login: deals.get(login, [])
    now[0] = at(2026, 12, 17, 23, 59)
    assert len(a.check()) == 1 and titles(world)[0] == "Daily report · Wed Dec 16: +$40.00"
    now[0] = at(2026, 12, 18, 0, 0) + 30  # the last deals are still coming in
    assert a.check() == []
    now[0] = at(2026, 12, 18, 9)  # the PC was asleep at midnight: still about Thursday only
    assert len(a.check()) == 1
    row = store._rows()[0]
    user = world["users"].get(admin)
    assert render(row, user)["title"] == "Daily report · Thu Dec 17: +$70.00"
    account = row["data"]["accounts"]["1"]
    assert (account["start"], account["balance"], account["cash"]) == (9540.0, 10110.0, 500.0)
    full = render(row, user, detail=True)
    assert full["title"] == "📅 Daily report · Thu Dec 17: +$70.00"
    assert full["body"].split("\n") == [
        "📊 2 trades · 1 won, 1 lost (50%)",
        "🏆 Best XAUUSD +$100.00",
        "👎 Worst NAS100 -$30.00",
        "💰 $14,540.00 → $15,110.00 (+0.48%)",
        "🏦 Deposits and withdrawals +$500.00",
        "",
        "🟢 Main: +$70.00 · $10,110.00",
        "⚪ Prop: no trades · $5,000.00",
    ]
    assert a.check() == []  # once
    now[0] = at(2026, 12, 18, 18)
    assert len(a.check()) == 1 and titles(world)[0].startswith("Weekly report")  # still Friday evening
    now[0] = at(2026, 12, 19, 0, 1)
    assert len(a.check()) == 1 and titles(world)[0] == "Daily report · Fri Dec 18: +$60.00"  # Friday's, sent on Saturday
    for day in (20, 21):  # nothing about Saturday or Sunday
        now[0] = at(2026, 12, day, 0, 5)
        assert a.check() == []
    state["trades"].append(closed("1:9", 1, 7, at(2026, 12, 20, 20)))
    now[0] = at(2026, 12, 22, 0, 5)
    a.check()
    assert titles(world)[0] == "Daily report · Mon Dec 21: +$7.00"  # Sunday evening belongs to Monday


def test_a_brokers_clock_does_not_move_a_trade_to_the_next_day(world):
    a, state, now, store = world["alerts"], world["state"], world["now"], world["store"]
    store.set_prefs(world["admin"]["id"], {"daily_report": True})
    a.offsets = lambda: {"1": 7200}
    state["trades"] = [
        closed("1:1", 1, 10, at(2026, 12, 18, 1)),  # stamped 1 AM Friday by the broker: 11 PM Thursday here
        closed("1:2", 1, 99, at(2026, 12, 17, 1)),  # 11 PM Wednesday
    ]
    now[0] = at(2026, 12, 18, 0, 1)
    assert len(a.check()) == 1
    assert titles(world)[0] == "Daily report · Thu Dec 17: +$10.00"


def test_an_account_closed_for_the_weekend_stays_in_the_balance(world):
    a, state = world["alerts"], world["state"]
    user = world["users"].get(world["admin"]["id"])
    state["accounts"][0].update(live=False, seen_at=at(2026, 12, 18, 17, 50))
    state["accounts"][1].update(live=False, seen_at=at(2026, 11, 1, 9))  # not used for weeks
    assert list(a.summary(state, user, at(2026, 12, 18, 0), at(2026, 12, 19, 0))) == ["1"]


def test_old_report_time_becomes_midnight_for_the_daily_one(world):
    store, uid = world["store"], world["admin"]["id"]

    def saved(data):
        store._conn.execute("INSERT OR REPLACE INTO notify_extra VALUES (?, ?)", (uid, json.dumps(data)))
        return store.extra(uid)

    old = saved({"daily_report": True, "report_time": "18:00"})
    assert (old["report_time"], old["weekly_time"]) == ("00:00", "18:00")
    chosen = saved({"daily_report": True, "report_time": "20:30"})  # picked on purpose: both stay
    assert (chosen["report_time"], chosen["weekly_time"]) == ("20:30", "20:30")
    store.set_prefs(uid, {"report_time": "18:00"})  # and 6 PM can be chosen again
    assert store.extra(uid)["report_time"] == "18:00"


def test_broker_clock(tmp_path):
    now = at(2026, 12, 17, 12)
    quotes = tmp_path / "quotes"
    quotes.mkdir()

    def write(tick, quiet, connected=True):
        snap = {"connected": connected, "updated_at": now, "account": {"login": 5}, "quotes": {
            "A": {"tick_time": tick, "quiet_for": quiet}, "STALE": {"tick_time": now - 9 * 86400, "quiet_for": None}}}
        (quotes / "a.json").write_text(json.dumps(snap))

    clock = BrokerClock(quotes, tmp_path / "broker-clock.json")
    write(now - 3600, 900)  # an old price says nothing about the clock
    assert clock.offsets() == {}
    write(now + 7198, 0.4)
    assert clock.offsets() == {"5": 7200}
    write(now, 0.4, connected=False)
    assert BrokerClock(quotes, tmp_path / "broker-clock.json").offsets() == {"5": 7200}  # remembered
