from datetime import date, timedelta

import pytest

from app.adapters.market_data import (
    MarketDataError,
    MultiSourceMarketDataProvider,
    PriceBar,
    QuoteSnapshot,
    extract_completed_daily_closes,
)
from app.api.market import build_market_snapshot


class FakeProvider(MultiSourceMarketDataProvider):
    def __init__(self, fail_indices: bool = False):
        super().__init__()
        self.fail_indices = fail_indices

    async def get_latest_quotes(
        self, symbols: list[str]
    ) -> tuple[dict[str, QuoteSnapshot], dict[str, str]]:
        prices = {"^IXIC": 24888.18, "^GSPC": 7301.33, "QQQ": 677.90, "SPY": 727.39}
        quotes: dict[str, QuoteSnapshot] = {}
        errors: dict[str, str] = {}
        for symbol in symbols:
            if self.fail_indices and symbol.startswith("^"):
                errors[symbol] = f"Simulated outage for {symbol}"
                continue
            quotes[symbol] = QuoteSnapshot(
                symbol=symbol,
                name=symbol,
                short_label=symbol.lstrip("^"),
                kind="INDEX" if symbol.startswith("^") else "ETF",
                price=prices[symbol],
                prev_close=prices[symbol] * 0.99,
                change=prices[symbol] * 0.01,
                change_pct=1.0,
                day_high=prices[symbol] * 1.01,
                day_low=prices[symbol] * 0.98,
                volume=1000000,
                market_state="REGULAR",
                quote_timestamp=1734700000,
                quote_time_et="2026-12-21 10:00:00 ET",
                quote_trade_date=date(2026, 12, 21),
                upstream="FakeProvider",
            )
        return quotes, errors

    async def get_daily_history(
        self, symbol: str, range_str: str = "2y", force_refresh: bool = False
    ) -> list[PriceBar]:
        if self.fail_indices and symbol.startswith("^"):
            raise MarketDataError(f"Simulated history outage for {symbol}")
        base = {"^IXIC": 22500.0, "^GSPC": 6700.0, "QQQ": 620.0, "SPY": 670.0}[symbol]
        start = date(2025, 1, 1)
        bars: list[PriceBar] = []
        for i in range(250):
            d = start + timedelta(days=i)
            val = base + i * 2.0
            bars.append(
                PriceBar(
                    timestamp=1700000000 + i * 86400,
                    date_str=d.isoformat(),
                    open=val,
                    high=val,
                    low=val,
                    close=val,
                    adj_close=val,
                    volume=1000,
                )
            )
        return bars


def test_extract_completed_daily_closes_excludes_today():
    bars = [
        PriceBar(1, "2026-12-18", 10, 10, 10, 10.0, 9.5, 100),
        PriceBar(2, "2026-12-21", 11, 11, 11, 11.0, 11.0, 100),
    ]
    assert extract_completed_daily_closes(
        bars, date(2026, 12, 21), use_adj_close=False
    ) == [10.0]
    assert extract_completed_daily_closes(
        bars, date(2026, 12, 21), use_adj_close=True
    ) == [9.5]


@pytest.mark.asyncio
async def test_snapshot_primary_index_mode():
    snap = await build_market_snapshot(FakeProvider(fail_indices=False))
    assert snap.data_source_mode == "INDEX_PRIMARY"
    assert snap.fallback_reason is None
    assert snap.indicators.ixic_symbol == "^IXIC"
    assert snap.indicators.spx_symbol == "^GSPC"
    assert snap.indicators.ixic_ma is not None
    assert snap.indicators.spx_fast_ma is not None
    assert snap.indicators.spx_slow_ma is not None


@pytest.mark.asyncio
async def test_snapshot_automatic_etf_fallback():
    snap = await build_market_snapshot(FakeProvider(fail_indices=True))
    assert snap.data_source_mode == "ETF_FALLBACK"
    assert snap.fallback_reason is not None
    assert snap.indicators.ixic_symbol == "QQQ"
    assert snap.indicators.spx_symbol == "SPY"
    assert snap.indicators.ixic_ma is not None
