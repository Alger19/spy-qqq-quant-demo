"""Real-time market data REST & WebSocket API endpoints."""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timezone
from typing import Literal

from fastapi import APIRouter, HTTPException, Query, WebSocket, WebSocketDisconnect
from pydantic import BaseModel

from app.adapters.market_data import (
    DataSourceMode,
    MarketDataError,
    MultiSourceMarketDataProvider,
    QuoteSnapshot,
    compute_us_market_session_info,
    extract_completed_daily_closes,
)
from app.core.indicators import MAType, compute_live_dynamic_ma, compute_ma_series

logger = logging.getLogger(__name__)
router = APIRouter()

# Shared provider instance
market_provider = MultiSourceMarketDataProvider()


class QuoteOut(BaseModel):
    symbol: str
    name: str
    short_label: str
    kind: str
    price: float
    prev_close: float
    change: float
    change_pct: float
    day_high: float | None = None
    day_low: float | None = None
    volume: int | None = None
    market_state: str
    quote_timestamp: int
    quote_time_et: str
    currency: str = "USD"
    upstream: str = "Tencent Finance"

    @classmethod
    def from_snapshot(cls, snap: QuoteSnapshot) -> "QuoteOut":
        return cls(
            symbol=snap.symbol,
            name=snap.name,
            short_label=snap.short_label,
            kind=snap.kind,
            price=round(snap.price, 4),
            prev_close=round(snap.prev_close, 4),
            change=round(snap.change, 4),
            change_pct=round(snap.change_pct, 4),
            day_high=round(snap.day_high, 4) if snap.day_high is not None else None,
            day_low=round(snap.day_low, 4) if snap.day_low is not None else None,
            volume=snap.volume,
            market_state=snap.market_state,
            quote_timestamp=snap.quote_timestamp,
            quote_time_et=snap.quote_time_et,
            currency=snap.currency,
            upstream=snap.upstream,
        )


class StrategyIndicatorsOut(BaseModel):
    ma_type: MAType
    ixic_ma_period: int
    spx_fast_period: int
    spx_slow_period: int
    ixic_symbol: str
    spx_symbol: str
    ixic_price: float
    ixic_ma: float | None
    ixic_diff: float | None
    ixic_diff_pct: float | None
    ixic_above_ma: bool | None
    spx_price: float
    spx_fast_ma: float | None
    spx_slow_ma: float | None
    spx_ma_diff: float | None
    spx_ma_diff_pct: float | None
    spx_fast_above_slow: bool | None
    condition_summary: str


class MarketSessionOut(BaseModel):
    session: str
    label: str
    is_open: bool
    eastern_time: str


class MarketSnapshotOut(BaseModel):
    fetched_at_utc: str
    data_source_mode: DataSourceMode
    upstream_provider: str
    fallback_reason: str | None = None
    market_session: MarketSessionOut
    quotes: dict[str, QuoteOut]
    indicators: StrategyIndicatorsOut


class SeriesPointOut(BaseModel):
    time: str
    timestamp: int
    open: float
    high: float
    low: float
    close: float
    volume: int
    ma_short: float | None = None
    ma_long: float | None = None


class MarketSeriesOut(BaseModel):
    symbol: str
    requested_symbol: str
    used_fallback: bool
    range: str
    interval: str
    ma_type: MAType
    ma_short_period: int
    ma_long_period: int | None = None
    points: list[SeriesPointOut]


