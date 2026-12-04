"""Prices for the Portfolio page, from free public sources.

A source is a small function: it takes a ticker and a `get(url) -> text` callable and returns a Quote,
or raises PriceError with a short reason. `fetch_quote` tries the sources that suit the kind of holding
one after another and keeps the first usable answer, so one site being down or blocking you does not
stop the page. Nothing here runs on a timer: the Portfolio page asks for a refresh when you open it.

Sources, as read from a real browser on the user's PC:
  Yahoo Finance  chart API: stocks, ETFs, funds and crypto; also gives daily closes for the chart
  Nasdaq         quote API: US stocks and ETFs (backup)
  Binance        public ticker: crypto against USDT
  Coinbase       public spot price: crypto against USD (backup)
"""

from __future__ import annotations

import json
import math
import re
import socket
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from datetime import datetime, timezone

from app import tls

USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"
TIMEOUT = 6.0
MAX_BYTES = 2_000_000
SESSION_SECONDS = 23400  # a US session is 6.5 hours: a daily close is placed at the end of its day
TICKER = re.compile(r"^[A-Za-z0-9._\-^=]{1,24}$")
USD_LIKE = {"USD", "USDT", "USDC", "BUSD", "FDUSD", "TUSD", "DAI"}
LABELS = {"yahoo": "Yahoo Finance", "nasdaq": "Nasdaq", "binance": "Binance", "coinbase": "Coinbase"}


class PriceError(Exception):
    """A source could not give a usable price. The message is shown to the person."""


@dataclass
class Quote:
    price: float
    currency: str | None  # None when the source does not say
    time: int  # when the price was struck (unix seconds)
    source: str  # key of LABELS
    history: list[tuple[int, float]] = field(default_factory=list)  # earlier daily closes, oldest first


