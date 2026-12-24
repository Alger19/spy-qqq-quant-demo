"""Abstract BrokerAdapter protocol and Alpaca Paper Trading implementation."""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Literal, Protocol

import httpx

logger = logging.getLogger(__name__)

ALPACA_PAPER_BASE_URL = "https://paper-api.alpaca.markets"

OrderSide = Literal["buy", "sell"]
OrderType = Literal["market", "limit", "stop", "stop_limit"]
TimeInForce = Literal["day", "gtc", "opg", "cls", "ioc", "fok"]


class BrokerError(RuntimeError):
    """Raised when a broker API request fails."""

    def __init__(
        self,
        message: str,
        status_code: int | None = None,
        retryable: bool = False,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.retryable = retryable


@dataclass(frozen=True)
class AccountSnapshot:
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


@dataclass(frozen=True)
class ClockSnapshot:
    timestamp: str
    is_open: bool
    next_open: str
    next_close: str


@dataclass(frozen=True)
class PositionSnapshot:
    symbol: str
    qty: float
    side: str
    avg_entry_price: float
    current_price: float
    market_value: float
    unrealized_pl: float
    unrealized_plpc: float


@dataclass(frozen=True)
class OrderSnapshot:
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


class BrokerAdapter(Protocol):
    async def get_account(self) -> AccountSnapshot: ...

    async def get_positions(self) -> list[PositionSnapshot]: ...

    async def submit_order(
        self,
        symbol: str,
        side: OrderSide,
        qty: int,
        client_order_id: str,
        order_type: OrderType = "market",
        time_in_force: TimeInForce = "day",
        limit_price: float | None = None,
        stop_price: float | None = None,
        extended_hours: bool = False,
    ) -> OrderSnapshot: ...

    async def get_orders(self, status: str = "all", limit: int = 20) -> list[OrderSnapshot]: ...

    async def cancel_order(self, order_id: str) -> None: ...


def _to_float(val: object, default: float = 0.0) -> float:
    if val is None or val == "":
        return default
    try:
        return float(val)
    except (TypeError, ValueError):
        return default


def _to_opt_float(val: object) -> float | None:
    if val is None or val == "":
        return None
    try:
        return float(val)
    except (TypeError, ValueError):
        return None


def mask_api_key(api_key: str) -> str:
    key = api_key.strip()
    if len(key) <= 8:
        return "*" * len(key)
    return f"{key[:4]}{'*' * (len(key) - 8)}{key[-4:]}"


class AlpacaPaperBroker:
    """Async Alpaca Paper Trading v2 REST client (strictly paper-api.alpaca.markets)."""

    def __init__(
        self,
        api_key: str,
        api_secret: str,
        proxy_url: str | None = None,
        timeout_sec: float = 12.0,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._api_key = api_key.strip()
        self._api_secret = api_secret.strip()
        self._base_url = ALPACA_PAPER_BASE_URL
        self._proxy_url = proxy_url.strip() if proxy_url and proxy_url.strip() else None
        self._timeout_sec = timeout_sec
        self._transport = transport
        self._client: httpx.AsyncClient | None = None

    @property
    def base_url(self) -> str:
        return self._base_url

    @property
    def masked_api_key(self) -> str:
        return mask_api_key(self._api_key)

    @property
    def proxy_url(self) -> str | None:
        return self._proxy_url

    async def _get_client(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            kwargs: dict = {
                "base_url": self._base_url,
                "timeout": httpx.Timeout(self._timeout_sec),
                "headers": {
                    "APCA-API-KEY-ID": self._api_key,
                    "APCA-API-SECRET-KEY": self._api_secret,
                    "Accept": "application/json",
                },
                "trust_env": True,
            }
            if self._proxy_url:
                kwargs["proxy"] = self._proxy_url
            if self._transport is not None:
                kwargs["transport"] = self._transport
            self._client = httpx.AsyncClient(**kwargs)
        return self._client

    async def aclose(self) -> None:
        if self._client is not None and not self._client.is_closed:
            await self._client.aclose()

    async def _request(
        self,
        method: str,
        path: str,
        *,
        params: dict | None = None,
        json_body: dict | None = None,
    ) -> dict | list | None:
        client = await self._get_client()
        try:
            resp = await client.request(method, path, params=params, json=json_body)
        except httpx.TimeoutException as exc:
            raise BrokerError(
                f"连接 Alpaca Paper API 超时（{self._timeout_sec}s），如在国内网络请检查代理配置",
                status_code=504,
                retryable=True,
            ) from exc
        except httpx.HTTPError as exc:
            raise BrokerError(
                f"连接 Alpaca Paper API 网络失败：{exc}",
                status_code=502,
                retryable=True,
            ) from exc

        if resp.status_code == 204:
            return None

        if resp.status_code >= 400:
            detail = ""
            try:
                body = resp.json()
                detail = body.get("message") or str(body)
            except Exception:  # noqa: BLE001
                detail = resp.text[:200]

            if resp.status_code in (401, 403):
                raise BrokerError(
                    f"Alpaca 认证失败 ({resp.status_code})：请确认填写的是 Paper Trading 的 API Key / Secret（{detail}）",
                    status_code=resp.status_code,
                    retryable=False,
                )
            if resp.status_code == 422:
                raise BrokerError(
                    f"Alpaca 拒绝了该订单 ({resp.status_code})：{detail}",
                    status_code=422,
                    retryable=False,
                )
            raise BrokerError(
                f"Alpaca API 返回错误 ({resp.status_code})：{detail}",
                status_code=resp.status_code,
                retryable=resp.status_code >= 500 or resp.status_code == 429,
            )

        return resp.json()

    async def get_account(self) -> AccountSnapshot:
        data = await self._request("GET", "/v2/account")
        assert isinstance(data, dict)
        equity = _to_float(data.get("equity"))
        last_equity = _to_float(data.get("last_equity"), equity)
        day_pl = equity - last_equity
        day_pl_pct = (day_pl / last_equity * 100.0) if last_equity else 0.0
        return AccountSnapshot(
            account_id=str(data.get("id") or ""),
            account_number=str(data.get("account_number") or ""),
            status=str(data.get("status") or "UNKNOWN"),
            currency=str(data.get("currency") or "USD"),
            cash=_to_float(data.get("cash")),
            buying_power=_to_float(data.get("buying_power")),
            equity=equity,
            last_equity=last_equity,
            portfolio_value=_to_float(data.get("portfolio_value"), equity),
            day_pl=day_pl,
            day_pl_pct=day_pl_pct,
            trading_blocked=bool(data.get("trading_blocked", False)),
            pattern_day_trader=bool(data.get("pattern_day_trader", False)),
        )

    async def get_clock(self) -> ClockSnapshot:
        data = await self._request("GET", "/v2/clock")
        assert isinstance(data, dict)
        return ClockSnapshot(
            timestamp=str(data.get("timestamp") or ""),
            is_open=bool(data.get("is_open", False)),
            next_open=str(data.get("next_open") or ""),
            next_close=str(data.get("next_close") or ""),
        )

    async def get_positions(self) -> list[PositionSnapshot]:
        data = await self._request("GET", "/v2/positions")
        assert isinstance(data, list)
        positions: list[PositionSnapshot] = []
        for item in data:
            positions.append(
                PositionSnapshot(
                    symbol=str(item.get("symbol") or ""),
                    qty=_to_float(item.get("qty")),
                    side=str(item.get("side") or "long"),
                    avg_entry_price=_to_float(item.get("avg_entry_price")),
                    current_price=_to_float(item.get("current_price")),
                    market_value=_to_float(item.get("market_value")),
                    unrealized_pl=_to_float(item.get("unrealized_pl")),
                    unrealized_plpc=_to_float(item.get("unrealized_plpc")) * 100.0,
                )
            )
        return positions

    @staticmethod
    def _parse_order(item: dict) -> OrderSnapshot:
        return OrderSnapshot(
            id=str(item.get("id") or ""),
            client_order_id=str(item.get("client_order_id") or ""),
            symbol=str(item.get("symbol") or ""),
            side=str(item.get("side") or ""),
            order_type=str(item.get("type") or "market"),
            time_in_force=str(item.get("time_in_force") or "day"),
            extended_hours=bool(item.get("extended_hours", False)),
            qty=_to_float(item.get("qty")),
            filled_qty=_to_float(item.get("filled_qty")),
            limit_price=_to_opt_float(item.get("limit_price")),
            stop_price=_to_opt_float(item.get("stop_price")),
            filled_avg_price=_to_opt_float(item.get("filled_avg_price")),
            status=str(item.get("status") or ""),
            created_at=str(item.get("created_at") or ""),
            filled_at=str(item["filled_at"]) if item.get("filled_at") else None,
        )

    async def get_orders(self, status: str = "all", limit: int = 20) -> list[OrderSnapshot]:
        data = await self._request(
            "GET",
            "/v2/orders",
            params={"status": status, "limit": limit, "direction": "desc"},
        )
        assert isinstance(data, list)
        return [self._parse_order(item) for item in data]

    async def submit_order(
        self,
        symbol: str,
        side: OrderSide,
        qty: int,
        client_order_id: str,
        order_type: OrderType = "market",
        time_in_force: TimeInForce = "day",
        limit_price: float | None = None,
        stop_price: float | None = None,
        extended_hours: bool = False,
    ) -> OrderSnapshot:
        clean_symbol = symbol.strip().upper()
        if not clean_symbol or not clean_symbol.replace(".", "").isalnum():
            raise BrokerError("股票代码格式不正确（例如 QQQ、SPY）", status_code=400)
        if qty <= 0:
            raise BrokerError("下单股数必须大于 0", status_code=400)

        if order_type in ("limit", "stop_limit"):
            if limit_price is None or limit_price <= 0:
                raise BrokerError("限价单 / 止损限价单必须填写大于 0 的限价价格", status_code=400)
        if order_type in ("stop", "stop_limit"):
            if stop_price is None or stop_price <= 0:
                raise BrokerError("止损单 / 止损限价单必须填写大于 0 的止损触发价", status_code=400)

        if extended_hours:
            if order_type != "limit" or time_in_force != "day":
                raise BrokerError(
                    "Alpaca 盘前盘后交易（extended_hours）仅支持「限价单 (limit) + 当日有效 (day)」",
                    status_code=400,
                )

        payload: dict = {
            "symbol": clean_symbol,
            "qty": str(qty),
            "side": side,
            "type": order_type,
            "time_in_force": time_in_force,
            "extended_hours": extended_hours,
            "client_order_id": client_order_id,
        }
        if order_type in ("limit", "stop_limit") and limit_price is not None:
            payload["limit_price"] = f"{limit_price:.2f}"
        if order_type in ("stop", "stop_limit") and stop_price is not None:
            payload["stop_price"] = f"{stop_price:.2f}"

        data = await self._request("POST", "/v2/orders", json_body=payload)
        assert isinstance(data, dict)
        return self._parse_order(data)

    async def submit_market_order(
        self,
        symbol: str,
        side: OrderSide,
        qty: int,
        client_order_id: str,
    ) -> OrderSnapshot:
        return await self.submit_order(
            symbol=symbol,
            side=side,
            qty=qty,
            client_order_id=client_order_id,
            order_type="market",
            time_in_force="day",
        )

    async def cancel_order(self, order_id: str) -> None:
        await self._request("DELETE", f"/v2/orders/{order_id}")