async def build_market_snapshot(
    provider: MultiSourceMarketDataProvider,
    force_fallback: bool = False,
    ma_type: MAType = "SMA",
    ixic_ma_period: int = 30,
    spx_fast_period: int = 50,
    spx_slow_period: int = 200,
    force_refresh_history: bool = False,
) -> MarketSnapshotOut:
    """Fetch live quotes & compute live dynamic strategy indicators with automatic fallback."""
    fallback_reason: str | None = None
    data_source_mode: DataSourceMode = "INDEX_PRIMARY"

    symbols_to_fetch = (
        ["QQQ", "SPY"] if force_fallback else ["^IXIC", "^GSPC", "QQQ", "SPY"]
    )
    quote_map, errors = await provider.get_latest_quotes(symbols_to_fetch)

    if force_fallback:
        data_source_mode = "ETF_FALLBACK"
        fallback_reason = "用户已手动开启 ETF 降级测试模式（使用 QQQ / SPY 计算均线）"
    elif "^IXIC" not in quote_map or "^GSPC" not in quote_map:
        data_source_mode = "ETF_FALLBACK"
        missing = [s for s in ("^IXIC", "^GSPC") if s not in quote_map]
        detail = "; ".join(f"{s}: {errors.get(s, 'unavailable')}" for s in missing)
        fallback_reason = f"指数主源拉取失败，已自动降级为 ETF 行情（{detail}）"

    ixic_sym = "QQQ" if data_source_mode == "ETF_FALLBACK" else "^IXIC"
    spx_sym = "SPY" if data_source_mode == "ETF_FALLBACK" else "^GSPC"

    if ixic_sym not in quote_map or spx_sym not in quote_map:
        raise MarketDataError(
            f"核心行情获取失败（缺少 {ixic_sym} 或 {spx_sym}），错误详情: {errors}"
        )

    use_adj = data_source_mode == "ETF_FALLBACK"

    try:
        ixic_hist, spx_hist = await asyncio.gather(
            provider.get_daily_history(
                ixic_sym, range_str="2y", force_refresh=force_refresh_history
            ),
            provider.get_daily_history(
                spx_sym, range_str="2y", force_refresh=force_refresh_history
            ),
        )
    except MarketDataError as exc:
        if (
            data_source_mode == "INDEX_PRIMARY"
            and "QQQ" in quote_map
            and "SPY" in quote_map
        ):
            data_source_mode = "ETF_FALLBACK"
            fallback_reason = f"指数历史日线拉取失败，已自动降级为 ETF 源（{exc}）"
            ixic_sym, spx_sym = "QQQ", "SPY"
            use_adj = True
            ixic_hist, spx_hist = await asyncio.gather(
                provider.get_daily_history(
                    ixic_sym, range_str="2y", force_refresh=force_refresh_history
                ),
                provider.get_daily_history(
                    spx_sym, range_str="2y", force_refresh=force_refresh_history
                ),
            )
        else:
            raise

    ixic_quote = quote_map[ixic_sym]
    spx_quote = quote_map[spx_sym]

    ixic_completed = extract_completed_daily_closes(
        ixic_hist, ixic_quote.quote_trade_date, use_adj_close=use_adj
    )
    spx_completed = extract_completed_daily_closes(
        spx_hist, spx_quote.quote_trade_date, use_adj_close=use_adj
    )

    ixic_ma = compute_live_dynamic_ma(
        ixic_completed, ixic_quote.price, ixic_ma_period, ma_type=ma_type
    )
    spx_fast_ma = compute_live_dynamic_ma(
        spx_completed, spx_quote.price, spx_fast_period, ma_type=ma_type
    )
    spx_slow_ma = compute_live_dynamic_ma(
        spx_completed, spx_quote.price, spx_slow_period, ma_type=ma_type
    )

    ixic_diff = (ixic_quote.price - ixic_ma) if ixic_ma is not None else None
    ixic_diff_pct = (
        (ixic_diff / ixic_ma * 100.0) if (ixic_diff is not None and ixic_ma) else None
    )
    ixic_above = (ixic_quote.price > ixic_ma) if ixic_ma is not None else None

    spx_ma_diff = (
        (spx_fast_ma - spx_slow_ma)
        if (spx_fast_ma is not None and spx_slow_ma is not None)
        else None
    )
    spx_ma_diff_pct = (
        (spx_ma_diff / spx_slow_ma * 100.0)
        if (spx_ma_diff is not None and spx_slow_ma)
        else None
    )
    spx_fast_above = (
        (spx_fast_ma > spx_slow_ma)
        if (spx_fast_ma is not None and spx_slow_ma is not None)
        else None
    )

    if ixic_above is True:
        cond_summary = (
            f"{ixic_sym} 位于 {ma_type}{ixic_ma_period} 上方（多头区间）；"
            f"空仓时若由下方上穿将触发 BUY_QQQ，持 QQQ 时继续持有"
        )
    elif ixic_above is False and spx_fast_above is True:
        cond_summary = (
            f"{ixic_sym} 位于 {ma_type}{ixic_ma_period} 下方，且 {spx_sym} {ma_type}{spx_fast_period} > {ma_type}{spx_slow_period}；"
            f"持 QQQ 关注下穿卖出，空仓关注标普金叉 BUY_SPY"
        )
    elif ixic_above is False and spx_fast_above is False:
        cond_summary = (
            f"{ixic_sym} 低于 {ma_type}{ixic_ma_period} 且 {spx_sym} {ma_type}{spx_fast_period} ≤ {ma_type}{spx_slow_period}（防御区间，偏向 CASH）"
        )
    else:
        cond_summary = "历史数据长度不足，部分均线尚未形成"

    session_info = compute_us_market_session_info(
        [q.market_state for q in quote_map.values()]
    )
    upstreams = sorted({q.upstream for q in quote_map.values()})

    return MarketSnapshotOut(
        fetched_at_utc=datetime.now(tz=timezone.utc).isoformat(),
        data_source_mode=data_source_mode,
        upstream_provider=" / ".join(upstreams) or "Tencent Finance",
        fallback_reason=fallback_reason,
        market_session=MarketSessionOut(**session_info),
        quotes={sym: QuoteOut.from_snapshot(snap) for sym, snap in quote_map.items()},
        indicators=StrategyIndicatorsOut(
            ma_type=ma_type,
            ixic_ma_period=ixic_ma_period,
            spx_fast_period=spx_fast_period,
            spx_slow_period=spx_slow_period,
            ixic_symbol=ixic_sym,
            spx_symbol=spx_sym,
            ixic_price=round(ixic_quote.price, 4),
            ixic_ma=round(ixic_ma, 4) if ixic_ma is not None else None,
            ixic_diff=round(ixic_diff, 4) if ixic_diff is not None else None,
            ixic_diff_pct=round(ixic_diff_pct, 4) if ixic_diff_pct is not None else None,
            ixic_above_ma=ixic_above,
            spx_price=round(spx_quote.price, 4),
            spx_fast_ma=round(spx_fast_ma, 4) if spx_fast_ma is not None else None,
            spx_slow_ma=round(spx_slow_ma, 4) if spx_slow_ma is not None else None,
            spx_ma_diff=round(spx_ma_diff, 4) if spx_ma_diff is not None else None,
            spx_ma_diff_pct=round(spx_ma_diff_pct, 4)
            if spx_ma_diff_pct is not None
            else None,
            spx_fast_above_slow=spx_fast_above,
            condition_summary=cond_summary,
        ),
    )


