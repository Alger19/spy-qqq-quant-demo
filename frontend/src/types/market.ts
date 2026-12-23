export type MAType = "SMA" | "EMA";
export type DataSourceMode = "INDEX_PRIMARY" | "ETF_FALLBACK";
export type ChartRange = "1d" | "6mo" | "1y" | "2y";

export interface QuoteOut {
  symbol: string;
  name: string;
  short_label: string;
  kind: "INDEX" | "ETF" | string;
  price: number;
  prev_close: number;
  change: number;
  change_pct: number;
  day_high: number | null;
  day_low: number | null;
  volume: number | null;
  market_state: string;
  quote_timestamp: number;
  quote_time_et: string;
  currency: string;
}

export interface StrategyIndicatorsOut {
  ma_type: MAType;
  ixic_ma_period: number;
  spx_fast_period: number;
  spx_slow_period: number;
  ixic_symbol: string;
  spx_symbol: string;
  ixic_price: number;
  ixic_ma: number | null;
  ixic_diff: number | null;
  ixic_diff_pct: number | null;
  ixic_above_ma: boolean | null;
  spx_price: number;
  spx_fast_ma: number | null;
  spx_slow_ma: number | null;
  spx_ma_diff: number | null;
  spx_ma_diff_pct: number | null;
  spx_fast_above_slow: boolean | null;
  condition_summary: string;
}

export interface MarketSessionOut {
  session: string;
  label: string;
  is_open: boolean;
  eastern_time: string;
}

export interface MarketSnapshotOut {
  fetched_at_utc: string;
  data_source_mode: DataSourceMode;
  upstream_provider: string;
  fallback_reason: string | null;
  market_session: MarketSessionOut;
  quotes: Record<string, QuoteOut>;
  indicators: StrategyIndicatorsOut;
}

export interface SeriesPointOut {
  time: string;
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  ma_short: number | null;
  ma_long: number | null;
}

export interface MarketSeriesOut {
  symbol: string;
  requested_symbol: string;
  used_fallback: boolean;
  range: ChartRange;
  interval: string;
  ma_type: MAType;
  ma_short_period: number;
  ma_long_period: number | null;
  points: SeriesPointOut[];
}

export interface FeedEvent {
  id: string;
  time: string;
  level: "INFO" | "WARNING" | "ERROR";
  title: string;
  detail: string;
}
