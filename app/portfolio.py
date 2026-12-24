"""Investments you enter by hand: shares, ETFs, funds and crypto bought on any platform.

Positions use the average-cost method. A buy adds to the cost basis (its fee included). A sell
removes cost at the current average, and the difference between what you received (after the fee)
and that cost is realized profit. A holding's value is its quantity times the newest price known:
a price you typed in, or the price of your latest trade, whichever is newer.

Cash is kept per currency. A sale adds what you received, and a buy draws on what is there. When a buy
costs more than the cash on hand, the rest is money you brought in, so cash never goes below zero and
buys from before any sale need nothing recorded. You can also state the balance you really have (after a
deposit or withdrawal); it counts from that moment. Cash is never part of cost or profit.

Everything here is plain functions over dicts, so it can be tested without a database or a browser.
"""

from __future__ import annotations

import re
from bisect import bisect_right
from collections import defaultdict
from datetime import datetime, timezone

KINDS = ("stock", "etf", "fund", "crypto", "other")
SIDES = ("buy", "sell")
SYMBOL = re.compile(r"^[A-Za-z0-9._\-]{1,24}$")
CURRENCY = re.compile(r"^[A-Za-z]{2,10}$")
EPS = 1e-9
MAX_POINTS = 400  # the value-over-time series is thinned to about this many points


def clean_symbol(value) -> str:
    return str(value or "").strip().upper()


def number_text(value: float) -> str:
    """6.4774358970 -> '6.477435897' (up to nine decimals, no trailing zeros)."""
    text = f"{value:.9f}".rstrip("0").rstrip(".")
    return text or "0"


def _order(tx: dict) -> tuple:
    """Oldest first; at the same moment buys come before sells so a quick in-and-out is valid."""
    return (tx["time"], 0 if tx["side"] == "buy" else 1, tx.get("id") or 0)


def ledger_error(transactions: list[dict]) -> str | None:
    """Why this list of transactions is impossible, or None when it is fine."""
    held: dict[str, float] = defaultdict(float)
    currency: dict[str, str] = {}
    for tx in sorted(transactions, key=_order):
        symbol = tx["symbol"]
        if currency.setdefault(symbol, tx["currency"]) != tx["currency"]:
            return f"{symbol} is already tracked in {currency[symbol]}, so every {symbol} transaction must use {currency[symbol]}."
        if tx["side"] == "buy":
            held[symbol] += tx["quantity"]
        else:
            if tx["quantity"] > held[symbol] * (1 + 1e-9) + EPS:
                when = datetime.fromtimestamp(tx["time"], timezone.utc).strftime("%Y-%m-%d")
                return f"You can't sell {number_text(tx['quantity'])} {symbol} on {when}: only {number_text(held[symbol])} held by then."
            held[symbol] = max(0.0, held[symbol] - tx["quantity"])
    return None


def cash_timeline(transactions: list[dict], balances: list[dict]) -> dict[str, list[tuple[float, float]]]:
    """Cash per currency as (time, balance) steps, one per moment it was touched.

    At one moment, buys come first when the same symbol is also sold then (a quick in-and-out), next the
    sales, then the other buys, so swapping one holding for another spends the money from the sale.
    A balance you entered comes last: it is what you had once everything at that moment was done.
    """
    sold = {(tx["symbol"], tx["time"]) for tx in transactions if tx["side"] == "sell"}
    events: list[tuple] = []
    for tx in transactions:
        gross = tx["quantity"] * tx["price"]
        if tx["side"] == "sell":
            rank, change = 1, gross - tx["fee"]
        else:
            rank, change = (0 if (tx["symbol"], tx["time"]) in sold else 2), -(gross + tx["fee"])
        events.append((tx["time"], rank, tx.get("id") or 0, tx["currency"], change))
    for entry in balances:
        events.append((entry["time"], 3, entry.get("id") or 0, entry["currency"], entry["amount"]))
    events.sort(key=lambda event: event[:3])

    steps: dict[str, list[tuple[float, float]]] = defaultdict(list)
    for when, rank, _id, currency, amount in events:
        line = steps[currency]
        held = line[-1][1] if line else 0.0
        balance = amount if rank == 3 else max(0.0, held + amount)
        if balance <= EPS:
            balance = 0.0
        if line and line[-1][0] == when:
            line[-1] = (when, balance)
        else:
            line.append((when, balance))
    return dict(steps)


