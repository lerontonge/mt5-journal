import json
import urllib.error

import pytest

from app.prices import PriceError, compatible, explain, fetch_quote, nasdaq, utc_day, yahoo

NOW = 1795820000  # Fri 27 Nov 2026, evening UTC
SINCE = 1795450000  # the Monday the first trade was made

# The real answers, as read from the browser on the user's PC.
YAHOO_ANT = json.dumps({"chart": {"result": [{"meta": {
    "currency": "USD", "symbol": "ANT", "exchangeName": "NMS", "regularMarketTime": 1795802401, "regularMarketPrice": 91.88},
    "timestamp": [1795098600, 1795185000, 1795444200, 1795530600, 1795617000, 1795789800],
    "indicators": {"quote": [{"close": [97.16999816894531, 88.91000366210938, 87.63999938964844, 81.91000366210938, 82.79000091552734, 91.87999725341797]}]}}],
    "error": None}})
NASDAQ_ANT = json.dumps({"data": {"symbol": "ANT", "primaryData": {"lastSalePrice": "$91.88", "currency": None}}, "status": {"rCode": 200}})
BINANCE_BTC = json.dumps({"symbol": "BTCUSDT", "price": "59805.28000000"})
COINBASE_BTC = json.dumps({"data": {"base": "BTC", "currency": "USD", "amount": "59790.10"}})


def fake(routes, calls=None):
    """A get(url) that answers from a {url fragment: text or exception} table."""
    def get(url):
        if calls is not None:
            calls.append(url)
        for fragment, answer in routes.items():
            if fragment in url:
                if isinstance(answer, Exception):
                    raise answer
                return answer
        raise urllib.error.HTTPError(url, 404, "not found", {}, None)
    return get


def test_yahoo_reads_price_time_currency_and_earlier_closes():
    quote = yahoo("ANT", SINCE, fake({"chart/ANT": YAHOO_ANT}), NOW)
    assert quote.price == pytest.approx(91.88) and quote.currency == "USD" and quote.source == "yahoo"
    assert quote.time == 1795802401
    days = [utc_day(t) for t, _ in quote.history]
    assert days == ["2026-11-19", "2026-11-20", "2026-11-23", "2026-11-24", "2026-11-25"]  # today's bar is the live price
    assert [round(v, 2) for _, v in quote.history] == [97.17, 88.91, 87.64, 81.91, 82.79]


def test_yahoo_asks_by_date_not_by_range_name():
    calls = []
    yahoo("ANT", SINCE, fake({"chart/ANT": YAHOO_ANT}, calls), NOW)
    assert f"period1={SINCE - 3 * 86400}" in calls[0] and "period2=" in calls[0] and "range=" not in calls[0]


def test_yahoo_ticker_is_url_encoded():
    calls = []
    with pytest.raises(PriceError):
        yahoo("A B/C", SINCE, fake({"chart/": json.dumps({"chart": {"result": None, "error": None}})}, calls), NOW)
    assert "chart/A%20B%2FC?" in calls[0]


def test_yahoo_london_pence_become_pounds():
    body = json.dumps({"chart": {"result": [{"meta": {"currency": "GBp", "regularMarketPrice": 1250.0, "regularMarketTime": NOW},
                                             "timestamp": [], "indicators": {"quote": [{"close": []}]}}], "error": None}})
    quote = yahoo("VOD.L", SINCE, fake({"chart/": body}), NOW)
    assert quote.currency == "GBP" and quote.price == pytest.approx(12.5)


@pytest.mark.parametrize("body, message", [
    (json.dumps({"chart": {"result": None, "error": {"code": "Not Found", "description": "No data found, symbol may be delisted"}}}), "delisted"),
    (json.dumps({"chart": {"result": [], "error": None}}), "no data"),
    (json.dumps({"chart": {"result": [{"meta": {"regularMarketPrice": None}}], "error": None}}), "no price"),
    (json.dumps({"chart": {"result": [{"meta": {"regularMarketPrice": 0}}], "error": None}}), "unusable"),
    (json.dumps({"chart": {"result": [{"meta": {"regularMarketPrice": "abc"}}], "error": None}}), "no price"),
    ("<html>blocked</html>", "not JSON"),
    ("[1, 2]", "unexpected"),
])
def test_yahoo_rejects_bad_answers(body, message):
    with pytest.raises(PriceError, match=message):
        yahoo("ANT", SINCE, fake({"chart/": body}), NOW)


def test_yahoo_skips_missing_closes():
    body = json.dumps({"chart": {"result": [{"meta": {"currency": "USD", "regularMarketPrice": 10, "regularMarketTime": 1795802401},
                                             "timestamp": [1795444200, 1795530600], "indicators": {"quote": [{"close": [None, 5.5]}]}}], "error": None}})
    assert [round(v, 2) for _, v in yahoo("X", SINCE, fake({"chart/": body}), NOW).history] == [5.5]


