"""Free real-time & historical market data adapter with multi-provider failover and index -> ETF fallback."""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass
from datetime import date, datetime, time as dtime, timezone
from typing import Literal, Protocol
from urllib.parse import quote
from zoneinfo import ZoneInfo

import httpx

logger = logging.getLogger(__name__)

US_EASTERN = ZoneInfo("America/New_York")
DataSourceMode = Literal["INDEX_PRIMARY", "ETF_FALLBACK"]

SYMBOL_META: dict[str, dict[str, str]] = {
    "^IXIC": {
        "name": "纳斯达克综合指数",
        "short_label": "IXIC",
        "kind": "INDEX",
        "tencent_quote": "us.IXIC",
        "tencent_kline": "us.IXIC",
    },
    "^GSPC": {
        "name": "标普 500 指数",
        "short_label": "SPX",
        "kind": "INDEX",
        "tencent_quote": "us.INX",
        "tencent_kline": "us.INX",
    },
    "QQQ": {
        "name": "纳指 100 ETF",
        "short_label": "QQQ",
        "kind": "ETF",
        "tencent_quote": "usQQQ",
        "tencent_kline": "usQQQ.OQ",
    },
    "SPY": {
        "name": "标普 500 ETF",
        "short_label": "SPY",
        "kind": "ETF",
        "tencent_quote": "usSPY",
        "tencent_kline": "usSPY.AM",
    },
}

