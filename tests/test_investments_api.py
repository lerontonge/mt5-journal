import time

import pytest

pytest.importorskip("httpx")  # FastAPI's test client needs it

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.investments import InvestStore, install_error_handler, make_router

NOW = 1_795_000_000  # fixed "now" for repeatable tests
BUY = {"symbol": "anth", "name": "Anthropic", "kind": "stock", "platform": "Binance", "side": "buy",
       "quantity": 6.477435897, "price": 78.04, "fee": 0, "currency": "usd", "time": NOW - 3 * 86400, "note": ""}


@pytest.fixture()
def client(tmp_path):
    app = FastAPI()
    install_error_handler(app)
    app.include_router(make_router(InvestStore(tmp_path / "journal.sqlite"), clock=lambda: NOW))
    return TestClient(app)


def test_add_buy_and_read_back(client):
    response = client.post("/api/investments/transactions", json=BUY)
    assert response.status_code == 200
    data = response.json()
    assert data["transactions"][0]["symbol"] == "ANTH" and data["transactions"][0]["currency"] == "USD"
    assert data["portfolio"]["positions"][0]["cost"] == pytest.approx(505.50, abs=0.01)
    assert client.get("/api/investments").json()["portfolio"]["totals"][0]["value"] == pytest.approx(505.50, abs=0.01)


def test_set_price_then_replace_same_day(client):
    client.post("/api/investments/transactions", json=BUY)
    yesterday = NOW - 86400
    client.put("/api/investments/price", json={"symbol": "ANTH", "price": 900, "time": yesterday})  # typo
    fixed = client.put("/api/investments/price", json={"symbol": "ANTH", "price": 90, "time": yesterday + 60}).json()
    position = fixed["portfolio"]["positions"][0]
    assert position["price"] == 90 and position["price_source"] == "manual"
    assert len(fixed["portfolio"]["history"]["USD"]) == 3  # buy, the one price point for that day, now
    # a price with no date is stamped "now" and also lands on a single point
    today = client.put("/api/investments/price", json={"symbol": "ANTH", "price": 95}).json()
    assert today["portfolio"]["positions"][0]["value"] == pytest.approx(6.477435897 * 95)


def test_cannot_oversell_or_price_unknown_symbol(client):
    client.post("/api/investments/transactions", json=BUY)
    sell = dict(BUY, side="sell", quantity=7, time=NOW - 86400)
    bad = client.post("/api/investments/transactions", json=sell)
    assert bad.status_code == 400 and "only" in bad.json()["detail"]
    assert client.put("/api/investments/price", json={"symbol": "NOPE", "price": 1}).status_code == 400


def test_validation_rejects_nonsense(client):
    for change in ({"quantity": 0}, {"quantity": -1}, {"price": -5}, {"side": "hold"}, {"kind": "lottery"},
                   {"symbol": "bad name"}, {"currency": "$"}, {"time": NOW + 10 * 86400}, {"time": 5},
                   {"time": NOW + 3 * 86400}):
        assert client.post("/api/investments/transactions", json=dict(BUY, **change)).status_code in (400, 422), change


@pytest.mark.parametrize("bad", ["Infinity", "-Infinity", "NaN", "1e400"])
def test_non_finite_numbers_are_rejected(client, bad):
    import json
    body = json.dumps(dict(BUY, quantity=0)).replace('"quantity": 0', f'"quantity": {bad}')
    response = client.post("/api/investments/transactions", content=body, headers={"content-type": "application/json"})
    assert response.status_code in (400, 422)
    assert client.get("/api/investments").json()["transactions"] == []


def test_date_just_inside_the_slack_is_fine(client):
    assert client.post("/api/investments/transactions", json=dict(BUY, time=NOW + 86400)).status_code == 200


def test_edit_and_delete_respect_the_ledger(client):
    first = client.post("/api/investments/transactions", json=BUY).json()["transactions"][0]["id"]
    sell = dict(BUY, side="sell", quantity=1, price=80, time=NOW - 86400)
    client.post("/api/investments/transactions", json=sell)
    # deleting the buy would leave a sale with nothing behind it
    assert client.delete(f"/api/investments/transactions/{first}").status_code == 400
    # shrinking the buy below the later sale is refused too
    assert client.put(f"/api/investments/transactions/{first}", json=dict(BUY, quantity=0.5)).status_code == 400
    # a harmless edit works
    edited = client.put(f"/api/investments/transactions/{first}", json=dict(BUY, platform="Other"))
    assert edited.status_code == 200
    assert client.delete("/api/investments/transactions/9999").status_code == 404


def test_deleting_everything_clears_prices(client):
    tx_id = client.post("/api/investments/transactions", json=BUY).json()["transactions"][0]["id"]
    client.put("/api/investments/price", json={"symbol": "ANTH", "price": 90})
    data = client.delete(f"/api/investments/transactions/{tx_id}").json()
    assert data["transactions"] == [] and data["portfolio"]["history"] == {}


def test_validation_message_is_plain_text(client):
    response = client.post("/api/investments/transactions", json=dict(BUY, symbol="bad name"))
    assert response.status_code == 422
    detail = response.json()["detail"]
    assert isinstance(detail, str) and "symbol" in detail and "Value error" not in detail


def test_set_and_undo_cash(client):
    def cash(data):
        return data["portfolio"]["totals"][0]["cash"]

    assert client.put("/api/investments/cash", json={"currency": "USD", "amount": 5}).status_code == 400  # nothing tracked yet
    client.post("/api/investments/transactions", json=BUY)
    sold = client.post("/api/investments/transactions", json=dict(BUY, side="sell", quantity=2, price=100, time=NOW - 86400)).json()
    assert cash(sold) == pytest.approx(200)
    assert cash(client.put("/api/investments/cash", json={"currency": "usd", "amount": 150}).json()) == 150
    assert cash(client.put("/api/investments/cash", json={"currency": "USD", "amount": 0}).json()) == 0
    assert cash(client.delete("/api/investments/cash/USD").json()) == 150  # back to the one before
    assert cash(client.delete("/api/investments/cash/usd").json()) == pytest.approx(200)  # back to automatic
    assert client.delete("/api/investments/cash/USD").status_code == 404
    assert client.put("/api/investments/cash", json={"currency": "USD", "amount": -1}).status_code == 422


def test_deleting_everything_clears_entered_cash(client):
    tx_id = client.post("/api/investments/transactions", json=BUY).json()["transactions"][0]["id"]
    client.put("/api/investments/cash", json={"currency": "USD", "amount": 40})
    client.delete(f"/api/investments/transactions/{tx_id}")
    again = client.post("/api/investments/transactions", json=BUY).json()
    assert again["portfolio"]["totals"][0]["cash"] == 0