def test_nasdaq_reads_dollar_text():
    quote = nasdaq("ANT", fake({"quote/ANT/info?assetclass=stocks": NASDAQ_ANT}), NOW)
    assert quote.price == pytest.approx(91.88) and quote.currency == "USD" and quote.source == "nasdaq" and quote.time == NOW


def test_nasdaq_tries_etf_when_stock_lookup_has_no_data():
    nothing = json.dumps({"data": None, "status": {"rCode": 400}})
    etf = json.dumps({"data": {"primaryData": {"lastSalePrice": "$512.30"}}})
    calls = []
    quote = nasdaq("SPY", fake({"assetclass=stocks": nothing, "assetclass=etf": etf}, calls), NOW)
    assert quote.price == pytest.approx(512.30) and len(calls) == 2


def test_stock_falls_back_from_yahoo_to_backup_server_to_nasdaq():
    calls = []
    routes = {"query1": urllib.error.HTTPError("u", 429, "slow down", {}, None), "query2": TimeoutError(), "nasdaq.com": NASDAQ_ANT}
    quote, problems = fetch_quote("ANT", "stock", "USD", SINCE, NOW, fake(routes, calls))
    assert quote.source == "nasdaq" and quote.price == pytest.approx(91.88)
    assert problems == ["Yahoo Finance: HTTP 429", "Yahoo Finance (backup server): timed out"]
    assert [u.split("/")[2] for u in calls] == ["query1.finance.yahoo.com", "query2.finance.yahoo.com", "api.nasdaq.com"]


def test_first_good_source_stops_the_chain():
    calls = []
    quote, problems = fetch_quote("ANT", "stock", "USD", SINCE, NOW, fake({"query1": YAHOO_ANT, "nasdaq.com": NASDAQ_ANT}, calls))
    assert quote.source == "yahoo" and problems == [] and len(calls) == 1


def test_everything_down_reports_every_reason_and_no_quote():
    down = urllib.error.URLError("no route")
    quote, problems = fetch_quote("ANT", "stock", "USD", SINCE, NOW, fake({"query1": down, "query2": down, "nasdaq.com": down}))
    assert quote is None and len(problems) == 3 and all("could not reach the site" in p for p in problems)


def test_crypto_prefers_binance_then_coinbase_then_yahoo():
    quote, _ = fetch_quote("BTC", "crypto", "USDT", SINCE, NOW, fake({"binance.vision": BINANCE_BTC}))
    assert quote.source == "binance" and quote.currency == "USDT" and quote.price == pytest.approx(59805.28)
    calls = []
    routes = {"binance.vision": TimeoutError(), "api.binance.com": TimeoutError(), "coinbase.com": COINBASE_BTC}
    quote, problems = fetch_quote("BTC", "crypto", "USD", SINCE, NOW, fake(routes, calls))
    assert quote.source == "coinbase" and problems == ["Binance: timed out"]
    assert any("symbol=BTCUSDT" in u for u in calls) and any("BTC-USD/spot" in u for u in calls)


def test_crypto_ticker_that_is_already_a_pair_is_used_as_is():
    calls = []
    fetch_quote("ETHUSDT", "crypto", "USDT", SINCE, NOW, fake({"binance.vision": json.dumps({"price": "3000"})}, calls))
    assert "symbol=ETHUSDT" in calls[0]


def test_price_in_another_currency_is_refused_not_mixed_in():
    quote, problems = fetch_quote("ANT", "stock", "EUR", SINCE, NOW, fake({"query1": YAHOO_ANT, "query2": YAHOO_ANT, "nasdaq.com": NASDAQ_ANT}))
    assert quote is None
    assert problems[0] == "Yahoo Finance: quoted in USD, but this holding is in EUR"
    assert len(problems) == 3


def test_dollar_stablecoins_count_as_dollars():
    assert compatible("USDT", "USD") and compatible("USD", "USDC") and compatible("usd", "USD")
    assert not compatible("EUR", "USD") and not compatible("BTC", "USD")
    assert compatible("EUR", None)  # a source that does not say is trusted


def test_http_errors_and_garbage_are_reasons_not_crashes():
    quote, problems = fetch_quote("ANT", "stock", "USD", SINCE, NOW, fake({"query1": "not json", "query2": ValueError("boom"), "nasdaq.com": "{}"}))
    assert quote is None and problems[0] == "Yahoo Finance: the answer was not JSON"
    assert problems[1].startswith("Yahoo Finance (backup server): ValueError") and "no price" in problems[2]


def test_explain_groups_sources_that_failed_the_same_way():
    offline = ["Yahoo Finance: could not reach the site", "Yahoo Finance (backup server): could not reach the site", "Nasdaq: could not reach the site"]
    assert explain(offline) == "Yahoo Finance, Nasdaq: could not reach the site"
    mixed = ["Yahoo Finance: HTTP 429", "Yahoo Finance (backup server): HTTP 429", "Nasdaq: no price in the answer"]
    assert explain(mixed) == "Yahoo Finance: HTTP 429; Nasdaq: no price in the answer"
    assert explain([]) == ""
