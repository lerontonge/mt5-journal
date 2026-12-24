from datetime import datetime, timezone

import pytest

from app.portfolio import build_portfolio, ledger_error

DAY = 86400
T0 = int(datetime(2026, 11, 23, 15, 0, tzinfo=timezone.utc).timestamp())


def tx(side, quantity, price, when, symbol="ANTH", fee=0.0, currency="USD", **extra):
    return {"id": extra.pop("id", None), "symbol": symbol, "name": "", "kind": "stock", "platform": "Binance",
            "side": side, "quantity": quantity, "price": price, "fee": fee, "currency": currency, "time": when,
            "note": "", **extra}


def one(portfolio, symbol="ANTH"):
    return next(p for p in portfolio["positions"] if p["symbol"] == symbol)


def test_single_buy_cost_and_value():
    portfolio = build_portfolio([tx("buy", 6.477435897, 78.04, T0, id=1)], [], T0 + DAY)
    position = one(portfolio)
    assert position["quantity"] == pytest.approx(6.477435897)
    assert position["cost"] == pytest.approx(505.50, abs=0.01)
    assert position["avg_cost"] == pytest.approx(78.04)
    assert position["value"] == pytest.approx(position["cost"])  # priced at the trade until you update it
    assert position["price_source"] == "trade"
    assert position["unrealized"] == pytest.approx(0, abs=1e-9)
    assert portfolio["totals"][0]["value"] == pytest.approx(505.50, abs=0.01)


def test_price_update_changes_value_and_percent():
    prices = [{"symbol": "ANTH", "time": T0 + DAY, "price": 90.0}]
    portfolio = build_portfolio([tx("buy", 6.477435897, 78.04, T0, id=1)], prices, T0 + 2 * DAY)
    position = one(portfolio)
    assert position["price_source"] == "manual"
    assert position["value"] == pytest.approx(6.477435897 * 90, abs=0.01)
    assert position["unrealized"] == pytest.approx(6.477435897 * 90 - 505.50, abs=0.01)
    assert position["unrealized_pct"] == pytest.approx(15.325, abs=0.01)


def test_newer_trade_beats_older_manual_price():
    prices = [{"symbol": "ANTH", "time": T0 + DAY, "price": 90.0}]
    txs = [tx("buy", 1, 78.0, T0, id=1), tx("buy", 1, 100.0, T0 + 2 * DAY, id=2)]
    position = one(build_portfolio(txs, prices, T0 + 3 * DAY))
    assert position["price"] == 100.0 and position["price_source"] == "trade"


def test_average_cost_with_fees_and_partial_sell():
    txs = [tx("buy", 10, 10.0, T0, fee=1.0, id=1), tx("buy", 10, 20.0, T0 + DAY, fee=1.0, id=2),
           tx("sell", 5, 30.0, T0 + 2 * DAY, fee=0.5, id=3)]
    portfolio = build_portfolio(txs, [], T0 + 3 * DAY)
    position = one(portfolio)
    # cost 101 + 201 = 302 for 20 units -> 15.10 average; selling 5 removes 75.50 of cost
    assert position["quantity"] == pytest.approx(15)
    assert position["cost"] == pytest.approx(302 - 75.5)
    assert position["realized"] == pytest.approx(5 * 30 - 0.5 - 75.5)
    assert position["fees"] == pytest.approx(2.5)


def test_selling_everything_closes_the_position():
    txs = [tx("buy", 2, 50.0, T0, id=1), tx("sell", 2, 60.0, T0 + DAY, fee=1.0, id=2)]
    portfolio = build_portfolio(txs, [], T0 + 2 * DAY)
    assert portfolio["positions"] == []
    assert portfolio["closed"][0]["realized"] == pytest.approx(19.0)
    assert portfolio["totals"][0]["realized"] == pytest.approx(19.0)
    assert portfolio["totals"][0]["value"] == 0


def test_ledger_rejects_overselling_and_sell_before_buy():
    assert ledger_error([tx("buy", 1, 10, T0, id=1), tx("sell", 2, 10, T0 + DAY, id=2)])
    assert ledger_error([tx("sell", 1, 10, T0, id=1), tx("buy", 1, 10, T0 + DAY, id=2)])
    assert ledger_error([tx("buy", 1, 10, T0, id=1), tx("sell", 1, 10, T0 + DAY, id=2)]) is None


