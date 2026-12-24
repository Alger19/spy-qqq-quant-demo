import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Eye,
  EyeOff,
  KeyRound,
  MoonStar,
  Plug,
  RefreshCw,
  Send,
  ShieldCheck,
  Trash2,
  Unplug,
  Wallet,
} from "lucide-react";
import {
  cancelAlpacaOrder,
  connectAlpaca,
  disconnectAlpaca,
  fetchAlpacaStatus,
  submitAlpacaOrder,
} from "../api/alpacaApi";
import type {
  AlpacaOrderOut,
  AlpacaOrderSide,
  AlpacaOrderType,
  AlpacaOverviewOut,
  AlpacaTimeInForce,
} from "../types/alpaca";
import type { QuoteOut } from "../types/market";

interface AlpacaPaperPanelProps {
  liveQuotes?: Record<string, QuoteOut>;
  onConnectionChange?: (connected: boolean) => void;
}

const CANCELLABLE_STATUSES = new Set([
  "new",
  "accepted",
  "pending_new",
  "accepted_for_bidding",
  "partially_filled",
]);

const ORDER_TYPE_OPTIONS: { value: AlpacaOrderType; label: string; desc: string }[] = [
  { value: "market", label: "市价单", desc: "Market" },
  { value: "limit", label: "限价单", desc: "Limit" },
  { value: "stop", label: "止损单", desc: "Stop" },
  { value: "stop_limit", label: "止损限价", desc: "Stop Limit" },
];

const TIF_OPTIONS: { value: AlpacaTimeInForce; label: string; hint: string }[] = [
  { value: "day", label: "DAY · 当日有效", hint: "当日收盘前有效（支持盘前盘后限价单）" },
  { value: "gtc", label: "GTC · 撤销前有效", hint: "长期有效直至成交或手动撤单" },
  { value: "opg", label: "OPG · 开盘单 (MOO/LOO)", hint: "仅在常规开盘集合竞价撮合" },
  { value: "cls", label: "CLS · 收盘单 (MOC/LOC)", hint: "仅在常规收盘集合竞价撮合" },
  { value: "ioc", label: "IOC · 立即成交否则撤单", hint: "立即成交可成交部分，剩余自动撤销" },
  { value: "fok", label: "FOK · 全部成交否则撤单", hint: "必须立即全部成交，否则整单撤销" },
];

function fmtUsd(val: number | null | undefined, digits = 2): string {
  if (val === null || val === undefined || Number.isNaN(val)) return "—";
  return `$${val.toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`;
}

