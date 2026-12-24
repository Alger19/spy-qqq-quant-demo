"""Alpaca Paper Trading connection & realistic order ticket API endpoints."""

from __future__ import annotations

import asyncio
import uuid
from dataclasses import asdict

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from app.adapters.broker import (
    ALPACA_PAPER_BASE_URL,
    AlpacaPaperBroker,
    BrokerError,
    OrderSide,
    OrderType,
    TimeInForce,
)

router = APIRouter(prefix="/api/alpaca", tags=["alpaca-paper"])


class AlpacaSessionManager:
    """In-memory runtime holder for the active Alpaca Paper Trading connection."""

    def __init__(self) -> None:
        self._broker: AlpacaPaperBroker | None = None

    @property
    def broker(self) -> AlpacaPaperBroker | None:
        return self._broker

    async def set_broker(self, broker: AlpacaPaperBroker) -> None:
        if self._broker is not None:
            await self._broker.aclose()
        self._broker = broker

    async def disconnect(self) -> None:
        if self._broker is not None:
            await self._broker.aclose()
            self._broker = None


alpaca_session = AlpacaSessionManager()


class AlpacaConnectRequest(BaseModel):
    api_key: str = Field(..., min_length=6, description="Alpaca Paper API Key ID (通常以 PK 开头)")
    api_secret: str = Field(..., min_length=6, description="Alpaca Paper API Secret Key")
    proxy_url: str | None = Field(
        default=None,
        description="可选 HTTP 代理地址，例如 http://127.0.0.1:15236",
    )


class AlpacaOrderRequest(BaseModel):
    symbol: str = Field(default="QQQ", min_length=1, max_length=12, description="美股标的，如 QQQ、SPY")
    side: OrderSide = Field(default="buy", description="交易方向 buy / sell")
    qty: int = Field(default=1, ge=1, le=100000, description="下单股数（整股）")
    order_type: OrderType = Field(default="market", description="订单类型 market / limit / stop / stop_limit")
    time_in_force: TimeInForce = Field(default="day", description="有效期 day / gtc / opg / cls / ioc / fok")
    limit_price: float | None = Field(default=None, gt=0, description="限价价格（限价单/止损限价单必填）")
    stop_price: float | None = Field(default=None, gt=0, description="止损触发价（止损单/止损限价单必填）")
    extended_hours: bool = Field(default=False, description="是否启用盘前盘后交易（仅支持 limit + day）")


class AccountOut(BaseModel):
    account_id: str
    account_number: str
    status: str
    currency: str
    cash: float
    buying_power: float
    equity: float
    last_equity: float
    portfolio_value: float
    day_pl: float
    day_pl_pct: float
    trading_blocked: bool
    pattern_day_trader: bool


class ClockOut(BaseModel):
    timestamp: str
    is_open: bool
    next_open: str
    next_close: str


class PositionOut(BaseModel):
    symbol: str
    qty: float
    side: str
    avg_entry_price: float
    current_price: float
    market_value: float
    unrealized_pl: float
    unrealized_plpc: float


class OrderOut(BaseModel):
    id: str
    client_order_id: str
    symbol: str
    side: str
    order_type: str
    time_in_force: str
    extended_hours: bool
    qty: float
    filled_qty: float
    limit_price: float | None
    stop_price: float | None
    filled_avg_price: float | None
    status: str
    created_at: str
    filled_at: str | None


class AlpacaOverviewOut(BaseModel):
    connected: bool
    base_url: str = ALPACA_PAPER_BASE_URL
    masked_api_key: str | None = None
    proxy_url: str | None = None
    account: AccountOut | None = None
    clock: ClockOut | None = None
    positions: list[PositionOut] = Field(default_factory=list)
    orders: list[OrderOut] = Field(default_factory=list)


class AlpacaOrderResponse(BaseModel):
    order: OrderOut
    overview: AlpacaOverviewOut


async def _build_overview(broker: AlpacaPaperBroker) -> AlpacaOverviewOut:
    account, clock, positions, orders = await asyncio.gather(
        broker.get_account(),
        broker.get_clock(),
        broker.get_positions(),
        broker.get_orders(status="all", limit=20),
    )
    return AlpacaOverviewOut(
        connected=True,
        base_url=broker.base_url,
        masked_api_key=broker.masked_api_key,
        proxy_url=broker.proxy_url,
        account=AccountOut(**asdict(account)),
        clock=ClockOut(**asdict(clock)),
        positions=[PositionOut(**asdict(p)) for p in positions],
        orders=[OrderOut(**asdict(o)) for o in orders],
    )


def _raise_http_error(exc: BrokerError) -> None:
    status = exc.status_code if exc.status_code and 400 <= exc.status_code < 600 else 502
    raise HTTPException(status_code=status, detail=str(exc)) from exc


@router.get("/status", response_model=AlpacaOverviewOut)
async def get_alpaca_status() -> AlpacaOverviewOut:
    broker = alpaca_session.broker
    if broker is None:
        return AlpacaOverviewOut(connected=False)
    try:
        return await _build_overview(broker)
    except BrokerError as exc:
        _raise_http_error(exc)


@router.post("/connect", response_model=AlpacaOverviewOut)
async def connect_alpaca(req: AlpacaConnectRequest) -> AlpacaOverviewOut:
    candidate = AlpacaPaperBroker(
        api_key=req.api_key,
        api_secret=req.api_secret,
        proxy_url=req.proxy_url,
    )
    try:
        overview = await _build_overview(candidate)
    except BrokerError as exc:
        await candidate.aclose()
        _raise_http_error(exc)

    await alpaca_session.set_broker(candidate)
    return overview


@router.post("/disconnect", response_model=AlpacaOverviewOut)
async def disconnect_alpaca() -> AlpacaOverviewOut:
    await alpaca_session.disconnect()
    return AlpacaOverviewOut(connected=False)


async def _place_order_common(req: AlpacaOrderRequest) -> AlpacaOrderResponse:
    broker = alpaca_session.broker
    if broker is None:
        raise HTTPException(
            status_code=400, detail="尚未连接 Alpaca Paper 账户，请先配置 API Key 并连接"
        )
    client_order_id = f"spyqqq-{req.order_type}-{uuid.uuid4().hex[:10]}"
    try:
        order = await broker.submit_order(
            symbol=req.symbol,
            side=req.side,
            qty=req.qty,
            client_order_id=client_order_id,
            order_type=req.order_type,
            time_in_force=req.time_in_force,
            limit_price=req.limit_price,
            stop_price=req.stop_price,
            extended_hours=req.extended_hours,
        )
        overview = await _build_overview(broker)
    except BrokerError as exc:
        _raise_http_error(exc)

    return AlpacaOrderResponse(
        order=OrderOut(**asdict(order)),
        overview=overview,
    )


@router.post("/orders", response_model=AlpacaOrderResponse)
async def submit_alpaca_order(req: AlpacaOrderRequest) -> AlpacaOrderResponse:
    return await _place_order_common(req)


@router.post("/test-order", response_model=AlpacaOrderResponse)
async def submit_alpaca_test_order(req: AlpacaOrderRequest) -> AlpacaOrderResponse:
    return await _place_order_common(req)


@router.delete("/orders/{order_id}", response_model=AlpacaOverviewOut)
async def cancel_alpaca_order(order_id: str) -> AlpacaOverviewOut:
    broker = alpaca_session.broker
    if broker is None:
        raise HTTPException(status_code=400, detail="尚未连接 Alpaca Paper 账户")
    try:
        await broker.cancel_order(order_id)
        return await _build_overview(broker)
    except BrokerError as exc:
        _raise_http_error(exc)
