import sqlite3
import threading
import urllib.error

import pytest

pytest.importorskip("httpx")  # FastAPI's test client needs it

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.investments import InvestStore, PriceFeed, install_error_handler, make_router
from app.prices import Quote
from tests.test_prices import BINANCE_BTC, NASDAQ_ANT, SINCE, YAHOO_ANT, fake

NOW = 1795820000  # Fri 27 Nov 2026, evening UTC
ANT_BUY = {"symbol": "ant", "name": "Anthropic", "kind": "stock", "platform": "Binance", "side": "buy",
           "quantity": 6.477435897, "price": 78.04, "fee": 0, "currency": "usd", "time": SINCE, "note": ""}


class Clock:
    def __init__(self, now=NOW):
        self.now = now

    def __call__(self):
        return self.now


def build(tmp_path, routes, calls=None, clock=None):
    clock = clock or Clock()
    store = InvestStore(tmp_path / "journal.sqlite")
    app = FastAPI()
    install_error_handler(app)
    app.include_router(make_router(store, clock=clock, fetch=fake(routes, calls)))
    return TestClient(app), store, clock


def put_ant(store):
    store.add(dict(ANT_BUY, symbol="ANT", currency="USD"))


def ant(data):
    return next(item for item in data["portfolio"]["positions"] if item["symbol"] == "ANT")


def test_refresh_prices_the_holding_and_draws_the_days_between(tmp_path):
    client, store, _ = build(tmp_path, {"chart/ANT": YAHOO_ANT})
    client.post("/api/investments/transactions", json=ANT_BUY)
    data = client.post("/api/investments/refresh").json()
    position = ant(data)
    assert data["refresh"]["ran"] and data["refresh"]["updated"] == ["ANT"] and data["refresh"]["failed"] == []
    assert position["price"] == pytest.approx(91.88) and position["price_source"] == "auto" and position["price_from"] == "yahoo"
    assert position["value"] == pytest.approx(6.477435897 * 91.88)
    assert data["sources"]["ANT"]["ok"] is True and data["sources"]["ANT"]["source"] == "yahoo"
    # closes for 23, 24 and 25 Nov are kept, so the chart has a point for each day the page was not open
    assert len([p for p in store.prices() if p["source"] == "yahoo"]) == 4
    assert len(data["portfolio"]["history"]["USD"]) >= 5


def test_refresh_is_throttled_unless_forced(tmp_path):
    calls = []
    client, _, clock = build(tmp_path, {"chart/ANT": YAHOO_ANT}, calls)
    client.post("/api/investments/transactions", json=ANT_BUY)
    assert client.post("/api/investments/refresh").json()["refresh"]["ran"] is True
    made = len(calls)
    again = client.post("/api/investments/refresh").json()["refresh"]
    assert again["ran"] is False and again["reason"] == "recent" and len(calls) == made
    forced = client.post("/api/investments/refresh", json={"force": True}).json()["refresh"]
    assert forced["ran"] is True and len(calls) > made
    clock.now += 31  # the gap has passed
    calls.clear()
    assert client.post("/api/investments/refresh").json()["refresh"]["ran"] is True and calls


def test_nothing_is_fetched_until_asked(tmp_path):
    calls = []
    client, _, _ = build(tmp_path, {"chart/ANT": YAHOO_ANT}, calls)
    client.post("/api/investments/transactions", json=ANT_BUY)
    client.get("/api/investments")
    client.put("/api/investments/price", json={"symbol": "ANT", "price": 90})
    assert calls == []


def test_manual_holdings_are_left_alone(tmp_path):
    calls = []
    client, _, _ = build(tmp_path, {"chart/ANT": YAHOO_ANT}, calls)
    client.post("/api/investments/transactions", json=ANT_BUY)
    client.put("/api/investments/source", json={"symbol": "ant", "mode": "manual"})
    data = client.post("/api/investments/refresh", json={"force": True}).json()
    assert calls == [] and data["refresh"]["updated"] == [] and ant(data)["price_source"] == "trade"
    assert data["sources"]["ANT"]["mode"] == "manual"