def test_same_moment_buy_then_sell_is_allowed():
    assert ledger_error([tx("sell", 1, 11, T0, id=2), tx("buy", 1, 10, T0, id=1)]) is None


def test_one_currency_per_symbol():
    assert ledger_error([tx("buy", 1, 10, T0, id=1), tx("buy", 1, 10, T0 + 1, currency="EUR", id=2)])


def test_fractional_sell_of_everything_leaves_no_dust():
    txs = [tx("buy", 6.477435897, 78.04, T0, id=1), tx("sell", 6.477435897, 80.0, T0 + DAY, id=2)]
    assert ledger_error(txs) is None
    assert build_portfolio(txs, [], T0 + 2 * DAY)["positions"] == []


def test_history_tracks_value_and_cost_and_ends_now():
    prices = [{"symbol": "ANTH", "time": T0 + DAY, "price": 90.0}]
    portfolio = build_portfolio([tx("buy", 10, 80.0, T0, id=1)], prices, T0 + 2 * DAY)
    series = portfolio["history"]["USD"]
    assert [p["t"] for p in series] == [T0, T0 + DAY, T0 + 2 * DAY]
    assert series[0]["value"] == pytest.approx(800) and series[0]["cost"] == pytest.approx(800)
    assert series[1]["value"] == pytest.approx(900) and series[1]["cost"] == pytest.approx(800)
    assert series[-1]["value"] == pytest.approx(portfolio["totals"][0]["value"])


def test_two_symbols_and_two_currencies_are_kept_apart():
    txs = [tx("buy", 1, 100.0, T0, symbol="AAA", id=1), tx("buy", 1, 50.0, T0, symbol="BBB", currency="EUR", id=2)]
    portfolio = build_portfolio(txs, [], T0 + DAY)
    by_currency = {t["currency"]: t for t in portfolio["totals"]}
    assert by_currency["USD"]["value"] == pytest.approx(100) and by_currency["EUR"]["value"] == pytest.approx(50)
    assert set(portfolio["history"]) == {"USD", "EUR"}


def test_allocation_adds_up():
    txs = [tx("buy", 1, 100.0, T0, symbol="AAA", id=1), tx("buy", 3, 100.0, T0, symbol="BBB", id=2)]
    shares = {p["symbol"]: p["allocation_pct"] for p in build_portfolio(txs, [], T0 + DAY)["positions"]}
    assert shares["AAA"] == pytest.approx(25) and shares["BBB"] == pytest.approx(75)


def test_no_transactions():
    portfolio = build_portfolio([], [], T0)
    assert portfolio == {"positions": [], "closed": [], "totals": [], "history": {}}


def test_a_trade_in_one_currency_adds_no_point_to_another_currencys_line():
    txs = [tx("buy", 1, 100.0, T0, symbol="AAA", id=1), tx("buy", 1, 50.0, T0 + DAY, symbol="BBB", currency="EUR", id=2)]
    history = build_portfolio(txs, [], T0 + 2 * DAY)["history"]
    assert [p["t"] for p in history["USD"]] == [T0, T0 + 2 * DAY]          # nothing happened to USD on day 1
    assert [p["t"] for p in history["EUR"]] == [T0 + DAY, T0 + 2 * DAY]


def test_price_for_a_symbol_without_transactions_is_ignored():
    prices = [{"symbol": "GHOST", "time": T0 + DAY, "price": 5.0}]
    portfolio = build_portfolio([tx("buy", 1, 100.0, T0, id=1)], prices, T0 + 2 * DAY)
    assert [p["t"] for p in portfolio["history"]["USD"]] == [T0, T0 + 2 * DAY]


# -- cash --------------------------------------------------------------------------------------


def usd(portfolio):
    return next(t for t in portfolio["totals"] if t["currency"] == "USD")