function fmtSignedUsd(val: number | null | undefined): string {
  if (val === null || val === undefined || Number.isNaN(val)) return "—";
  const sign = val > 0 ? "+" : val < 0 ? "-" : "";
  return `${sign}$${Math.abs(val).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function fmtIsoShort(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", { hour12: false });
}

export function AlpacaPaperPanel({
  liveQuotes,
  onConnectionChange,
}: AlpacaPaperPanelProps) {
  const [overview, setOverview] = useState<AlpacaOverviewOut | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [apiSecret, setApiSecret] = useState("");
  const [proxyUrl, setProxyUrl] = useState("");
  const [showSecret, setShowSecret] = useState(false);

  const [connecting, setConnecting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Realistic Order Ticket state
  const [orderSymbol, setOrderSymbol] = useState<string>("QQQ");
  const [orderSide, setOrderSide] = useState<AlpacaOrderSide>("buy");
  const [orderType, setOrderType] = useState<AlpacaOrderType>("limit");
  const [timeInForce, setTimeInForce] = useState<AlpacaTimeInForce>("day");
  const [extendedHours, setExtendedHours] = useState<boolean>(false);
  const [orderQty, setOrderQty] = useState<number>(1);
  const [limitPrice, setLimitPrice] = useState<string>("");
  const [stopPrice, setStopPrice] = useState<string>("");

  const [submittingOrder, setSubmittingOrder] = useState(false);
  const [lastOrder, setLastOrder] = useState<AlpacaOrderOut | null>(null);
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  const syncOverview = useCallback(
    (next: AlpacaOverviewOut) => {
      setOverview(next);
      onConnectionChange?.(next.connected);
    },
    [onConnectionChange]
  );

  useEffect(() => {
    fetchAlpacaStatus()
      .then((data) => {
        syncOverview(data);
        if (data.proxy_url) setProxyUrl(data.proxy_url);
      })
      .catch(() => {
        // Not connected yet
      });
  }, [syncOverview]);

  const cleanSymbol = orderSymbol.trim().toUpperCase();
  const currentPosition = useMemo(
    () => overview?.positions.find((p) => p.symbol.toUpperCase() === cleanSymbol),
    [overview?.positions, cleanSymbol]
  );

  // Reference price from live market quotes or current Alpaca position
  const refPrice = useMemo(() => {
    const q = liveQuotes?.[cleanSymbol]?.price;
    if (q && q > 0) return q;
    if (currentPosition && currentPosition.current_price > 0) {
      return currentPosition.current_price;
    }
    return null;
  }, [liveQuotes, cleanSymbol, currentPosition]);

  // Auto-seed limit price when switching symbol if empty
  useEffect(() => {
    if (refPrice && (orderType === "limit" || orderType === "stop_limit") && !limitPrice) {
      setLimitPrice(refPrice.toFixed(2));
    }
  }, [refPrice, orderType, limitPrice]);

  const handleToggleExtendedHours = (checked: boolean) => {
    setExtendedHours(checked);
    if (checked) {
      // Alpaca requires limit + day for extended hours
      setOrderType("limit");
      setTimeInForce("day");
      if (!limitPrice && refPrice) {
        setLimitPrice(refPrice.toFixed(2));
      }
    }
  };

  const handleOrderTypeChange = (nextType: AlpacaOrderType) => {
    setOrderType(nextType);
    if (nextType !== "limit" && extendedHours) {
      setExtendedHours(false);
    }
    if ((nextType === "limit" || nextType === "stop_limit") && !limitPrice && refPrice) {
      setLimitPrice(refPrice.toFixed(2));
    }
    if ((nextType === "stop" || nextType === "stop_limit") && !stopPrice && refPrice) {
      setStopPrice(refPrice.toFixed(2));
    }
  };

  const handleTifChange = (nextTif: AlpacaTimeInForce) => {
    setTimeInForce(nextTif);
    if (nextTif !== "day" && extendedHours) {
      setExtendedHours(false);
    }
  };

  const applyPriceOffset = (pct: number) => {
    if (!refPrice) return;
    const val = refPrice * (1 + pct);
    setLimitPrice(val.toFixed(2));
  };

  const applyBuyAllocation = (ratio: number) => {
    const cash = overview?.account?.cash ?? 0;
    const price =
      orderType === "limit" || orderType === "stop_limit"
        ? Number(limitPrice) || refPrice || 0
        : refPrice || 0;
    if (cash <= 0 || price <= 0) return;
    const qty = Math.floor((cash * ratio) / price);
    setOrderQty(Math.max(1, qty));
  };

  const applySellAllocation = (ratio: number) => {
    if (!currentPosition || currentPosition.qty <= 0) return;
    const qty = Math.floor(currentPosition.qty * ratio);
    setOrderQty(Math.max(1, qty));
  };

  const handleConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!apiKey.trim() || !apiSecret.trim()) {
      setError("请填写 Alpaca Paper API Key ID 和 Secret Key");
      return;
    }
    setConnecting(true);
    setError(null);
    setNotice(null);
    try {
      const data = await connectAlpaca({
        api_key: apiKey,
        api_secret: apiSecret,
        proxy_url: proxyUrl || undefined,
      });
      syncOverview(data);
      setApiSecret("");
      setNotice(
        `连接成功！已接入 Alpaca Paper 账户 ${data.account?.account_number ?? ""}（状态：${data.account?.status ?? "ACTIVE"}）`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setConnecting(false);
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    setError(null);
    try {
      const data = await fetchAlpacaStatus();
      syncOverview(data);
      setNotice("已刷新最新账户余额、持仓与订单列表");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  };

  const handleDisconnect = async () => {
    setError(null);
    setNotice(null);
    try {
      const data = await disconnectAlpaca();
      syncOverview(data);
      setLastOrder(null);
      setNotice("已断开 Alpaca Paper 连接并清除本地内存中的凭证");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSubmitOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cleanSymbol) {
      setError("请输入要交易的美股代码（如 QQQ 或 SPY）");
      return;
    }
    const parsedLimit =
      orderType === "limit" || orderType === "stop_limit"
        ? Number(limitPrice)
        : null;
    const parsedStop =
      orderType === "stop" || orderType === "stop_limit"
        ? Number(stopPrice)
        : null;

    if ((orderType === "limit" || orderType === "stop_limit") && (!parsedLimit || parsedLimit <= 0)) {
      setError("请填写有效的限价价格（必须大于 0）");
      return;
    }
    if ((orderType === "stop" || orderType === "stop_limit") && (!parsedStop || parsedStop <= 0)) {
      setError("请填写有效的止损触发价（必须大于 0）");
      return;
    }

    setSubmittingOrder(true);
    setError(null);
    setNotice(null);
    try {
      const res = await submitAlpacaOrder({
        symbol: cleanSymbol,
        side: orderSide,
        qty: orderQty,
        order_type: orderType,
        time_in_force: timeInForce,
        limit_price: parsedLimit,
        stop_price: parsedStop,
        extended_hours: extendedHours,
      });
      setLastOrder(res.order);
      syncOverview(res.overview);
      setNotice(
        `委托已提交：${res.order.side.toUpperCase()} ${res.order.qty} 股 ${res.order.symbol}（${res.order.order_type.toUpperCase()} · ${res.order.time_in_force.toUpperCase()}${res.order.extended_hours ? " · 盘前盘后" : ""}），当前状态 ${res.order.status}`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmittingOrder(false);
    }
  };

  const handleCancelOrder = async (orderId: string) => {
    setCancellingId(orderId);
    setError(null);
    try {
      const data = await cancelAlpacaOrder(orderId);
      syncOverview(data);
      setNotice(`已发送撤单请求（订单 ${orderId.slice(0, 8)}...）`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCancellingId(null);
    }
  };

  const effectiveUnitPrice =
    orderType === "limit" || orderType === "stop_limit"
      ? Number(limitPrice) || refPrice
      : refPrice;
  const estOrderValue = effectiveUnitPrice ? effectiveUnitPrice * orderQty : null;

  return (
    <div className="space-y-6">
      {/* Safety Banner */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-xs text-emerald-200">
        <div className="flex items-center gap-2.5">
          <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-400" />
          <div>
            <span className="font-semibold">Alpaca Paper Trading（模拟盘专用接口）：</span>
            <span>
              后端强制锁定 <code className="rounded bg-slate-900/80 px-1.5 py-0.5 text-emerald-300">https://paper-api.alpaca.markets</code>，不会触及实盘资金；凭证仅暂存于本机后端内存，不会写入代码仓库。
            </span>
          </div>
        </div>
        {overview?.connected && (
          <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-400/40 bg-emerald-500/20 px-2.5 py-0.5 font-semibold text-emerald-200">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />
            已连接 ({overview.masked_api_key})
          </span>
        )}
      </div>

      {/* Feedback Alerts */}
      {error && (
        <div className="flex items-start gap-2.5 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs text-rose-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
          <div>{error}</div>
        </div>
      )}
      {notice && !error && (
        <div className="flex items-start gap-2.5 rounded-xl border border-sky-500/35 bg-sky-500/10 px-4 py-3 text-xs text-sky-200">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-sky-400" />
          <div>{notice}</div>
        </div>
      )}

      {/* Connection Form Card */}
      <section className="rounded-2xl border border-slate-800/80 bg-slate-900/70 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-3">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-sky-400" />
            <h2 className="text-sm font-semibold text-slate-100">
              1. 连接 Alpaca Paper API
            </h2>
          </div>
          {overview?.connected && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleRefresh}
                disabled={refreshing}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50 transition"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`}
                />
                刷新账户数据
              </button>
              <button
                type="button"
                onClick={handleDisconnect}
                className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-500/20 transition"
              >
                <Unplug className="h-3.5 w-3.5" />
                断开连接
              </button>
            </div>
          )}
        </div>

        <form onSubmit={handleConnect} className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-3">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              API Key ID（Paper）
            </label>
            <input
              type="text"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={overview?.masked_api_key || "例如 PKXXXXXXXXXXXXXXXXXX"}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none font-mono"
            />
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              API Secret Key
            </label>
            <div className="relative">
              <input
                type={showSecret ? "text" : "password"}
                value={apiSecret}
                onChange={(e) => setApiSecret(e.target.value)}
                placeholder="填写 Alpaca Paper Secret Key"
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 pr-9 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none font-mono"
              />
              <button
                type="button"
                onClick={() => setShowSecret((s) => !s)}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
                title={showSecret ? "隐藏 Secret" : "显示 Secret"}
              >
                {showSecret ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-slate-300">
              本地代理地址（可选）
            </label>
            <input
              type="text"
              value={proxyUrl}
              onChange={(e) => setProxyUrl(e.target.value)}
              placeholder="如 http://127.0.0.1:15236（直连不通时填）"
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none font-mono"
            />
          </div>

          <div className="md:col-span-3 flex flex-wrap items-center justify-between gap-3">
            <p className="text-[11px] text-slate-400">
              在 Alpaca 控制台切换到 <span className="text-slate-200">Paper Trading</span> → 点击 <span className="text-slate-200">API Keys</span> 生成 Key 与 Secret 后填入即可测试。
            </p>
            <button
              type="submit"
              disabled={connecting}
              className="inline-flex items-center gap-1.5 rounded-xl bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-50 transition"
            >
              <Plug className="h-3.5 w-3.5" />
              {connecting
                ? "正在连接验证..."
                : overview?.connected
                ? "重新连接并验证"
                : "连接并验证测试"}
            </button>
          </div>
        </form>
      </section>

      {/* Account Overview + Realistic Order Ticket + Positions + Orders */}
      {overview?.connected && overview.account && (
        <>
          {/* Account & Clock Cards */}
          <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-2xl border border-slate-800/80 bg-slate-900/70 p-4">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>模拟账户总权益 (Equity)</span>
                <Wallet className="h-4 w-4 text-sky-400" />
              </div>
              <div className="mt-2 text-2xl font-bold text-slate-50 tabular-nums">
                {fmtUsd(overview.account.equity)}
              </div>
              <div
                className={`mt-1 text-xs font-medium tabular-nums ${
                  overview.account.day_pl >= 0 ? "text-emerald-400" : "text-rose-400"
                }`}
              >
                当日盈亏：{fmtSignedUsd(overview.account.day_pl)} (
                {overview.account.day_pl_pct >= 0 ? "+" : ""}
                {overview.account.day_pl_pct.toFixed(2)}%)
              </div>
            </div>

            <div className="rounded-2xl border border-slate-800/80 bg-slate-900/70 p-4">
              <div className="text-xs text-slate-400">可用现金 (Cash)</div>
              <div className="mt-2 text-2xl font-bold text-slate-50 tabular-nums">
                {fmtUsd(overview.account.cash)}
              </div>
              <div className="mt-1 text-xs text-slate-400 tabular-nums">
                账号：{overview.account.account_number} · {overview.account.status}
              </div>
            </div>

            <div className="rounded-2xl border border-slate-800/80 bg-slate-900/70 p-4">
              <div className="text-xs text-slate-400">购买力 (Buying Power)</div>
              <div className="mt-2 text-2xl font-bold text-indigo-300 tabular-nums">
                {fmtUsd(overview.account.buying_power)}
              </div>
              <div className="mt-1 text-xs text-slate-400">
                交易权限：{overview.account.trading_blocked ? "受限" : "正常可下单"}
              </div>
            </div>

            <div className="rounded-2xl border border-slate-800/80 bg-slate-900/70 p-4">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span>Alpaca 官方美股时钟</span>
                <Clock className="h-4 w-4 text-amber-400" />
              </div>
              <div className="mt-2 flex items-center gap-2">
                <span
                  className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                    overview.clock?.is_open
                      ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/30"
                      : "bg-slate-800 text-slate-300 border border-slate-700"
                  }`}
                >
                  {overview.clock?.is_open ? "常规开盘中 (OPEN)" : "常规休市中 (CLOSED)"}
                </span>
              </div>
              <div className="mt-2 space-y-0.5 text-[11px] text-slate-400 tabular-nums">
                <div>下次开盘：{fmtIsoShort(overview.clock?.next_open)}</div>
                <div>下次收盘：{fmtIsoShort(overview.clock?.next_close)}</div>
              </div>
            </div>
          </section>

          {/* Realistic Order Entry Ticket */}
          <section className="rounded-2xl border border-slate-800/80 bg-slate-900/70 p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-3">
              <div className="flex items-center gap-2">
                <Send className="h-4 w-4 text-sky-400" />
                <h2 className="text-sm font-semibold text-slate-100">
                  2. Alpaca 模拟交易下单终端（Order Ticket）
                </h2>
              </div>
              <div className="text-[11px] text-slate-400">
                支持市价/限价/止损、自定义股数与仓位比例、有效期（DAY/GTC/OPG/CLS/IOC/FOK）及盘前盘后交易
              </div>
            </div>

            <form
              onSubmit={handleSubmitOrder}
              className="mt-4 grid grid-cols-1 gap-6 lg:grid-cols-12"
            >
              {/* Left: Order Controls */}
              <div className="space-y-4 lg:col-span-8">
                {/* Row 1: Buy/Sell + Symbol */}
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label className="mb-1.5 block text-xs font-medium text-slate-400">
                      交易方向
                    </label>
                    <div className="grid grid-cols-2 gap-1.5 rounded-xl border border-slate-700 bg-slate-950 p-1 text-xs">
                      <button
                        type="button"
                        onClick={() => setOrderSide("buy")}
                        className={`rounded-lg py-2 font-semibold transition ${
                          orderSide === "buy"
                            ? "bg-emerald-500 text-slate-950"
                            : "text-slate-400 hover:text-slate-200"
                        }`}
                      >
                        买入 BUY
                      </button>
                      <button
                        type="button"
                        onClick={() => setOrderSide("sell")}
                        className={`rounded-lg py-2 font-semibold transition ${
                          orderSide === "sell"
                            ? "bg-rose-500 text-slate-950"
                            : "text-slate-400 hover:text-slate-200"
                        }`}
                      >
                        卖出 SELL
                      </button>
                    </div>
                  </div>

                  <div>
                    <div className="mb-1.5 flex items-center justify-between text-xs">
                      <span className="font-medium text-slate-400">交易标的</span>
                      {refPrice !== null && (
                        <button
                          type="button"
                          onClick={() => setLimitPrice(refPrice.toFixed(2))}
                          className="text-[11px] text-sky-400 hover:underline tabular-nums"
                          title="点击将参考现价填入限价"
                        >
                          参考现价：{fmtUsd(refPrice)}
                        </button>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        value={orderSymbol}
                        onChange={(e) => {
                          setOrderSymbol(e.target.value.toUpperCase());
                          setLimitPrice("");
                          setStopPrice("");
                        }}
                        placeholder="如 QQQ / SPY / AAPL"
                        className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs font-bold uppercase text-slate-100 focus:border-sky-500 focus:outline-none font-mono"
                      />
                      {(["QQQ", "SPY"] as const).map((sym) => (
                        <button
                          key={sym}
                          type="button"
                          onClick={() => {
                            setOrderSymbol(sym);
                            setLimitPrice("");
                            setStopPrice("");
                          }}
                          className={`shrink-0 rounded-xl border px-3 py-2 text-xs font-semibold transition ${
                            cleanSymbol === sym
                              ? "border-sky-500 bg-sky-500/20 text-sky-300"
                              : "border-slate-700 bg-slate-950 text-slate-300 hover:bg-slate-800"
                          }`}
                        >
                          {sym}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Row 2: Order Type */}
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-slate-400">
                    订单类型（Order Type）
                  </label>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    {ORDER_TYPE_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => handleOrderTypeChange(opt.value)}
                        className={`rounded-xl border px-3 py-2 text-left transition ${
                          orderType === opt.value
                            ? "border-sky-500 bg-sky-500/15 text-sky-200"
                            : "border-slate-800 bg-slate-950 text-slate-400 hover:border-slate-700 hover:text-slate-200"
                        }`}
                      >
                        <div className="text-xs font-semibold">{opt.label}</div>
                        <div className="text-[10px] opacity-75">{opt.desc}</div>
                      </button>
                    ))}
                  </div>
                </div>

                {/* Row 3: Limit / Stop Prices (conditional) */}
                {(orderType === "limit" ||
                  orderType === "stop" ||
                  orderType === "stop_limit") && (
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    {(orderType === "limit" || orderType === "stop_limit") && (
                      <div>
                        <div className="mb-1.5 flex items-center justify-between text-xs">
                          <label className="font-medium text-slate-300">
                            限价价格 (Limit Price, USD)
                          </label>
                          {refPrice !== null && (
                            <div className="flex items-center gap-1">
                              {[
                                [-0.005, "-0.5%"],
                                [0, "现价"],
                                [0.005, "+0.5%"],
                              ].map(([pct, label]) => (
                                <button
                                  key={String(label)}
                                  type="button"
                                  onClick={() => applyPriceOffset(Number(pct))}
                                  className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300 hover:bg-slate-700"
                                >
                                  {label}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                        <input
                          type="number"
                          step="0.01"
                          min="0.01"
                          value={limitPrice}
                          onChange={(e) => setLimitPrice(e.target.value)}
                          placeholder="输入限价（美元）"
                          className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs font-semibold text-sky-300 tabular-nums focus:border-sky-500 focus:outline-none"
                        />
                      </div>
                    )}

                    {(orderType === "stop" || orderType === "stop_limit") && (
                      <div>
                        <label className="mb-1.5 block text-xs font-medium text-slate-300">
                          止损触发价 (Stop Price, USD)
                        </label>
                        <input
                          type="number"
                          step="0.01"
                          min="0.01"
                          value={stopPrice}
                          onChange={(e) => setStopPrice(e.target.value)}
                          placeholder="输入触发价（美元）"
                          className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs font-semibold text-amber-300 tabular-nums focus:border-sky-500 focus:outline-none"
                        />
                      </div>
                    )}
                  </div>
                )}

                {/* Row 4: Quantity & Allocation Shortcuts */}
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <div className="mb-1.5 flex items-center justify-between text-xs">
                      <label className="font-medium text-slate-400">
                        下单股数（整股）
                      </label>
                      {orderSide === "sell" && (
                        <span className="text-[11px] text-slate-400 tabular-nums">
                          可卖持仓：{currentPosition?.qty ?? 0} 股
                        </span>
                      )}
                    </div>
                    <input
                      type="number"
                      min={1}
                      max={100000}
                      value={orderQty}
                      onChange={(e) =>
                        setOrderQty(Math.max(1, Number(e.target.value) || 1))
                      }
                      className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs font-bold text-slate-100 tabular-nums focus:border-sky-500 focus:outline-none"
                    />
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      {[1, 5, 10].map((n) => (
                        <button
                          key={n}
                          type="button"
                          onClick={() => setOrderQty(n)}
                          className="rounded-lg border border-slate-800 bg-slate-950 px-2 py-1 text-[11px] text-slate-300 hover:border-slate-600 hover:bg-slate-800"
                        >
                          {n} 股
                        </button>
                      ))}
                      {orderSide === "buy" ? (
                        <>
                          <button
                            type="button"
                            onClick={() => applyBuyAllocation(0.25)}
                            className="rounded-lg border border-slate-800 bg-slate-950 px-2 py-1 text-[11px] text-sky-300 hover:bg-slate-800"
                          >
                            25% 仓位
                          </button>
                          <button
                            type="button"
                            onClick={() => applyBuyAllocation(0.5)}
                            className="rounded-lg border border-slate-800 bg-slate-950 px-2 py-1 text-[11px] text-sky-300 hover:bg-slate-800"
                          >
                            50% 仓位
                          </button>
                          <button
                            type="button"
                            onClick={() => applyBuyAllocation(0.99)}
                            className="rounded-lg border border-sky-500/40 bg-sky-500/10 px-2 py-1 text-[11px] font-medium text-sky-300 hover:bg-sky-500/20"
                            title="按策略规范使用 99% 可用现金计算整股数"
                          >
                            99% 策略满仓
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => applySellAllocation(0.5)}
                            disabled={!currentPosition}
                            className="rounded-lg border border-slate-800 bg-slate-950 px-2 py-1 text-[11px] text-rose-300 hover:bg-slate-800 disabled:opacity-40"
                          >
                            50% 减仓
                          </button>
                          <button
                            type="button"
                            onClick={() => applySellAllocation(1.0)}
                            disabled={!currentPosition}
                            className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-2 py-1 text-[11px] font-medium text-rose-300 hover:bg-rose-500/20 disabled:opacity-40"
                          >
                            全部平仓
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {/* Time in Force & Extended Hours */}
                  <div className="space-y-3">
                    <div>
                      <label className="mb-1.5 block text-xs font-medium text-slate-400">
                        订单有效期（Time in Force）
                      </label>
                      <select
                        value={timeInForce}
                        onChange={(e) =>
                          handleTifChange(e.target.value as AlpacaTimeInForce)
                        }
                        className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 focus:border-sky-500 focus:outline-none"
                      >
                        {TIF_OPTIONS.map((t) => (
                          <option key={t.value} value={t.value}>
                            {t.label}
                          </option>
                        ))}
                      </select>
                      <p className="mt-1 text-[10px] text-slate-500">
                        {TIF_OPTIONS.find((t) => t.value === timeInForce)?.hint}
                      </p>
                    </div>

                    <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-slate-800 bg-slate-950/80 p-2.5 hover:border-slate-700">
                      <input
                        type="checkbox"
                        checked={extendedHours}
                        onChange={(e) => handleToggleExtendedHours(e.target.checked)}
                        className="mt-0.5 h-4 w-4 rounded border-slate-600 bg-slate-900 text-sky-500 focus:ring-sky-500"
                      />
                      <div className="text-xs">
                        <div className="flex items-center gap-1.5 font-medium text-slate-200">
                          <MoonStar className="h-3.5 w-3.5 text-amber-400" />
                          启用盘前盘后交易（Extended Hours）
                        </div>
                        <p className="mt-0.5 text-[10px] text-slate-400">
                          覆盖美东 04:00–20:00（北京时间 17:00–次日 09:00）；勾选后自动切换为 Alpaca 要求的「限价单 + DAY」。
                        </p>
                      </div>
                    </label>
                  </div>
                </div>
              </div>

              {/* Right: Order Preview Summary & Submit */}
              <div className="flex flex-col justify-between rounded-2xl border border-slate-800 bg-slate-950/80 p-4 lg:col-span-4">
                <div>
                  <h3 className="border-b border-slate-800 pb-2 text-xs font-semibold text-slate-200">
                    委托预览确认（Order Summary）
                  </h3>
                  <dl className="mt-3 space-y-2 text-xs tabular-nums">
                    <div className="flex justify-between">
                      <dt className="text-slate-400">方向 / 标的</dt>
                      <dd className="font-semibold text-slate-100">
                        <span
                          className={
                            orderSide === "buy" ? "text-emerald-400" : "text-rose-400"
                          }
                        >
                          {orderSide === "buy" ? "买入 BUY" : "卖出 SELL"}
                        </span>{" "}
                        {cleanSymbol || "—"}
                      </dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-400">订单类型</dt>
                      <dd className="text-slate-200">
                        {ORDER_TYPE_OPTIONS.find((o) => o.value === orderType)?.label} (
                        {orderType.toUpperCase()})
                      </dd>
                    </div>
                    {(orderType === "limit" || orderType === "stop_limit") && (
                      <div className="flex justify-between">
                        <dt className="text-slate-400">限价价格</dt>
                        <dd className="font-semibold text-sky-300">
                          {limitPrice ? fmtUsd(Number(limitPrice)) : "未填写"}
                        </dd>
                      </div>
                    )}
                    {(orderType === "stop" || orderType === "stop_limit") && (
                      <div className="flex justify-between">
                        <dt className="text-slate-400">止损触发价</dt>
                        <dd className="font-semibold text-amber-300">
                          {stopPrice ? fmtUsd(Number(stopPrice)) : "未填写"}
                        </dd>
                      </div>
                    )}
                    <div className="flex justify-between">
                      <dt className="text-slate-400">委托数量</dt>
                      <dd className="font-semibold text-slate-100">{orderQty} 股</dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-slate-400">有效期 / 时段</dt>
                      <dd className="text-slate-200">
                        {timeInForce.toUpperCase()}
                        {extendedHours ? " · 盘前盘后" : " · 常规时段"}
                      </dd>
                    </div>
                    <div className="flex justify-between border-t border-slate-800 pt-2">
                      <dt className="text-slate-400">预估委托金额</dt>
                      <dd className="text-sm font-bold text-slate-50">
                        {estOrderValue !== null ? fmtUsd(estOrderValue) : "按成交价计"}
                      </dd>
                    </div>
                    <div className="flex justify-between text-[11px]">
                      <dt className="text-slate-500">当前可用现金</dt>
                      <dd className="text-slate-400">
                        {fmtUsd(overview.account.cash)}
                      </dd>
                    </div>
                  </dl>
                </div>

                <div className="mt-5 space-y-2">
                  <button
                    type="submit"
                    disabled={submittingOrder}
                    className={`flex w-full items-center justify-center gap-2 rounded-xl py-2.5 text-xs font-bold transition disabled:opacity-50 ${
                      orderSide === "buy"
                        ? "bg-emerald-500 text-slate-950 hover:bg-emerald-400"
                        : "bg-rose-500 text-slate-950 hover:bg-rose-400"
                    }`}
                  >
                    <Send className="h-3.5 w-3.5" />
                    {submittingOrder
                      ? "正在提交委托..."
                      : `确认提交模拟${orderSide === "buy" ? "买单" : "卖单"}`}
                  </button>
                  <p className="text-center text-[10px] text-slate-500">
                    模拟盘零资金风险 · 休市排队单可在下方随时撤单
                  </p>
                </div>
              </div>
            </form>

            {lastOrder && (
              <div className="mt-4 rounded-xl border border-slate-800 bg-slate-950/70 px-4 py-3 text-xs text-slate-300 font-mono">
                最新回执：id={lastOrder.id} | {lastOrder.side.toUpperCase()} {lastOrder.qty}{" "}
                {lastOrder.symbol} | {lastOrder.order_type.toUpperCase()} /{" "}
                {lastOrder.time_in_force.toUpperCase()}
                {lastOrder.limit_price ? ` @ $${lastOrder.limit_price}` : ""}
                {lastOrder.extended_hours ? " [盘前盘后]" : ""} | status=
                <span className="font-semibold text-sky-300">{lastOrder.status}</span>
              </div>
            )}
          </section>

          {/* Positions & Orders Tables */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            {/* Positions */}
            <section className="rounded-2xl border border-slate-800/80 bg-slate-900/70 p-4">
              <h3 className="mb-3 text-sm font-semibold text-slate-200">
                当前模拟持仓（{overview.positions.length}）
              </h3>
              {overview.positions.length === 0 ? (
                <p className="py-8 text-center text-xs text-slate-500">
                  当前空仓（CASH），暂无持仓
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs tabular-nums">
                    <thead className="border-b border-slate-800 text-slate-400">
                      <tr>
                        <th className="py-2 pr-3">标的</th>
                        <th className="py-2 pr-3 text-right">股数</th>
                        <th className="py-2 pr-3 text-right">均价</th>
                        <th className="py-2 pr-3 text-right">现价</th>
                        <th className="py-2 pr-3 text-right">市值</th>
                        <th className="py-2 text-right">浮盈</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60">
                      {overview.positions.map((pos) => (
                        <tr key={pos.symbol} className="text-slate-200">
                          <td className="py-2.5 pr-3 font-semibold">{pos.symbol}</td>
                          <td className="py-2.5 pr-3 text-right">{pos.qty}</td>
                          <td className="py-2.5 pr-3 text-right">
                            {fmtUsd(pos.avg_entry_price)}
                          </td>
                          <td className="py-2.5 pr-3 text-right">
                            {fmtUsd(pos.current_price)}
                          </td>
                          <td className="py-2.5 pr-3 text-right">
                            {fmtUsd(pos.market_value)}
                          </td>
                          <td
                            className={`py-2.5 text-right font-medium ${
                              pos.unrealized_pl >= 0
                                ? "text-emerald-400"
                                : "text-rose-400"
                            }`}
                          >
                            {fmtSignedUsd(pos.unrealized_pl)} (
                            {pos.unrealized_plpc >= 0 ? "+" : ""}
                            {pos.unrealized_plpc.toFixed(2)}%)
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* Recent Orders */}
            <section className="rounded-2xl border border-slate-800/80 bg-slate-900/70 p-4">
              <h3 className="mb-3 text-sm font-semibold text-slate-200">
                最近模拟盘订单（最多 20 条）
              </h3>
              {overview.orders.length === 0 ? (
                <p className="py-8 text-center text-xs text-slate-500">
                  暂无订单记录，可在上方下单终端提交测试单
                </p>
              ) : (
                <div className="max-h-80 overflow-y-auto overflow-x-auto">
                  <table className="w-full text-left text-xs tabular-nums">
                    <thead className="border-b border-slate-800 text-slate-400">
                      <tr>
                        <th className="py-2 pr-2">标的 / 类型</th>
                        <th className="py-2 pr-2 text-right">股数</th>
                        <th className="py-2 pr-2 text-right">委托/成交价</th>
                        <th className="py-2 pr-2">状态</th>
                        <th className="py-2 text-right">操作</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60">
                      {overview.orders.map((ord) => {
                        const canCancel = CANCELLABLE_STATUSES.has(ord.status);
                        return (
                          <tr key={ord.id} className="text-slate-200">
                            <td className="py-2 pr-2">
                              <div className="flex flex-wrap items-center gap-1">
                                <span className="font-semibold">{ord.symbol}</span>
                                <span
                                  className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                                    ord.side === "buy"
                                      ? "bg-emerald-500/15 text-emerald-300"
                                      : "bg-rose-500/15 text-rose-300"
                                  }`}
                                >
                                  {ord.side.toUpperCase()}
                                </span>
                                <span className="rounded bg-slate-800 px-1 py-0.5 text-[10px] text-slate-300">
                                  {ord.order_type.toUpperCase()} · {ord.time_in_force.toUpperCase()}
                                </span>
                                {ord.extended_hours && (
                                  <span className="rounded bg-amber-500/15 px-1 py-0.5 text-[10px] text-amber-300">
                                    盘前盘后
                                  </span>
                                )}
                              </div>
                              <div className="mt-0.5 text-[10px] text-slate-500">
                                {fmtIsoShort(ord.created_at)}
                              </div>
                            </td>
                            <td className="py-2 pr-2 text-right">
                              {ord.filled_qty}/{ord.qty}
                            </td>
                            <td className="py-2 pr-2 text-right">
                              <div>
                                {ord.filled_avg_price
                                  ? fmtUsd(ord.filled_avg_price)
                                  : ord.limit_price
                                  ? `限 ${fmtUsd(ord.limit_price)}`
                                  : ord.stop_price
                                  ? `止 ${fmtUsd(ord.stop_price)}`
                                  : "市价"}
                              </div>
                            </td>
                            <td className="py-2 pr-2">
                              <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-medium text-sky-300">
                                {ord.status}
                              </span>
                            </td>
                            <td className="py-2 text-right">
                              {canCancel ? (
                                <button
                                  type="button"
                                  onClick={() => handleCancelOrder(ord.id)}
                                  disabled={cancellingId === ord.id}
                                  className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/10 px-2 py-1 text-[10px] font-medium text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
                                >
                                  <Trash2 className="h-3 w-3" />
                                  撤单
                                </button>
                              ) : (
                                <span className="text-[10px] text-slate-600">—</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  );
}