def test_ticker_override_is_what_gets_looked_up(tmp_path):
    calls = []
    client, _, _ = build(tmp_path, {"chart/ANT?": YAHOO_ANT}, calls)
    client.post("/api/investments/transactions", json=dict(ANT_BUY, symbol="anthropic"))
    failed = client.post("/api/investments/refresh", json={"force": True}).json()
    assert failed["refresh"]["failed"][0]["symbol"] == "ANTHROPIC" and "chart/ANTHROPIC" in calls[0]
    client.put("/api/investments/source", json={"symbol": "anthropic", "mode": "auto", "ticker": " ant "})
    calls.clear()
    data = client.post("/api/investments/refresh", json={"force": True}).json()
    assert data["sources"]["ANTHROPIC"]["ticker"] == "ANT"
    assert "chart/ANT?" in calls[0]
    assert data["portfolio"]["positions"][0]["price"] == pytest.approx(91.88)


def test_a_failed_lookup_keeps_the_old_price_and_says_why(tmp_path):
    routes = {"chart/ANT": urllib.error.URLError("offline"), "api.nasdaq.com": urllib.error.URLError("offline")}
    client, _, _ = build(tmp_path, routes)
    client.post("/api/investments/transactions", json=ANT_BUY)
    client.put("/api/investments/price", json={"symbol": "ANT", "price": 80, "time": NOW - 3600})
    data = client.post("/api/investments/refresh").json()
    assert data["refresh"]["updated"] == [] and data["refresh"]["failed"][0]["symbol"] == "ANT"
    source = data["sources"]["ANT"]
    assert source["ok"] is False and "Yahoo Finance" in source["error"] and "Nasdaq" in source["error"]
    assert ant(data)["price"] == 80 and ant(data)["price_source"] == "manual"


def test_a_source_that_raises_something_odd_still_leaves_the_page_working(tmp_path):
    def broken(url):
        raise RuntimeError("boom")

    store = InvestStore(tmp_path / "journal.sqlite")
    app = FastAPI()
    install_error_handler(app)
    app.include_router(make_router(store, clock=Clock(), fetch=broken))
    client = TestClient(app)
    client.post("/api/investments/transactions", json=ANT_BUY)
    response = client.post("/api/investments/refresh")
    assert response.status_code == 200 and response.json()["sources"]["ANT"]["ok"] is False


def test_fallback_to_the_next_source_is_reported_as_that_source(tmp_path):
    client, _, _ = build(tmp_path, {"chart/ANT": urllib.error.HTTPError("u", 429, "slow down", {}, None),
                                    "api.nasdaq.com/api/quote/ANT/info?assetclass=stocks": NASDAQ_ANT})
    client.post("/api/investments/transactions", json=ANT_BUY)
    data = client.post("/api/investments/refresh").json()
    assert ant(data)["price_from"] == "nasdaq" and ant(data)["price"] == pytest.approx(91.88)
    assert data["sources"]["ANT"]["ok"] is True


def test_closed_positions_are_not_looked_up(tmp_path):
    calls = []
    client, _, _ = build(tmp_path, {"chart/ANT": YAHOO_ANT}, calls)
    client.post("/api/investments/transactions", json=ANT_BUY)
    client.post("/api/investments/transactions", json=dict(ANT_BUY, side="sell", price=85, time=SINCE + 3600))
    data = client.post("/api/investments/refresh", json={"force": True}).json()
    assert calls == [] and data["portfolio"]["positions"] == []


def test_crypto_goes_to_binance_first(tmp_path):
    calls = []
    client, _, _ = build(tmp_path, {"api/v3/ticker/price?symbol=BTCUSDT": BINANCE_BTC}, calls)
    client.post("/api/investments/transactions", json=dict(ANT_BUY, symbol="btc", name="Bitcoin", kind="crypto",
                                                           quantity=0.01, price=58000, currency="usdt"))
    data = client.post("/api/investments/refresh").json()
    position = data["portfolio"]["positions"][0]
    assert position["price"] == pytest.approx(59805.28) and position["price_from"] == "binance"
    assert "binance" in calls[0]


def test_a_holding_in_another_currency_refuses_a_dollar_price(tmp_path):
    client, _, _ = build(tmp_path, {"chart/ANT": YAHOO_ANT})
    client.post("/api/investments/transactions", json=dict(ANT_BUY, currency="eur"))
    data = client.post("/api/investments/refresh").json()
    assert data["refresh"]["failed"] and "quoted in USD" in data["sources"]["ANT"]["error"]
    assert ant(data)["price"] == 78.04


