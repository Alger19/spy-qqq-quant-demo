import type {
  AlpacaOrderRequest,
  AlpacaOrderResponse,
  AlpacaOverviewOut,
} from "../types/alpaca";

async function parseResponse<T>(res: Response, fallbackMsg: string): Promise<T> {
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.detail || `${fallbackMsg} (${res.status})`);
  }
  return res.json();
}

export async function fetchAlpacaStatus(): Promise<AlpacaOverviewOut> {
  const res = await fetch("/api/alpaca/status");
  return parseResponse<AlpacaOverviewOut>(res, "获取 Alpaca 连接状态失败");
}

export async function connectAlpaca(params: {
  api_key: string;
  api_secret: string;
  proxy_url?: string;
}): Promise<AlpacaOverviewOut> {
  const res = await fetch("/api/alpaca/connect", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      api_key: params.api_key.trim(),
      api_secret: params.api_secret.trim(),
      proxy_url: params.proxy_url?.trim() || null,
    }),
  });
  return parseResponse<AlpacaOverviewOut>(res, "连接 Alpaca Paper API 失败");
}

export async function disconnectAlpaca(): Promise<AlpacaOverviewOut> {
  const res = await fetch("/api/alpaca/disconnect", { method: "POST" });
  return parseResponse<AlpacaOverviewOut>(res, "断开 Alpaca 连接失败");
}

export async function submitAlpacaOrder(
  params: AlpacaOrderRequest
): Promise<AlpacaOrderResponse> {
  const res = await fetch("/api/alpaca/orders", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  return parseResponse<AlpacaOrderResponse>(res, "提交模拟盘订单失败");
}

export async function cancelAlpacaOrder(
  orderId: string
): Promise<AlpacaOverviewOut> {
  const res = await fetch(`/api/alpaca/orders/${encodeURIComponent(orderId)}`, {
    method: "DELETE",
  });
  return parseResponse<AlpacaOverviewOut>(res, "撤单失败");
}
