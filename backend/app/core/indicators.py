"""Moving average & live dynamic indicator calculations."""

from __future__ import annotations

from typing import Literal, Sequence

MAType = Literal["SMA", "EMA"]


def compute_sma_series(prices: Sequence[float], period: int) -> list[float | None]:
    """Compute simple moving average series aligned to input prices."""
    if period <= 0:
        raise ValueError("period must be positive")
    n = len(prices)
    result: list[float | None] = [None] * n
    if n < period:
        return result

    running_sum = sum(prices[:period])
    result[period - 1] = running_sum / period
    for i in range(period, n):
        running_sum += prices[i] - prices[i - period]
        result[i] = running_sum / period
    return result


def compute_ema_series(prices: Sequence[float], period: int) -> list[float | None]:
    """Compute exponential moving average series seeded with initial SMA."""
    if period <= 0:
        raise ValueError("period must be positive")
    n = len(prices)
    result: list[float | None] = [None] * n
    if n < period:
        return result

    alpha = 2.0 / (period + 1)
    ema = sum(prices[:period]) / period
    result[period - 1] = ema
    for i in range(period, n):
        ema = alpha * prices[i] + (1.0 - alpha) * ema
        result[i] = ema
    return result


def compute_ma_series(
    prices: Sequence[float],
    period: int,
    ma_type: MAType = "SMA",
) -> list[float | None]:
    if ma_type == "SMA":
        return compute_sma_series(prices, period)
    if ma_type == "EMA":
        return compute_ema_series(prices, period)
    raise ValueError(f"Unsupported ma_type: {ma_type}")


def compute_live_dynamic_ma(
    completed_daily_closes: Sequence[float],
    live_price: float,
    period: int,
    ma_type: MAType = "SMA",
) -> float | None:
    """Compute live intraday daily MA using past N-1 completed closes + current live price.

    Spec Section 2.2:
    - SMA_live = (sum(last N-1 completed closes) + live_price) / N
    - EMA_live = alpha * live_price + (1 - alpha) * EMA_{t-1}
    """
    if period <= 0:
        raise ValueError("period must be positive")
    if ma_type == "SMA":
        if len(completed_daily_closes) < period - 1:
            return None
        prev_window = completed_daily_closes[-(period - 1) :] if period > 1 else []
        return (sum(prev_window) + live_price) / period
    if ma_type == "EMA":
        if len(completed_daily_closes) < period:
            return None
        ema_hist = compute_ema_series(completed_daily_closes, period)
        prev_ema = ema_hist[-1]
        if prev_ema is None:
            return None
        alpha = 2.0 / (period + 1)
        return alpha * live_price + (1.0 - alpha) * prev_ema
    raise ValueError(f"Unsupported ma_type: {ma_type}")