def test_source_settings_are_validated(tmp_path):
    client, _, _ = build(tmp_path, {})
    client.post("/api/investments/transactions", json=ANT_BUY)
    assert client.put("/api/investments/source", json={"symbol": "NOPE", "mode": "auto"}).status_code == 400
    for bad in ({"mode": "sometimes"}, {"ticker": "has space"}, {"ticker": "a/b"}, {"ticker": "x" * 40}, {"symbol": "bad name"}):
        assert client.put("/api/investments/source", json=dict({"symbol": "ANT", "mode": "auto"}, **bad)).status_code in (400, 422), bad
    ok = client.put("/api/investments/source", json={"symbol": "ant", "mode": "AUTO", "ticker": "BTC-USD"}).json()
    assert ok["sources"]["ANT"] == {"mode": "auto", "ticker": "BTC-USD", "ok": None, "error": "", "checked_at": None, "source": ""}


def test_settings_follow_the_holding_when_it_is_deleted(tmp_path):
    client, store, _ = build(tmp_path, {})
    created = client.post("/api/investments/transactions", json=ANT_BUY).json()
    client.put("/api/investments/source", json={"symbol": "ANT", "mode": "manual", "ticker": "ANT"})
    client.delete(f"/api/investments/transactions/{created['transactions'][0]['id']}")
    assert store.settings() == {}


def test_a_typed_price_is_never_replaced_by_a_close_and_a_close_is_replaced_by_a_newer_one(tmp_path):
    store = InvestStore(tmp_path / "journal.sqlite")
    put_ant(store)
    day_two = SINCE + 86400
    store.set_price("ANT", 70.0, day_two)  # typed by hand for 24 Nov
    quote = Quote(91.88, "USD", NOW - 100, "yahoo", [(SINCE + 3600, 87.0), (day_two + 7200, 81.0)])
    store.save_quote("ANT", quote, SINCE)
    assert 70.0 in {p["price"] for p in store.prices()} and 81.0 not in {p["price"] for p in store.prices()}
    assert 87.0 in {p["price"] for p in store.prices()} and 91.88 in {p["price"] for p in store.prices()}
    # a newer close for the same day replaces the earlier automatic one
    store.save_quote("ANT", Quote(92.0, "USD", NOW - 50, "yahoo", [(SINCE + 7200, 88.0)]), SINCE)
    prices = {p["price"] for p in store.prices()}
    assert 88.0 in prices and 87.0 not in prices and 92.0 in prices and 91.88 not in prices


def test_a_newer_typed_price_beats_a_fetched_one_for_the_same_day(tmp_path):
    store = InvestStore(tmp_path / "journal.sqlite")
    put_ant(store)
    store.set_price("ANT", 99.0, NOW)  # typed just now
    store.save_quote("ANT", Quote(91.88, "USD", NOW - 600, "yahoo"), SINCE)
    assert [p["price"] for p in store.prices() if p["time"] == NOW] == [99.0]


def test_an_older_database_gets_the_source_column(tmp_path):
    path = tmp_path / "journal.sqlite"
    old = sqlite3.connect(path)
    old.execute("CREATE TABLE invest_price (symbol TEXT NOT NULL, day TEXT NOT NULL, time INTEGER NOT NULL, price REAL NOT NULL, PRIMARY KEY (symbol, day))")
    old.execute("INSERT INTO invest_price VALUES ('ANT', '2026-11-24', 1795540000, 80.5)")
    old.commit()
    old.close()
    store = InvestStore(path)
    assert store.prices() == [{"symbol": "ANT", "time": 1795540000, "price": 80.5, "source": "manual"}]
    InvestStore(path)  # opening it again is harmless


def test_only_one_refresh_runs_at_a_time(tmp_path):
    store = InvestStore(tmp_path / "journal.sqlite")
    put_ant(store)
    started, release = threading.Event(), threading.Event()

    def slow(url):
        started.set()
        release.wait(5)
        return YAHOO_ANT

    feed = PriceFeed(store, Clock(), slow)
    first = []
    worker = threading.Thread(target=lambda: first.append(feed.refresh()))
    worker.start()
    assert started.wait(5)
    assert feed.refresh(force=True) == {"ran": False, "reason": "busy", "updated": [], "failed": []}
    release.set()
    worker.join(5)
    assert first[0]["ran"] and first[0]["updated"] == ["ANT"]
