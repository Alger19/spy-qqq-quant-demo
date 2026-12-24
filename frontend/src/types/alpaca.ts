export type AlpacaOrderSide = "buy" | "sell";
export type AlpacaOrderType = "market" | "limit" | "stop" | "stop_limit";
export type AlpacaTimeInForce = "day" | "gtc" | "opg" | "cls" | "ioc" | "fok";

export interface AlpacaAccountOut {
  account_id: string;
  account_number: string;
  status: string;
  currency: string;
  cash: number;
  buying_power: number;
  equity: number;
  last_equity: number;
  portfolio_value: number;
  day_pl: number;
  day_pl_pct: number;
  trading_blocked: boolean;
  pattern_day_trader: boolean;
}

export interface AlpacaClockOut {
  timestamp: string;
  is_open: boolean;
  next_open: string;
  next_close: string;
}

export interface AlpacaPositionOut {
  symbol: string;
  qty: number;
  side: string;
  avg_entry_price: number;
  current_price: number;
  market_value: number;
  unrealized_pl: number;
  unrealized_plpc: number;
}

export interface AlpacaOrderOut {
  id: string;
  client_order_id: string;
  symbol: string;
  side: AlpacaOrderSide | string;
  order_type: AlpacaOrderType | string;
  time_in_force: AlpacaTimeInForce | string;
  extended_hours: boolean;
  qty: number;
  filled_qty: number;
  limit_price: number | null;
  stop_price: number | null;
  filled_avg_price: number | null;
  status: string;
  created_at: string;
  filled_at: string | null;
}

export interface AlpacaOverviewOut {
  connected: boolean;
  base_url: string;
  masked_api_key: string | null;
  proxy_url: string | null;
  account: AlpacaAccountOut | null;
  clock: AlpacaClockOut | null;
  positions: AlpacaPositionOut[];
  orders: AlpacaOrderOut[];
}

export interface AlpacaOrderRequest {
  symbol: string;
  side: AlpacaOrderSide;
  qty: number;
  order_type: AlpacaOrderType;
  time_in_force: AlpacaTimeInForce;
  limit_price?: number | null;
  stop_price?: number | null;
  extended_hours: boolean;
}

export interface AlpacaOrderResponse {
  order: AlpacaOrderOut;
  overview: AlpacaOverviewOut;
}