@router.get("/api/health")
async def health_check() -> dict[str, str]:
    return {"status": "ok", "service": "spy-qqq-quant-backend"}


@router.get("/api/market/snapshot", response_model=MarketSnapshotOut)
async def get_market_snapshot(
    force_fallback: bool = Query(default=False, description="强制使用 ETF 降级源"),
    ma_type: MAType = Query(default="SMA", description="均线类型 SMA 或 EMA"),
    ixic_ma: int = Query(default=30, ge=2, le=300, description="IXIC 均线周期"),
    spx_fast: int = Query(default=50, ge=2, le=300, description="SPX 快均线周期"),
    spx_slow: int = Query(default=200, ge=5, le=500, description="SPX 慢均线周期"),
    refresh_history: bool = Query(default=False, description="强制刷新历史缓存"),
) -> MarketSnapshotOut:
    if spx_fast >= spx_slow:
        raise HTTPException(
            status_code=400, detail="SPX 快均线周期必须小于慢均线周期"
        )
    try:
        return await build_market_snapshot(
            market_provider,
            force_fallback=force_fallback,
            ma_type=ma_type,
            ixic_ma_period=ixic_ma,
            spx_fast_period=spx_fast,
            spx_slow_period=spx_slow,
            force_refresh_history=refresh_history,
        )
    except MarketDataError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.get("/api/market/series", response_model=MarketSeriesOut)
