"""Storage and API for investments entered by hand.

The tables live in the same SQLite file as the journal notes. Every change is checked against the
whole ledger first (no selling what you do not hold, one currency per symbol), so the database
can never hold an impossible history.
"""

from __future__ import annotations

import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

from fastapi import APIRouter, FastAPI, HTTPException, Request
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, field_validator

from app.portfolio import CURRENCY, KINDS, SIDES, SYMBOL, build_portfolio, clean_symbol, ledger_error
from app.prices import TICKER, explain, fetch_quote, http_get, utc_day

MIN_TIME = 946684800  # 2000-01-01
FUTURE_SLACK = 2 * 86400  # tolerate a clock a little ahead
MAX_AMOUNT = 1e12


class InvestStore:
    def __init__(self, path: Path):
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(path, check_same_thread=False, timeout=10)
        self._conn.execute(
            """
            CREATE TABLE IF NOT EXISTS invest_tx (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                symbol TEXT NOT NULL,
                name TEXT NOT NULL DEFAULT '',
                kind TEXT NOT NULL DEFAULT 'stock',
                platform TEXT NOT NULL DEFAULT '',
                side TEXT NOT NULL,
                quantity REAL NOT NULL,
                price REAL NOT NULL,
                fee REAL NOT NULL DEFAULT 0,
                currency TEXT NOT NULL DEFAULT 'USD',
                time INTEGER NOT NULL,
                note TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL
            )
            """
        )
        self._conn.execute(
            """
            CREATE TABLE IF NOT EXISTS invest_price (
                symbol TEXT NOT NULL,
                day TEXT NOT NULL,
                time INTEGER NOT NULL,
                price REAL NOT NULL,
                source TEXT NOT NULL DEFAULT 'manual',
                PRIMARY KEY (symbol, day)
            )
            """
        )
        if "source" not in {row[1] for row in self._conn.execute("PRAGMA table_info(invest_price)")}:
            self._conn.execute("ALTER TABLE invest_price ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'")
        self._conn.execute(
            """
            CREATE TABLE IF NOT EXISTS invest_source (
                symbol TEXT PRIMARY KEY,
                mode TEXT NOT NULL DEFAULT 'auto',
                ticker TEXT NOT NULL DEFAULT ''
            )
            """
        )
        self._conn.execute(
            """
            CREATE TABLE IF NOT EXISTS invest_cash (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                currency TEXT NOT NULL,
                time INTEGER NOT NULL,
                amount REAL NOT NULL
            )
            """
        )
        self._conn.commit()

    # -- reading ---------------------------------------------------------------------------

    def transactions(self) -> list[dict]:
        with self._lock:
            return self._transactions()

    def _transactions(self) -> list[dict]:
        rows = self._conn.execute(
            "SELECT id, symbol, name, kind, platform, side, quantity, price, fee, currency, time, note FROM invest_tx"
        ).fetchall()
        keys = ("id", "symbol", "name", "kind", "platform", "side", "quantity", "price", "fee", "currency", "time", "note")
        return [dict(zip(keys, row)) for row in rows]

    def prices(self) -> list[dict]:
        with self._lock:
            rows = self._conn.execute("SELECT symbol, time, price, source FROM invest_price").fetchall()
        return [{"symbol": symbol, "time": when, "price": value, "source": origin} for symbol, when, value, origin in rows]

    def balances(self) -> list[dict]:
        """Cash balances entered by hand. Everything else about cash follows from the transactions."""
        with self._lock:
            rows = self._conn.execute("SELECT id, currency, time, amount FROM invest_cash").fetchall()
        return [{"id": entry, "currency": currency, "time": when, "amount": amount} for entry, currency, when, amount in rows]

    def settings(self) -> dict[str, dict]:
        """Per-holding price settings: mode ("auto" fetches the price, "manual" keeps what you type) and an optional ticker."""
        with self._lock:
            rows = self._conn.execute("SELECT symbol, mode, ticker FROM invest_source").fetchall()
        return {symbol: {"mode": mode, "ticker": ticker} for symbol, mode, ticker in rows}

    # -- writing ---------------------------------------------------------------------------

    def add(self, tx: dict) -> int:
        with self._lock:
            error = ledger_error(self._transactions() + [dict(tx, id=10**12)])
            if error:
                raise ValueError(error)
            cursor = self._conn.execute(
                """
                INSERT INTO invest_tx (symbol, name, kind, platform, side, quantity, price, fee, currency, time, note, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (tx["symbol"], tx["name"], tx["kind"], tx["platform"], tx["side"], tx["quantity"], tx["price"],
                 tx["fee"], tx["currency"], tx["time"], tx["note"], datetime.now(timezone.utc).isoformat()),
            )
            self._conn.commit()
            return int(cursor.lastrowid)

    def update(self, tx_id: int, tx: dict) -> None:
        with self._lock:
            others = [item for item in self._transactions() if item["id"] != tx_id]
            if len(others) == len(self._transactions()):
                raise KeyError(tx_id)
            error = ledger_error(others + [dict(tx, id=tx_id)])
            if error:
                raise ValueError(error)
            self._conn.execute(
                """
                UPDATE invest_tx SET symbol=?, name=?, kind=?, platform=?, side=?, quantity=?, price=?, fee=?,
                       currency=?, time=?, note=? WHERE id=?
                """,
                (tx["symbol"], tx["name"], tx["kind"], tx["platform"], tx["side"], tx["quantity"], tx["price"],
                 tx["fee"], tx["currency"], tx["time"], tx["note"], tx_id),
            )
            self._prune_prices()
            self._conn.commit()

    def delete(self, tx_id: int) -> None:
        with self._lock:
            everything = self._transactions()
            others = [item for item in everything if item["id"] != tx_id]
            if len(others) == len(everything):
                raise KeyError(tx_id)
            error = ledger_error(others)
            if error:
                raise ValueError(f"Can't delete this: {error[0].lower()}{error[1:]}")
            self._conn.execute("DELETE FROM invest_tx WHERE id=?", (tx_id,))
            self._prune_prices()
            self._conn.commit()

    def set_source(self, symbol: str, mode: str, ticker: str) -> None:
        with self._lock:
            if not any(item["symbol"] == symbol for item in self._transactions()):
                raise ValueError(f"Add a buy for {symbol} before choosing how its price is found.")
            self._conn.execute(
                """
                INSERT INTO invest_source (symbol, mode, ticker) VALUES (?, ?, ?)
                ON CONFLICT(symbol) DO UPDATE SET mode = excluded.mode, ticker = excluded.ticker
                """,
                (symbol, mode, ticker),
            )
            self._conn.commit()

    def save_quote(self, symbol: str, quote, since: float) -> None:
        """Keep a fetched price: the live one for its day, plus the daily closes since the first trade.

        Closes are placed on the days they belong to, which draws the chart through the days the page was
        not opened. A price typed by hand is never replaced by a close, and a live price never replaces a
        hand-typed one that is newer than it.
        """
        with self._lock:
            self._conn.execute(
                """
                INSERT INTO invest_price (symbol, day, time, price, source) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(symbol, day) DO UPDATE SET time = excluded.time, price = excluded.price, source = excluded.source
                WHERE invest_price.source != 'manual' OR excluded.time >= invest_price.time
                """,
                (symbol, utc_day(quote.time), quote.time, quote.price, quote.source),
            )
            floor = utc_day(since)
            for struck, close in quote.history:
                if utc_day(struck) < floor:
                    continue
                self._conn.execute(
                    """
                    INSERT INTO invest_price (symbol, day, time, price, source) VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(symbol, day) DO UPDATE SET time = excluded.time, price = excluded.price, source = excluded.source
                    WHERE invest_price.source != 'manual'
                    """,
                    (symbol, utc_day(struck), struck, close, quote.source),
                )
            self._conn.commit()

    def set_price(self, symbol: str, price: float, when: int) -> None:
        with self._lock:
            if not any(item["symbol"] == symbol for item in self._transactions()):
                raise ValueError(f"Add a buy for {symbol} before setting its price.")
            day = datetime.fromtimestamp(when, timezone.utc).strftime("%Y-%m-%d")
            # One price per symbol per day: entering it again the same day replaces it, which fixes a typo.
            self._conn.execute(
                """
                INSERT INTO invest_price (symbol, day, time, price, source) VALUES (?, ?, ?, ?, 'manual')
                ON CONFLICT(symbol, day) DO UPDATE SET time = excluded.time, price = excluded.price, source = 'manual'
                """,
                (symbol, day, when, price),
            )
            self._conn.commit()

    def set_cash(self, currency: str, amount: float, when: int) -> None:
        with self._lock:
            if not any(item["currency"] == currency for item in self._transactions()):
                raise ValueError(f"Add a transaction in {currency} before setting its cash.")
            self._conn.execute("INSERT INTO invest_cash (currency, time, amount) VALUES (?, ?, ?)", (currency, when, amount))
            self._conn.commit()

    def undo_cash(self, currency: str) -> None:
        """Forget the newest balance entered by hand, which brings back the one before it (or the automatic one)."""
        with self._lock:
            cursor = self._conn.execute(
                "DELETE FROM invest_cash WHERE id = (SELECT id FROM invest_cash WHERE currency = ? ORDER BY time DESC, id DESC LIMIT 1)",
                (currency,),
            )
            self._conn.commit()
            if not cursor.rowcount:
                raise KeyError(currency)

    def _prune_prices(self) -> None:
        """Drop prices, settings and cash balances that no longer have any transaction behind them."""
        self._conn.execute("DELETE FROM invest_price WHERE symbol NOT IN (SELECT DISTINCT symbol FROM invest_tx)")
        self._conn.execute("DELETE FROM invest_source WHERE symbol NOT IN (SELECT DISTINCT symbol FROM invest_tx)")
        self._conn.execute("DELETE FROM invest_cash WHERE currency NOT IN (SELECT DISTINCT currency FROM invest_tx)")


# -- API ---------------------------------------------------------------------------------------


class TxIn(BaseModel):
    symbol: str
    name: str = Field(default="", max_length=80)
    kind: str = "stock"
    platform: str = Field(default="", max_length=40)
    side: str
    quantity: float = Field(gt=0, le=MAX_AMOUNT)
    price: float = Field(ge=0, le=MAX_AMOUNT)
    fee: float = Field(default=0, ge=0, le=MAX_AMOUNT)
    currency: str = "USD"
    time: int
    note: str = Field(default="", max_length=500)

    @field_validator("symbol")
    @classmethod
    def _symbol(cls, value: str) -> str:
        value = clean_symbol(value)
        if not SYMBOL.match(value):
            raise ValueError("Use letters, numbers, dots, dashes or underscores for the symbol")
        return value

    @field_validator("kind")
    @classmethod
    def _kind(cls, value: str) -> str:
        value = value.strip().lower()
        if value not in KINDS:
            raise ValueError("Unknown type")
        return value

    @field_validator("side")
    @classmethod
    def _side(cls, value: str) -> str:
        value = value.strip().lower()
        if value not in SIDES:
            raise ValueError("Side must be buy or sell")
        return value

    @field_validator("currency")
    @classmethod
    def _currency(cls, value: str) -> str:
        value = value.strip().upper()
        if not CURRENCY.match(value):
            raise ValueError("Use a currency code such as USD")
        return value

    @field_validator("name", "platform", "note")
    @classmethod
    def _strip(cls, value: str) -> str:
        return value.strip()

    @field_validator("time")
    @classmethod
    def _time(cls, value: int) -> int:
        if value < MIN_TIME:
            raise ValueError("That date is out of range")
        return value  # the upper bound is checked against the server clock in the router


class PriceIn(BaseModel):
    symbol: str
    price: float = Field(gt=0, le=MAX_AMOUNT)
    time: int | None = None

    @field_validator("symbol")
    @classmethod
    def _symbol(cls, value: str) -> str:
        value = clean_symbol(value)
        if not SYMBOL.match(value):
            raise ValueError("Invalid symbol")
        return value


class CashIn(BaseModel):
    currency: str
    amount: float = Field(ge=0, le=MAX_AMOUNT)

    @field_validator("currency")
    @classmethod
    def _currency(cls, value: str) -> str:
        value = value.strip().upper()
        if not CURRENCY.match(value):
            raise ValueError("Use a currency code such as USD")
        return value


class SourceIn(BaseModel):
    symbol: str
    mode: str = "auto"
    ticker: str = ""

    @field_validator("symbol")
    @classmethod
    def _symbol(cls, value: str) -> str:
        value = clean_symbol(value)
        if not SYMBOL.match(value):
            raise ValueError("Invalid symbol")
        return value

    @field_validator("mode")
    @classmethod
    def _mode(cls, value: str) -> str:
        value = value.strip().lower()
        if value not in ("auto", "manual"):
            raise ValueError("Mode must be auto or manual")
        return value

    @field_validator("ticker")
    @classmethod
    def _ticker(cls, value: str) -> str:
        value = value.strip().upper()
        if value and not TICKER.match(value):
            raise ValueError("Use letters, numbers, dots, dashes, ^ or = for the ticker")
        return value


class RefreshIn(BaseModel):
    force: bool = False


class PriceFeed:
    """Looks prices up for open holdings, and remembers (in memory) how each lookup went.

    It only runs when asked, which the Portfolio page does once when it is opened. Asks that arrive within
    MIN_GAP seconds of the last run are answered from what is stored, so flicking between pages does not
    hammer the price sites, and only one run happens at a time.
    """

    MIN_GAP = 30

    def __init__(self, store: InvestStore, clock=time.time, get=http_get):
        self.store = store
        self.clock = clock
        self.get = get
        self.status: dict[str, dict] = {}
        self.last_run = 0.0
        self._lock = threading.Lock()

    def forget(self, symbol: str) -> None:
        self.status.pop(symbol, None)

    def refresh(self, force: bool = False) -> dict:
        if not self._lock.acquire(blocking=False):
            return {"ran": False, "reason": "busy", "updated": [], "failed": []}
        try:
            now = self.clock()
            if not force and now - self.last_run < self.MIN_GAP:
                return {"ran": False, "reason": "recent", "updated": [], "failed": []}
            portfolio = build_portfolio(self.store.transactions(), self.store.prices(), now)
            settings = self.store.settings()
            jobs = []
            for position in portfolio["positions"]:
                setting = settings.get(position["symbol"], {})
                if setting.get("mode", "auto") != "auto":
                    self.forget(position["symbol"])
                    continue
                jobs.append((position, setting.get("ticker") or position["symbol"]))

            def look(job):
                position, ticker = job
                try:
                    return fetch_quote(ticker, position["kind"], position["currency"], position["first_time"], now, self.get)
                except Exception as error:  # noqa: BLE001 - one holding must never break the refresh
                    return None, [f"{type(error).__name__}: {error}"]

            results = []
            if jobs:
                with ThreadPoolExecutor(max_workers=min(4, len(jobs))) as pool:
                    results = list(pool.map(look, jobs))
            updated, failed = [], []
            for (position, _ticker), (quote, problems) in zip(jobs, results):
                symbol = position["symbol"]
                if quote is not None:
                    self.store.save_quote(symbol, quote, position["first_time"])
                    self.status[symbol] = {"ok": True, "error": "", "checked_at": int(now), "source": quote.source}
                    updated.append(symbol)
                else:
                    error = explain(problems) or "no price source answered"
                    self.status[symbol] = {"ok": False, "error": error, "checked_at": int(now), "source": ""}
                    failed.append({"symbol": symbol, "error": error})
            self.last_run = now
            return {"ran": True, "reason": "", "updated": updated, "failed": failed}
        finally:
            self._lock.release()


def payload(store: InvestStore, now: float, feed: PriceFeed | None = None) -> dict:
    transactions = store.transactions()
    transactions.sort(key=lambda tx: (-tx["time"], -tx["id"]))
    settings = store.settings()
    seen = dict(feed.status) if feed else {}
    sources = {}
    for symbol in sorted({tx["symbol"] for tx in transactions}):
        setting = settings.get(symbol, {})
        status = seen.get(symbol)
        sources[symbol] = {
            "mode": setting.get("mode", "auto"),
            "ticker": setting.get("ticker", ""),
            "ok": status["ok"] if status else None,  # None: not looked up since the server started
            "error": status["error"] if status else "",
            "checked_at": status["checked_at"] if status else None,
            "source": status["source"] if status else "",
        }
    return {
        "now": now,
        "transactions": transactions,
        "portfolio": build_portfolio(transactions, store.prices(), now, store.balances()),
        "sources": sources,
    }


def make_router(store: InvestStore, clock=time.time, fetch=http_get) -> APIRouter:
    router = APIRouter(prefix="/api/investments")
    feed = PriceFeed(store, clock, fetch)

    def check_time(when: int) -> None:
        if when < MIN_TIME or when > clock() + FUTURE_SLACK:
            raise HTTPException(status_code=400, detail="That date is out of range")

    @router.get("")
    def read_all() -> dict:
        return payload(store, clock(), feed)

    @router.post("/transactions")
    def add_transaction(body: TxIn) -> dict:
        check_time(body.time)
        try:
            store.add(body.model_dump())
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error))
        return payload(store, clock(), feed)

    @router.put("/transactions/{tx_id}")
    def edit_transaction(tx_id: int, body: TxIn) -> dict:
        check_time(body.time)
        try:
            store.update(tx_id, body.model_dump())
        except KeyError:
            raise HTTPException(status_code=404, detail="Transaction not found")
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error))
        return payload(store, clock(), feed)

    @router.delete("/transactions/{tx_id}")
    def delete_transaction(tx_id: int) -> dict:
        try:
            store.delete(tx_id)
        except KeyError:
            raise HTTPException(status_code=404, detail="Transaction not found")
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error))
        return payload(store, clock(), feed)

    @router.put("/price")
    def set_price(body: PriceIn) -> dict:
        when = body.time if body.time is not None else int(clock())
        check_time(when)
        try:
            store.set_price(body.symbol, body.price, when)
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error))
        return payload(store, clock(), feed)

    @router.put("/cash")
    def set_cash(body: CashIn) -> dict:
        try:
            store.set_cash(body.currency, body.amount, int(clock()))
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error))
        return payload(store, clock(), feed)

    @router.delete("/cash/{currency}")
    def undo_cash(currency: str) -> dict:
        try:
            store.undo_cash(currency.strip().upper())
        except KeyError:
            raise HTTPException(status_code=404, detail="There is no entered cash balance to undo")
        return payload(store, clock(), feed)

    @router.post("/refresh")
    def refresh(body: RefreshIn | None = None) -> dict:
        """Fetch current prices for the open holdings that are set to automatic."""
        result = feed.refresh(force=bool(body and body.force))
        data = payload(store, clock(), feed)
        data["refresh"] = result
        return data

    @router.put("/source")
    def set_source(body: SourceIn) -> dict:
        try:
            store.set_source(body.symbol, body.mode, body.ticker)
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error))
        feed.forget(body.symbol)
        return payload(store, clock(), feed)

    return router


def install_error_handler(app: FastAPI) -> None:
    """Readable 422s for /api/investments.

    FastAPI's default 422 echoes the rejected input back as JSON, which crashes on numbers like
    Infinity (a 500 and a traceback). Here the answer is one plain sentence per problem, and the
    page can show it as it is. Other routes keep FastAPI's default behaviour.
    """

    @app.exception_handler(RequestValidationError)
    async def _validation_error(request: Request, exc: RequestValidationError):
        if not request.url.path.startswith("/api/investments"):
            return await request_validation_exception_handler(request, exc)
        problems = []
        for error in exc.errors():
            field = ".".join(str(part) for part in error.get("loc", ()) if part != "body")
            message = str(error.get("msg", "Invalid value")).removeprefix("Value error, ")
            problems.append(f"{field}: {message}" if field else message)
        return JSONResponse(status_code=422, content={"detail": "; ".join(problems) or "Invalid request"})