def http_get(url: str, timeout: float = TIMEOUT) -> str:
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json,text/plain,*/*"})
    with urllib.request.urlopen(request, timeout=timeout, context=tls.context()) as response:
        return response.read(MAX_BYTES).decode("utf-8", "replace")


def utc_day(unix: float) -> str:
    return datetime.fromtimestamp(unix, timezone.utc).strftime("%Y-%m-%d")


def _why(error: Exception) -> str:
    if isinstance(error, PriceError):
        return str(error)
    if isinstance(error, urllib.error.HTTPError):
        return f"HTTP {error.code}"
    if isinstance(error, (socket.timeout, TimeoutError)):
        return "timed out"
    if isinstance(error, urllib.error.URLError):
        return "could not reach the site"
    return f"{type(error).__name__}: {error}"[:120]


def _number(value, what: str) -> float:
    try:
        number = float(str(value).replace("$", "").replace(",", "").strip())
    except (TypeError, ValueError):
        raise PriceError(f"no {what} in the answer")
    if not math.isfinite(number) or number <= 0 or number > 1e12:
        raise PriceError(f"unusable {what} ({value})")
    return number


def _json(text: str) -> dict:
    try:
        data = json.loads(text)
    except ValueError:
        raise PriceError("the answer was not JSON")
    if not isinstance(data, dict):
        raise PriceError("unexpected answer")
    return data


def _quoted(ticker: str) -> str:
    return urllib.parse.quote(ticker, safe="")


# -- sources -------------------------------------------------------------------------------------


def yahoo(ticker: str, since: float, get, now: float, host: str = "query1.finance.yahoo.com") -> Quote:
    # Dates, not a range name: a newly listed stock only accepts a few range names.
    url = f"https://{host}/v8/finance/chart/{_quoted(ticker)}?period1={int(since) - 3 * 86400}&period2={int(now) + 86400}&interval=1d"
    chart = _json(get(url)).get("chart") or {}
    if chart.get("error"):
        raise PriceError(str((chart["error"] or {}).get("description") or "ticker not found"))
    results = chart.get("result") or []
    if not results:
        raise PriceError("no data for this ticker")
    result = results[0]
    meta = result.get("meta") or {}
    price = _number(meta.get("regularMarketPrice"), "price")
    when = int(meta.get("regularMarketTime") or now)
    currency = meta.get("currency")
    scale = 1.0
    if currency == "GBp":  # London quotes in pence
        currency, scale = "GBP", 0.01
    history: list[tuple[int, float]] = []
    stamps = result.get("timestamp") or []
    closes = (((result.get("indicators") or {}).get("quote") or [{}])[0] or {}).get("close") or []
    for stamp, close in zip(stamps, closes):
        if close is None:
            continue
        struck = int(stamp) + SESSION_SECONDS
        if utc_day(struck) >= utc_day(when):  # today's bar is the live price
            continue
        try:
            history.append((struck, _number(close, "close") * scale))
        except PriceError:
            continue
    return Quote(price * scale, currency, when, "yahoo", history)


def nasdaq(ticker: str, get, now: float) -> Quote:
    problems = []
    for asset in ("stocks", "etf"):
        url = f"https://api.nasdaq.com/api/quote/{_quoted(ticker)}/info?assetclass={asset}"
        try:
            primary = ((_json(get(url)).get("data") or {}).get("primaryData") or {})
            return Quote(_number(primary.get("lastSalePrice"), "price"), "USD", int(now), "nasdaq")
        except Exception as error:  # noqa: BLE001 - every failure becomes a reason
            problems.append(_why(error))
    raise PriceError(problems[0])


def binance(ticker: str, get, now: float) -> Quote:
    pair = ticker.upper()
    asset = next((name for name in ("USDT", "USDC", "FDUSD", "BUSD") if pair.endswith(name) and len(pair) > len(name)), None)
    if asset is None:
        pair, asset = pair + "USDT", "USDT"
    problems = []
    for host in ("data-api.binance.vision", "api.binance.com"):
        try:
            data = _json(get(f"https://{host}/api/v3/ticker/price?symbol={_quoted(pair)}"))
            return Quote(_number(data.get("price"), "price"), asset, int(now), "binance")
        except Exception as error:  # noqa: BLE001
            problems.append(_why(error))
    raise PriceError(problems[0])


def coinbase(ticker: str, get, now: float) -> Quote:
    base = re.sub(r"(USDT|USDC|USD)$", "", ticker.upper()) or ticker.upper()
    data = (_json(get(f"https://api.coinbase.com/v2/prices/{_quoted(base)}-USD/spot")).get("data") or {})
    return Quote(_number(data.get("amount"), "price"), str(data.get("currency") or "USD").upper(), int(now), "coinbase")


def _crypto_base(ticker: str) -> str:
    return re.sub(r"(USDT|USDC|USD)$", "", ticker.upper()) or ticker.upper()


def chain(kind: str, ticker: str):
    """The (label, function) pairs to try, best first."""
    if kind == "crypto":
        return [
            ("Binance", lambda get, since, now: binance(ticker, get, now)),
            ("Coinbase", lambda get, since, now: coinbase(ticker, get, now)),
            ("Yahoo Finance", lambda get, since, now: yahoo(f"{_crypto_base(ticker)}-USD", since, get, now)),
        ]
    return [
        ("Yahoo Finance", lambda get, since, now: yahoo(ticker, since, get, now)),
        ("Yahoo Finance (backup server)", lambda get, since, now: yahoo(ticker, since, get, now, "query2.finance.yahoo.com")),
        ("Nasdaq", lambda get, since, now: nasdaq(ticker, get, now)),
    ]


def compatible(holding: str, quoted: str | None) -> bool:
    """A price only counts when it is in the currency of the holding (dollar stablecoins count as dollars)."""
    if not quoted:
        return True
    holding, quoted = holding.upper(), quoted.upper()
    return holding == quoted or (holding in USD_LIKE and quoted in USD_LIKE)


def explain(problems: list[str]) -> str:
    """One short sentence from the per-source reasons: sources that failed the same way are named together."""
    groups: dict[str, list[str]] = {}
    for item in problems:
        label, _, reason = item.partition(": ")
        label = label.replace(" (backup server)", "")
        names = groups.setdefault(reason, [])
        if label not in names:
            names.append(label)
    return "; ".join(f"{', '.join(names)}: {reason}" for reason, names in groups.items())


def fetch_quote(ticker: str, kind: str, currency: str, since: float, now: float, get=http_get) -> tuple[Quote | None, list[str]]:
    """First usable quote for a ticker, plus the reason each earlier source failed."""
    problems: list[str] = []
    for label, source in chain(kind, ticker):
        try:
            quote = source(get, since, now)
        except Exception as error:  # noqa: BLE001 - a bad answer from one site must not stop the others
            problems.append(f"{label}: {_why(error)}")
            continue
        if not compatible(currency, quote.currency):
            problems.append(f"{label}: quoted in {quote.currency}, but this holding is in {currency.upper()}")
            continue
        return quote, problems
    return None, problems
