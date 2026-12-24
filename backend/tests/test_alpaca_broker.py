import json

import httpx
import pytest

from app.adapters.broker import AlpacaPaperBroker, BrokerError, mask_api_key


def _make_mock_transport() -> httpx.MockTransport:
    def handler(request: httpx.Request) -> httpx.Response:
        key = request.headers.get("APCA-API-KEY-ID")
        if key == "BAD_KEY":
            return httpx.Response(401, json={"message": "forbidden"})

        if request.url.path == "/v2/account":
            return httpx.Response(
                200,
                json={
                    "id": "acc-123",
                    "account_number": "PA3TEST001",
                    "status": "ACTIVE",
                    "currency": "USD",
                    "cash": "99322.10",
                    "buying_power": "198644.20",
                    "equity": "100000.00",
                    "last_equity": "99500.00",
                    "portfolio_value": "100000.00",
                    "trading_blocked": False,
                    "pattern_day_trader": False,
                },
            )
        if request.url.path == "/v2/clock":
            return httpx.Response(
                200,
                json={
                    "timestamp": "2026-12-24T01:00:00-05:00",
                    "is_open": False,
                    "next_open": "2026-12-24T09:30:00-05:00",
                    "next_close": "2026-12-24T13:00:00-05:00",
                },
            )
        if request.url.path == "/v2/positions":
            return httpx.Response(
                200,
                json=[
                    {
                        "symbol": "QQQ",
                        "qty": "1",
                        "side": "long",
                        "avg_entry_price": "675.00",
                        "current_price": "677.90",
                        "market_value": "677.90",
                        "unrealized_pl": "2.90",
                        "unrealized_plpc": "0.004296",
                    }
                ],
            )
        if request.url.path == "/v2/orders" and request.method == "GET":
            return httpx.Response(200, json=[])
        if request.url.path == "/v2/orders" and request.method == "POST":
            body = json.loads(request.content.decode())
            return httpx.Response(
                200,
                json={
                    "id": "ord-999",
                    "client_order_id": body["client_order_id"],
                    "symbol": body["symbol"],
                    "side": body["side"],
                    "type": body["type"],
                    "time_in_force": body["time_in_force"],
                    "extended_hours": body.get("extended_hours", False),
                    "qty": body["qty"],
                    "filled_qty": "0",
                    "limit_price": body.get("limit_price"),
                    "stop_price": body.get("stop_price"),
                    "filled_avg_price": None,
                    "status": "accepted",
                    "created_at": "2026-12-24T06:00:00Z",
                    "filled_at": None,
                },
            )
        if request.url.path == "/v2/orders/ord-999" and request.method == "DELETE":
            return httpx.Response(204)
        return httpx.Response(404, json={"message": "not found"})

    return httpx.MockTransport(handler)


def test_mask_api_key():
    assert mask_api_key("PK1234567890ABCD") == "PK12********ABCD"
    assert mask_api_key("SHORT") == "*****"


@pytest.mark.asyncio
async def test_alpaca_broker_market_limit_extended_hours_and_cancel():
    broker = AlpacaPaperBroker(
        api_key="PK1234567890ABCD",
        api_secret="SECRET_VALUE",
        transport=_make_mock_transport(),
    )
    try:
        acc = await broker.get_account()
        assert acc.account_number == "PA3TEST001"
        assert acc.equity == 100000.0
        assert acc.day_pl == 500.0

        clock = await broker.get_clock()
        assert clock.is_open is False

        positions = await broker.get_positions()
        assert len(positions) == 1
        assert positions[0].symbol == "QQQ"

        # Limit order with extended_hours=True
        order = await broker.submit_order(
            symbol="QQQ",
            side="buy",
            qty=2,
            client_order_id="spyqqq-limit-001",
            order_type="limit",
            time_in_force="day",
            limit_price=680.50,
            extended_hours=True,
        )
        assert order.id == "ord-999"
        assert order.order_type == "limit"
        assert order.limit_price == 680.50
        assert order.extended_hours is True

        await broker.cancel_order("ord-999")
    finally:
        await broker.aclose()


@pytest.mark.asyncio
async def test_alpaca_broker_rejects_invalid_extended_hours_combination():
    broker = AlpacaPaperBroker(
        api_key="PK1234567890ABCD",
        api_secret="SECRET_VALUE",
        transport=_make_mock_transport(),
    )
    try:
        with pytest.raises(BrokerError) as exc_info:
            await broker.submit_order(
                symbol="QQQ",
                side="buy",
                qty=1,
                client_order_id="bad-ext",
                order_type="market",
                time_in_force="day",
                extended_hours=True,
            )
        assert exc_info.value.status_code == 400
    finally:
        await broker.aclose()


@pytest.mark.asyncio
async def test_alpaca_broker_invalid_credentials_raises_401():
    broker = AlpacaPaperBroker(
        api_key="BAD_KEY",
        api_secret="BAD_SECRET",
        transport=_make_mock_transport(),
    )
    try:
        with pytest.raises(BrokerError) as exc_info:
            await broker.get_account()
        assert exc_info.value.status_code == 401
        assert exc_info.value.retryable is False
    finally:
        await broker.aclose()