DEFAULT_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json,text/plain,*/*",
}


@dataclass(frozen=True)
class PriceBar:
    timestamp: int  # Unix epoch seconds
    date_str: str  # YYYY-MM-DD (daily) or YYYY-MM-DD HH:MM (intraday ET)
    open: float
    high: float
    low: float
    close: float
    adj_close: float
    volume: int


@dataclass(frozen=True)
class QuoteSnapshot:
    symbol: str
    name: str
    short_label: str
    kind: str  # "INDEX" | "ETF"
    price: float
    prev_close: float
    change: float
    change_pct: float
    day_high: float | None
    day_low: float | None
    volume: int | None
    market_state: str  # REGULAR | PRE | POST | CLOSED
    quote_timestamp: int  # Unix epoch seconds
    quote_time_et: str
    quote_trade_date: date
    currency: str = "USD"
    upstream: str = "Tencent Finance"


class MarketDataError(RuntimeError):
    """Raised when market data cannot be retrieved from upstream."""


class MarketDataProvider(Protocol):
    async def get_daily_history(
        self, symbol: str, range_str: str = "2y", force_refresh: bool = False
    ) -> list[PriceBar]: ...

    async def get_intraday_history(
        self, symbol: str, range_str: str = "1d", interval: str = "1m"
    ) -> list[PriceBar]: ...

    async def get_latest_quotes(
        self, symbols: list[str]
    ) -> tuple[dict[str, QuoteSnapshot], dict[str, str]]: ...


def _current_us_market_state(now_et: datetime | None = None) -> str:
    now_et = now_et or datetime.now(tz=US_EASTERN)
    if now_et.weekday() >= 5:
        return "CLOSED"
    t = now_et.time()
    if dtime(9, 30) <= t < dtime(16, 0):
        return "REGULAR"
    if dtime(4, 0) <= t < dtime(9, 30):
        return "PRE"
    if dtime(16, 0) <= t < dtime(20, 0):
        return "POST"
    return "CLOSED"


def _parse_float(val: str | None) -> float | None:
    if val is None:
        return None
    s = val.strip()
    if not s or s == "--":
        return None
    try:
        return float(s)
    except ValueError:
        return None


def _parse_int(val: str | None) -> int | None:
    f = _parse_float(val)
    return int(f) if f is not None else None


class MultiSourceMarketDataProvider:
    """Free US index & ETF market data provider.

    Primary upstream: Tencent Finance US endpoints (fast, zero-key, no 429, qfq ETF history).
    Secondary upstream failover: Yahoo Finance v8 chart API.
    """

    def __init__(
        self,
        timeout_sec: float = 10.0,
        history_cache_ttl_sec: float = 300.0,
    ) -> None:
        self._timeout_sec = timeout_sec
        self._history_cache_ttl_sec = history_cache_ttl_sec
        self._history_cache: dict[tuple[str, str], tuple[float, list[PriceBar]]] = {}
        self._client: httpx.AsyncClient | None = None

    async def _get_client(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            self._client = httpx.AsyncClient(
                timeout=httpx.Timeout(self._timeout_sec),
                headers=DEFAULT_HEADERS,
                follow_redirects=True,
            )
        return self._client

    async def aclose(self) -> None:
        if self._client is not None and not self._client.is_closed:
            await self._client.aclose()

    # ------------------------------------------------------------------
    # Tencent Finance primary methods
    # ------------------------------------------------------------------
    async def _fetch_tencent_quotes(
        self, symbols: list[str]
    ) -> dict[str, QuoteSnapshot]:
        client = await self._get_client()
        code_to_sym: dict[str, str] = {}
        query_codes: list[str] = []
        for sym in symbols:
            meta = SYMBOL_META.get(sym)
            if not meta:
                continue
            tq = meta["tencent_quote"]
            code_to_sym[tq] = sym
            query_codes.append(tq)

        if not query_codes:
            return {}

        url = f"https://qt.gtimg.cn/q={','.join(query_codes)}"
        resp = await client.get(url)
        resp.raise_for_status()
        text = resp.content.decode("gbk", errors="replace")

        now_et = datetime.now(tz=US_EASTERN)
        market_state = _current_us_market_state(now_et)
        snapshots: dict[str, QuoteSnapshot] = {}

        for raw_line in text.strip().splitlines():
            line = raw_line.strip()
            if not line or "=" not in line or "~" not in line:
                continue
            prefix, body = line.split("=", 1)
            q_code = prefix.removeprefix("v_").strip()
            sym = code_to_sym.get(q_code)
            if not sym:
                continue
            fields = body.strip().strip(';').strip('"').split("~")
            if len(fields) < 35:
                continue

            price = _parse_float(fields[3])
            if price is None or price <= 0:
                continue
            prev_close = _parse_float(fields[4]) or price
            change = _parse_float(fields[31])
            if change is None:
                change = price - prev_close
            change_pct = _parse_float(fields[32])
            if change_pct is None:
                change_pct = (change / prev_close * 100.0) if prev_close else 0.0

            day_high = _parse_float(fields[33])
            day_low = _parse_float(fields[34])
            volume = _parse_int(fields[6])
            raw_time = fields[30].strip() if len(fields) > 30 else ""

            try:
                dt_naive = datetime.strptime(raw_time, "%Y-%m-%d %H:%M:%S")
                dt_et = dt_naive.replace(tzinfo=US_EASTERN)
            except ValueError:
                dt_et = now_et

            info = SYMBOL_META[sym]
            snapshots[sym] = QuoteSnapshot(
                symbol=sym,
                name=info["name"],
                short_label=info["short_label"],
                kind=info["kind"],
                price=price,
                prev_close=prev_close,
                change=change,
                change_pct=change_pct,
                day_high=day_high,
                day_low=day_low,
                volume=volume,
                market_state=market_state,
                quote_timestamp=int(dt_et.timestamp()),
                quote_time_et=dt_et.strftime("%Y-%m-%d %H:%M:%S ET"),
                quote_trade_date=dt_et.date(),
                currency="USD",
                upstream="Tencent Finance",
            )
        return snapshots

    async def _fetch_tencent_daily_history(
        self, symbol: str, limit: int = 640
    ) -> list[PriceBar]:
        meta = SYMBOL_META.get(symbol)
        if not meta:
            raise MarketDataError(f"Unsupported symbol: {symbol}")
        tk = meta["tencent_kline"]
        client = await self._get_client()
        url = "https://web.ifzq.gtimg.cn/appstock/app/usfqkline/get"
        params = {"param": f"{tk},day,,,{limit},qfq"}
        resp = await client.get(url, params=params)
        resp.raise_for_status()
        payload = resp.json()
        node = (payload.get("data") or {}).get(tk) or {}
        # ETFs return qfqday (forward adjusted), indices return day
        rows = node.get("qfqday") or node.get("day") or []
        if not rows:
            raise MarketDataError(f"Tencent daily kline returned empty for {symbol}")

        bars: list[PriceBar] = []
        for row in rows:
            if len(row) < 5:
                continue
            date_s = str(row[0])[:10]
            o = _parse_float(str(row[1]))
            c = _parse_float(str(row[2]))
            h = _parse_float(str(row[3]))
            lo = _parse_float(str(row[4]))
            vol = _parse_int(str(row[5])) if len(row) > 5 else 0
            if c is None:
                continue
            dt_et = datetime.strptime(date_s, "%Y-%m-%d").replace(
                hour=16, minute=0, tzinfo=US_EASTERN
            )
            bars.append(
                PriceBar(
                    timestamp=int(dt_et.timestamp()),
                    date_str=date_s,
                    open=o if o is not None else c,
                    high=h if h is not None else c,
                    low=lo if lo is not None else c,
                    close=c,
                    adj_close=c,  # qfqday is already forward-adjusted
                    volume=vol or 0,
                )
            )
        return bars

    async def _fetch_tencent_intraday_history(self, symbol: str) -> list[PriceBar]:
        meta = SYMBOL_META.get(symbol)
        if not meta:
            raise MarketDataError(f"Unsupported symbol: {symbol}")
        tk = meta["tencent_kline"]
        client = await self._get_client()
        url = "https://web.ifzq.gtimg.cn/appstock/app/UsMinute/query"
        resp = await client.get(url, params={"code": tk})
        resp.raise_for_status()
        payload = resp.json()
        data_node = ((payload.get("data") or {}).get(tk) or {}).get("data") or {}
        trade_date_raw = str(data_node.get("date") or "")
        rows = data_node.get("data") or []
        if not rows or len(trade_date_raw) != 8:
            raise MarketDataError(f"Tencent minute feed empty for {symbol}")

        date_iso = f"{trade_date_raw[:4]}-{trade_date_raw[4:6]}-{trade_date_raw[6:8]}"
        bars: list[PriceBar] = []
        prev_cum_vol = 0
        for item in rows:
            parts = str(item).split()
            if len(parts) < 2:
                continue
            hhmm = parts[0]
            p = _parse_float(parts[1])
            cum_vol = _parse_int(parts[2]) if len(parts) > 2 else 0
            if p is None or len(hhmm) != 4:
                continue
            time_str = f"{date_iso} {hhmm[:2]}:{hhmm[2:]}"
            dt_et = datetime.strptime(time_str, "%Y-%m-%d %H:%M").replace(
                tzinfo=US_EASTERN
            )
            bar_vol = max(0, (cum_vol or 0) - prev_cum_vol)
            prev_cum_vol = cum_vol or prev_cum_vol
            bars.append(
                PriceBar(
                    timestamp=int(dt_et.timestamp()),
                    date_str=time_str,
                    open=p,
                    high=p,
                    low=p,
                    close=p,
                    adj_close=p,
                    volume=bar_vol,
                )
            )
        return bars

    # ------------------------------------------------------------------
    # Yahoo Finance secondary failover methods
    # ------------------------------------------------------------------
    async def _fetch_yahoo_chart(
        self, symbol: str, range_str: str, interval: str
    ) -> dict:
        client = await self._get_client()
        encoded = quote(symbol, safe="")
        url = f"https://query1.finance.yahoo.com/v8/finance/chart/{encoded}"
        resp = await client.get(
            url,
            params={
                "range": range_str,
                "interval": interval,
                "includePrePost": "false",
            },
        )
        resp.raise_for_status()
        chart = resp.json().get("chart", {})
        if chart.get("error") or not chart.get("result"):
            raise MarketDataError(f"Yahoo chart error for {symbol}: {chart.get('error')}")
        return chart["result"][0]

    async def _fetch_yahoo_quote(self, symbol: str) -> QuoteSnapshot:
        res = await self._fetch_yahoo_chart(symbol, range_str="1d", interval="5m")
        meta = res.get("meta") or {}
        price = meta.get("regularMarketPrice")
        if price is None:
            raise MarketDataError(f"Yahoo returned no price for {symbol}")
        prev = meta.get("chartPreviousClose") or meta.get("previousClose") or price
        price_f = float(price)
        prev_f = float(prev)
        change = price_f - prev_f
        change_pct = (change / prev_f * 100.0) if prev_f else 0.0
        ts = int(meta.get("regularMarketTime") or time.time())
        dt_et = datetime.fromtimestamp(ts, tz=timezone.utc).astimezone(US_EASTERN)
        info = SYMBOL_META[symbol]
        return QuoteSnapshot(
            symbol=symbol,
            name=info["name"],
            short_label=info["short_label"],
            kind=info["kind"],
            price=price_f,
            prev_close=prev_f,
            change=change,
            change_pct=change_pct,
            day_high=float(meta["regularMarketDayHigh"])
            if meta.get("regularMarketDayHigh") is not None
            else None,
            day_low=float(meta["regularMarketDayLow"])
            if meta.get("regularMarketDayLow") is not None
            else None,
            volume=int(meta["regularMarketVolume"])
            if meta.get("regularMarketVolume") is not None
            else None,
            market_state=str(meta.get("marketState") or _current_us_market_state()).upper(),
            quote_timestamp=ts,
            quote_time_et=dt_et.strftime("%Y-%m-%d %H:%M:%S ET"),
            quote_trade_date=dt_et.date(),
            currency=str(meta.get("currency") or "USD"),
            upstream="Yahoo Finance",
        )

    # ------------------------------------------------------------------
    # Public unified MarketDataProvider methods
    # ------------------------------------------------------------------
    async def get_latest_quotes(
        self, symbols: list[str]
    ) -> tuple[dict[str, QuoteSnapshot], dict[str, str]]:
        quotes: dict[str, QuoteSnapshot] = {}
        errors: dict[str, str] = {}

        # 1. Try fast single-call Tencent Finance batch quote
        try:
            quotes = await self._fetch_tencent_quotes(symbols)
        except Exception as exc:  # noqa: BLE001
            logger.warning("Tencent batch quote failed: %s", exc)
            for s in symbols:
                errors[s] = f"Tencent: {exc}"

        # 2. For any missing symbol, fail over to Yahoo Finance
        missing = [s for s in symbols if s not in quotes]
        if missing:
            for sym in missing:
                try:
                    quotes[sym] = await self._fetch_yahoo_quote(sym)
                    errors.pop(sym, None)
                except Exception as exc:  # noqa: BLE001
                    logger.warning("Yahoo failover quote failed for %s: %s", sym, exc)
                    errors[sym] = f"{errors.get(sym, '')}; Yahoo: {exc}".strip("; ")

        return quotes, errors

    async def get_daily_history(
        self, symbol: str, range_str: str = "2y", force_refresh: bool = False
    ) -> list[PriceBar]:
        cache_key = (symbol, range_str)
        now = time.monotonic()
        if not force_refresh and cache_key in self._history_cache:
            cached_at, cached_bars = self._history_cache[cache_key]
            if now - cached_at < self._history_cache_ttl_sec:
                return cached_bars

        limit = 760 if range_str in ("2y", "5y") else 520
        try:
            bars = await self._fetch_tencent_daily_history(symbol, limit=limit)
        except Exception as exc:  # noqa: BLE001
            logger.warning("Tencent daily history failed for %s: %s", symbol, exc)
            raise MarketDataError(
                f"Unable to fetch daily history for {symbol}: {exc}"
            ) from exc

        self._history_cache[cache_key] = (now, bars)
        return bars

    async def get_intraday_history(
        self, symbol: str, range_str: str = "1d", interval: str = "1m"
    ) -> list[PriceBar]:
        _ = (range_str, interval)
        try:
            return await self._fetch_tencent_intraday_history(symbol)
        except Exception as exc:  # noqa: BLE001
            logger.warning("Tencent intraday history failed for %s: %s", symbol, exc)
            raise MarketDataError(
                f"Unable to fetch intraday history for {symbol}: {exc}"
            ) from exc


def extract_completed_daily_closes(
    daily_bars: list[PriceBar],
    quote_trade_date: date,
    use_adj_close: bool,
) -> list[float]:
    """Return completed daily closes strictly prior to quote_trade_date."""
    closes: list[float] = []
    for bar in daily_bars:
        bar_date = date.fromisoformat(bar.date_str[:10])
        if bar_date >= quote_trade_date:
            continue
        closes.append(bar.adj_close if use_adj_close else bar.close)
    return closes


def compute_us_market_session_info(market_states: list[str]) -> dict[str, str | bool]:
    """Return current US market session label & Eastern wall clock."""
    now_et = datetime.now(tz=US_EASTERN)
    normalized = [s.upper() for s in market_states if s and s.upper() != "UNKNOWN"]
    session = normalized[0] if normalized else _current_us_market_state(now_et)

    if session == "REGULAR":
        label = "美股盘中交易"
        is_open = True
    elif session in ("PRE", "PREPRE"):
        session = "PRE"
        label = "美股盘前"
        is_open = False
    elif session in ("POST", "POSTPOST"):
        session = "POST"
        label = "美股盘后"
        is_open = False
    else:
        session = "CLOSED"
        label = "美股休市"
        is_open = False

    return {
        "session": session,
        "label": label,
        "is_open": is_open,
        "eastern_time": now_et.strftime("%Y-%m-%d %H:%M:%S ET"),
    }