def build_portfolio(transactions: list[dict], prices: list[dict], now: float, balances: list[dict] = ()) -> dict:
    """Positions, totals and a value-over-time series.

    transactions: dicts with symbol, name, kind, platform, side, quantity, price, fee, currency, time (+ id).
    prices: price points, dicts with symbol, time, price and optionally source ("manual" or the site it came from).
    balances: cash balances you entered, dicts with currency, time, amount (+ id).
    """
    txs = sorted(transactions, key=_order)
    by_symbol: dict[str, list[dict]] = defaultdict(list)
    for tx in txs:
        by_symbol[tx["symbol"]].append(tx)
    manual: dict[str, list[tuple[float, float, str]]] = defaultdict(list)
    for point in prices:
        manual[point["symbol"]].append((point["time"], point["price"], point.get("source") or "manual"))

    positions: list[dict] = []
    closed: list[dict] = []
    totals: dict[str, dict] = {}

    def total_for(currency: str) -> dict:
        return totals.setdefault(currency, {"currency": currency, "value": 0.0, "cash": 0.0, "cost": 0.0, "realized": 0.0, "fees": 0.0, "count": 0})

    for symbol, items in by_symbol.items():
        currency = items[0]["currency"]
        quantity = cost = realized = fees = 0.0
        platforms: list[str] = []
        name = ""
        kind = items[-1]["kind"]
        for tx in items:
            fees += tx["fee"]
            if tx["platform"] and tx["platform"] not in platforms:
                platforms.append(tx["platform"])
            if tx["name"]:
                name = tx["name"]
            kind = tx["kind"]
            if tx["side"] == "buy":
                quantity += tx["quantity"]
                cost += tx["quantity"] * tx["price"] + tx["fee"]
            else:
                average = cost / quantity if quantity > EPS else 0.0
                basis = average * tx["quantity"]
                realized += tx["quantity"] * tx["price"] - tx["fee"] - basis
                cost -= basis
                quantity -= tx["quantity"]
                if quantity <= EPS:
                    quantity = 0.0
                    cost = 0.0

        total = total_for(currency)
        total["realized"] += realized
        total["fees"] += fees
        first_time = items[0]["time"]
        last_tx = items[-1]

        if quantity <= 0:
            closed.append({
                "symbol": symbol, "name": name, "kind": kind, "currency": currency, "platforms": platforms,
                "realized": realized, "fees": fees, "first_time": first_time, "closed_time": last_tx["time"],
            })
            continue

        price, price_time, source, price_from = last_tx["price"], last_tx["time"], "trade", "trade"
        if manual.get(symbol):
            when, value, origin = max(manual[symbol])
            if when >= price_time:
                price, price_time, source, price_from = value, when, ("manual" if origin == "manual" else "auto"), origin
        value = quantity * price
        unrealized = value - cost
        positions.append({
            "symbol": symbol, "name": name, "kind": kind, "currency": currency, "platforms": platforms,
            "quantity": quantity, "avg_cost": cost / quantity, "cost": cost,
            "price": price, "price_time": price_time, "price_source": source, "price_from": price_from,
            "value": value, "unrealized": unrealized, "unrealized_pct": (unrealized / cost * 100) if cost > EPS else None,
            "realized": realized, "fees": fees, "first_time": first_time, "last_time": last_tx["time"],
        })
        total["value"] += value
        total["cost"] += cost
        total["count"] += 1

    tracked = {tx["currency"] for tx in txs}
    balances = [entry for entry in balances if entry["currency"] in tracked]
    cash = cash_timeline(txs, balances)
    for currency, total in totals.items():
        total["cash"] = cash[currency][-1][1]
        entered = [entry for entry in balances if entry["currency"] == currency]
        total["cash_entered_at"] = max(entry["time"] for entry in entered) if entered else None

    for position in positions:
        total = totals[position["currency"]]
        whole = total["value"] + total["cash"]
        position["allocation_pct"] = position["value"] / whole * 100 if whole > 0 else 0.0
    positions.sort(key=lambda item: -item["value"])
    closed.sort(key=lambda item: -item["closed_time"])
    for total in totals.values():
        total["unrealized"] = total["value"] - total["cost"]
        total["unrealized_pct"] = (total["unrealized"] / total["cost"] * 100) if total["cost"] > EPS else None

    return {
        "positions": positions,
        "closed": closed,
        "totals": sorted(totals.values(), key=lambda item: -(item["value"] + item["cash"])),
        "history": _history(txs, manual, now, balances, cash),
    }


