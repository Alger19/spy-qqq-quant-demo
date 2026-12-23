import pytest

from app.core.indicators import (
    compute_ema_series,
    compute_live_dynamic_ma,
    compute_sma_series,
)


def test_sma_series_basic():
    prices = [10.0, 20.0, 30.0, 40.0, 50.0]
    assert compute_sma_series(prices, 3) == [None, None, 20.0, 30.0, 40.0]


def test_live_dynamic_sma():
    completed = [10.0, 20.0, 30.0]
    # period=3 -> past 2 completed closes (20, 30) + live 40 -> 30.0
    assert compute_live_dynamic_ma(completed, 40.0, 3, "SMA") == pytest.approx(30.0)


def test_live_dynamic_ema():
    completed = [10.0, 20.0, 30.0]
    ema_hist = compute_ema_series(completed, 3)
    assert ema_hist[-1] == pytest.approx(20.0)
    # alpha = 2 / (3 + 1) = 0.5 -> 0.5 * 40 + 0.5 * 20 = 30.0
    assert compute_live_dynamic_ma(completed, 40.0, 3, "EMA") == pytest.approx(30.0)
