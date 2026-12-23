import type {
  ChartRange,
  MarketSeriesOut,
  MarketSnapshotOut,
  MAType,
} from "../types/market";

export interface SnapshotQueryParams {
  force_fallback: boolean;
  ma_type: MAType;
  ixic_ma: number;
  spx_fast: number;
  spx_slow: number;
  refresh_history?: boolean;
}

export async function fetchMarketSnapshot(
  params: SnapshotQueryParams
): Promise<MarketSnapshotOut> {
  const qs = new URLSearchParams({
    force_fallback: String(params.force_fallback),
    ma_type: params.ma_type,
    ixic_ma: String(params.ixic_ma),
    spx_fast: String(params.spx_fast),
    spx_slow: String(params.spx_slow),
    refresh_history: String(Boolean(params.refresh_history)),
  });
  const res = await fetch(`/api/market/snapshot?${qs.toString()}`);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.detail || `行情请求失败 (${res.status})`);
  }
  return res.json();
}

export async function fetchMarketSeries(params: {
  symbol: "^IXIC" | "^GSPC" | "QQQ" | "SPY";
  range: ChartRange;
  ma_type: MAType;
  ma_short: number;
  ma_long?: number;
}): Promise<MarketSeriesOut> {
  const qs = new URLSearchParams({
    symbol: params.symbol,
    range: params.range,
    ma_type: params.ma_type,
    ma_short: String(params.ma_short),
  });
  if (params.ma_long !== undefined) {
    qs.set("ma_long", String(params.ma_long));
  }
  const res = await fetch(`/api/market/series?${qs.toString()}`);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.detail || `走势数据请求失败 (${res.status})`);
  }
  return res.json();
}

export function getMarketWebSocketUrl(): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/api/ws/market`;
}
