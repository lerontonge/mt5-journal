from datetime import datetime, timedelta, timezone

import pytest

from app.alerts import Alerts, RiskLimits
from app.auth import UserStore
from app.notify import NotifyStore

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


def test_drawdown_rearms_after_recovery(world):
    a, state = world["alerts"], world["state"]
    a.limits.set(2, None, 10)
    state["accounts"][1]["equity"] = 5_000 - 420  # 8.4% of 5,000
    assert len(a.check()) == 1
    assert titles(world, "bob")[0] == "Drawdown warning on 2 Prop: 8.4% (limit 10%)"
    state["accounts"][1]["equity"] = 5_000 - 520  # 10.4%: hit
    assert len(a.check()) == 1
    state["accounts"][1]["equity"] = 5_000 - 300  # 6%: still above half the limit, nothing
    assert a.check() == []
    state["accounts"][1]["equity"] = 5_000 - 500
    assert a.check() == []  # not re-armed yet
    state["accounts"][1]["equity"] = 5_000 - 100  # 2%: recovered
    assert a.check() == []
    state["accounts"][1]["equity"] = 5_000 - 450
    assert len(a.check()) == 1  # can warn again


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
    assert prefs["risk"] is True and prefs["daily_report"] is False and prefs["report_time"] == "18:00" and prefs["news_currencies"] == ["USD"]
    with pytest.raises(ValueError):
        store.set_prefs(uid, {"report_time": "25:00"})
    with pytest.raises(ValueError):
        store.set_prefs(uid, {"news_minutes": 0})
    out = store.set_prefs(uid, {"news_currencies": ["eur", "XXX", "USD"], "closed": False})
    assert out["news_currencies"] == ["USD", "EUR"] and out["closed"] is False
    assert store.prefs(uid)["news_currencies"] == ["USD", "EUR"]