def test_a_sale_adds_to_cash_without_touching_cost_or_profit():
    txs = [tx("buy", 10, 50.0, T0, id=1), tx("sell", 5, 100.0, T0 + DAY, fee=1.0, id=2)]
    portfolio = build_portfolio(txs, [], T0 + 2 * DAY)
    total = usd(portfolio)
    assert total["cash"] == pytest.approx(499)
    assert total["value"] == pytest.approx(500) and total["cost"] == pytest.approx(250)
    assert total["unrealized"] == pytest.approx(250) and total["realized"] == pytest.approx(249)
    assert one(portfolio)["allocation_pct"] == pytest.approx(500 / 999 * 100)


def test_a_buy_draws_on_cash_and_the_rest_is_new_money():
    txs = [tx("buy", 1, 300.0, T0, id=1), tx("sell", 1, 400.0, T0 + DAY, id=2),
           tx("buy", 1, 150.0, T0 + 2 * DAY, symbol="BBB", fee=1.0, id=3)]
    assert usd(build_portfolio(txs, [], T0 + 3 * DAY))["cash"] == pytest.approx(249)
    txs.append(tx("buy", 1, 1000.0, T0 + 3 * DAY, symbol="CCC", id=4))
    assert usd(build_portfolio(txs, [], T0 + 4 * DAY))["cash"] == 0  # never below zero


def test_buys_before_any_sale_need_no_cash():
    assert usd(build_portfolio([tx("buy", 1, 100.0, T0, id=1)], [], T0 + DAY))["cash"] == 0


def test_swapping_holdings_at_one_moment_spends_the_sale():
    # Also covers a sale's proceeds recorded by hand as a stablecoin holding: the money is counted once.
    txs = [tx("buy", 10, 50.0, T0, id=1), tx("buy", 500, 1.0, T0 + DAY, symbol="USDT", id=2),
           tx("sell", 5, 100.0, T0 + DAY, id=3)]
    total = usd(build_portfolio(txs, [], T0 + 2 * DAY))
    assert total["cash"] == 0 and total["value"] == pytest.approx(1000)


def test_in_and_out_at_one_moment_keeps_all_the_proceeds():
    txs = [tx("buy", 1, 100.0, T0, id=1), tx("sell", 1, 110.0, T0, id=2)]
    assert usd(build_portfolio(txs, [], T0 + DAY))["cash"] == pytest.approx(110)


def test_an_entered_balance_counts_from_its_moment():
    txs = [tx("buy", 1, 100.0, T0, id=1), tx("sell", 1, 200.0, T0 + DAY, id=2),
           tx("buy", 1, 30.0, T0 + 3 * DAY, symbol="BBB", id=3)]
    entered = [{"id": 1, "currency": "USD", "time": T0 + 2 * DAY, "amount": 50.0}]
    portfolio = build_portfolio(txs, [], T0 + 4 * DAY, entered)
    assert usd(portfolio)["cash"] == pytest.approx(20) and usd(portfolio)["cash_entered_at"] == T0 + 2 * DAY
    assert [p["cash"] for p in portfolio["history"]["USD"]] == pytest.approx([0, 200, 50, 20, 20])


def test_cash_is_kept_per_currency():
    txs = [tx("buy", 1, 100.0, T0, id=1), tx("sell", 1, 120.0, T0 + DAY, id=2),
           tx("buy", 1, 50.0, T0 + 2 * DAY, symbol="BBB", currency="EUR", id=3)]
    cash = {t["currency"]: t["cash"] for t in build_portfolio(txs, [], T0 + 3 * DAY)["totals"]}
    assert cash == {"USD": pytest.approx(120), "EUR": 0}


def test_history_does_not_dip_when_everything_is_sold():
    prices = [{"symbol": "ANTH", "time": T0 + DAY, "price": 90.0}]
    txs = [tx("buy", 10, 80.0, T0, id=1), tx("sell", 10, 90.0, T0 + 2 * DAY, id=2)]
    series = build_portfolio(txs, prices, T0 + 3 * DAY)["history"]["USD"]
    assert [p["value"] + p["cash"] for p in series] == pytest.approx([800, 900, 900, 900])
    assert [p["cost"] for p in series] == pytest.approx([800, 800, 0, 0])