async def get_market_series(
    symbol: Literal["^IXIC", "^GSPC", "QQQ", "SPY"] = Query(default="^IXIC"),
    range_str: Literal["1d", "6mo", "1y", "2y"] = Query(default="1y", alias="range"),
    ma_type: MAType = Query(default="SMA"),
    ma_short: int = Query(default=30, ge=2, le=300),
    ma_long: int | None = Query(default=None, ge=5, le=500),
) -> MarketSeriesOut:
    """Return historical daily or 1d intraday 1-minute series with overlaid moving averages."""
    used_fallback = False
    actual_symbol = symbol
    fallback_map = {"^IXIC": "QQQ", "^GSPC": "SPY"}

    is_intraday = range_str == "1d"
    interval = "1m" if is_intraday else "1d"

    try:
        if is_intraday:
            full_bars = await market_provider.get_intraday_history(
                actual_symbol, range_str="1d", interval="1m"
            )
        else:
            full_bars = await market_provider.get_daily_history(
                actual_symbol, range_str=range_str
            )
    except MarketDataError as exc:
        if symbol in fallback_map:
            used_fallback = True
            actual_symbol = fallback_map[symbol]
            try:
                if is_intraday:
                    full_bars = await market_provider.get_intraday_history(
                        actual_symbol, range_str="1d", interval="1m"
                    )
                else:
                    full_bars = await market_provider.get_daily_history(
                        actual_symbol, range_str=range_str
                    )
            except MarketDataError as exc2:
                raise HTTPException(status_code=503, detail=str(exc2)) from exc2
        else:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

    use_adj = (not is_intraday) and actual_symbol in ("QQQ", "SPY")
    price_series = [b.adj_close if use_adj else b.close for b in full_bars]

    ma_short_vals = compute_ma_series(price_series, ma_short, ma_type=ma_type)
    ma_long_vals = (
        compute_ma_series(price_series, ma_long, ma_type=ma_type)
        if ma_long is not None
        else [None] * len(price_series)
    )

    if is_intraday:
        display_start = 0
    else:
        window_days = {"6mo": 126, "1y": 252, "2y": 504}.get(range_str, 252)
        display_start = max(0, len(full_bars) - window_days)

    points: list[SeriesPointOut] = []
    for i in range(display_start, len(full_bars)):
        b = full_bars[i]
        c_val = b.adj_close if use_adj else b.close
        points.append(
            SeriesPointOut(
                time=b.date_str,
                timestamp=b.timestamp,
                open=round(b.open, 4),
                high=round(b.high, 4),
                low=round(b.low, 4),
                close=round(c_val, 4),
                volume=b.volume,
                ma_short=round(ma_short_vals[i], 4)
                if ma_short_vals[i] is not None
                else None,
                ma_long=round(ma_long_vals[i], 4)
                if ma_long_vals[i] is not None
                else None,
            )
        )

    return MarketSeriesOut(
        symbol=actual_symbol,
        requested_symbol=symbol,
        used_fallback=used_fallback,
        range=range_str,
        interval=interval,
        ma_type=ma_type,
        ma_short_period=ma_short,
        ma_long_period=ma_long,
        points=points,
    )


@router.websocket("/api/ws/market")
async def websocket_market_stream(websocket: WebSocket) -> None:
    """Push real-time market snapshots over WebSocket with dynamic client settings."""
    await websocket.accept()
    state = {
        "interval_sec": 15,
        "force_fallback": False,
        "ma_type": "SMA",
        "ixic_ma": 30,
        "spx_fast": 50,
        "spx_slow": 200,
        "paused": False,
    }
    trigger_event = asyncio.Event()
    trigger_event.set()

    async def receiver() -> None:
        while True:
            msg = await websocket.receive_json()
            action = msg.get("action")
            if action == "configure":
                if "interval_sec" in msg:
                    state["interval_sec"] = max(5, min(300, int(msg["interval_sec"])))
                if "force_fallback" in msg:
                    state["force_fallback"] = bool(msg["force_fallback"])
                if "ma_type" in msg and msg["ma_type"] in ("SMA", "EMA"):
                    state["ma_type"] = msg["ma_type"]
                if "ixic_ma" in msg:
                    state["ixic_ma"] = max(2, min(300, int(msg["ixic_ma"])))
                if "spx_fast" in msg:
                    state["spx_fast"] = max(2, min(300, int(msg["spx_fast"])))
                if "spx_slow" in msg:
                    state["spx_slow"] = max(5, min(500, int(msg["spx_slow"])))
                if "paused" in msg:
                    state["paused"] = bool(msg["paused"])
                trigger_event.set()
            elif action == "refresh":
                trigger_event.set()

    recv_task = asyncio.create_task(receiver())
    try:
        while True:
            if not state["paused"] or trigger_event.is_set():
                trigger_event.clear()
                try:
                    snapshot = await build_market_snapshot(
                        market_provider,
                        force_fallback=bool(state["force_fallback"]),
                        ma_type=state["ma_type"],  # type: ignore[arg-type]
                        ixic_ma_period=int(state["ixic_ma"]),
                        spx_fast_period=int(state["spx_fast"]),
                        spx_slow_period=int(state["spx_slow"]),
                    )
                    await websocket.send_json(
                        {"type": "snapshot", "data": snapshot.model_dump()}
                    )
                except Exception as exc:  # noqa: BLE001
                    logger.warning("WebSocket snapshot push failed: %s", exc)
                    await websocket.send_json(
                        {"type": "error", "message": str(exc)}
                    )

            try:
                await asyncio.wait_for(
                    trigger_event.wait(), timeout=float(state["interval_sec"])
                )
            except asyncio.TimeoutError:
                pass
    except WebSocketDisconnect:
        logger.info("WebSocket client disconnected")
    finally:
        recv_task.cancel()
        try:
            await recv_task
        except (asyncio.CancelledError, WebSocketDisconnect):
            pass