def _history(
    txs: list[dict],
    manual: dict[str, list[tuple[float, float, str]]],
    now: float,
    balances: list[dict],
    cash: dict[str, list[tuple[float, float]]],
) -> dict[str, list[dict]]:
    """Value of the holdings, cash and cost over time, per currency: one point per moment something changed, plus now."""
    events: list[tuple] = []
    for tx in txs:
        events.append((tx["time"], 0, tx.get("id") or 0, "tx", tx))
    for symbol, points in manual.items():
        for when, value, _origin in points:
            events.append((when, 1, 0, "price", (symbol, value)))
    for entry in balances:
        events.append((entry["time"], 2, 0, "cash", entry["currency"]))
    events.sort(key=lambda event: event[:3])
    if not events:
        return {}

    currency_of = {tx["symbol"]: tx["currency"] for tx in txs}
    quantity: dict[str, float] = defaultdict(float)
    cost: dict[str, float] = defaultdict(float)
    price: dict[str, float] = {}
    started: set[str] = set()
    series: dict[str, list[dict]] = defaultdict(list)

    cash_times = {currency: [when for when, _balance in line] for currency, line in cash.items()}

    def cash_at(currency: str, moment: float) -> float:
        index = bisect_right(cash_times.get(currency, []), moment)
        return cash[currency][index - 1][1] if index else 0.0

    def snapshot(moment: float, only: set[str] | None = None) -> None:
        """Add a point for the currencies named in `only` (every currency when None)."""
        sums: dict[str, list[float]] = defaultdict(lambda: [0.0, 0.0])
        for symbol, qty in quantity.items():
            if qty <= EPS:
                continue
            bucket = sums[currency_of[symbol]]
            bucket[0] += qty * price.get(symbol, 0.0)
            bucket[1] += cost[symbol]
        for currency in (set(sums) | started) if only is None else only:
            value, basis = sums.get(currency, [0.0, 0.0])
            held = cash_at(currency, moment)
            if currency not in started and value == 0 and basis == 0 and held == 0:
                continue
            started.add(currency)
            points = series[currency]
            point = {"t": moment, "value": round(value, 6), "cash": round(held, 6), "cost": round(basis, 6)}
            if points and points[-1]["t"] == moment:
                points[-1] = point
            else:
                points.append(point)

    index = 0
    while index < len(events):
        moment = events[index][0]
        touched: set[str] = set()  # only these currencies get a point: a EUR trade must not add a kink to the USD line
        while index < len(events) and events[index][0] == moment:
            _, _, _, kind, payload = events[index]
            index += 1
            if kind == "cash":
                touched.add(payload)
                continue
            owner = payload["symbol"] if kind == "tx" else payload[0]
            if owner in currency_of:  # a price for a symbol with no transactions is ignored
                touched.add(currency_of[owner])
            if kind == "tx":
                tx = payload
                price[tx["symbol"]] = tx["price"]
                if tx["side"] == "buy":
                    quantity[tx["symbol"]] += tx["quantity"]
                    cost[tx["symbol"]] += tx["quantity"] * tx["price"] + tx["fee"]
                else:
                    held = quantity[tx["symbol"]]
                    average = cost[tx["symbol"]] / held if held > EPS else 0.0
                    quantity[tx["symbol"]] = max(0.0, held - tx["quantity"])
                    cost[tx["symbol"]] = max(0.0, cost[tx["symbol"]] - average * tx["quantity"])
                    if quantity[tx["symbol"]] <= EPS:
                        quantity[tx["symbol"]] = 0.0
                        cost[tx["symbol"]] = 0.0
            else:
                symbol, value = payload
                price[symbol] = value
        snapshot(moment, touched)

    last_moment = events[-1][0]
    if now > last_moment:
        snapshot(now)

    for currency, points in series.items():
        if len(points) > MAX_POINTS:
            step = len(points) / MAX_POINTS
            keep = {int(i * step) for i in range(MAX_POINTS)} | {len(points) - 1}
            series[currency] = [point for i, point in enumerate(points) if i in keep]
    return dict(series)
