import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  Clock,
  Pause,
  Play,
  Radio,
  RefreshCw,
  ShieldAlert,
  SlidersHorizontal,
  TrendingDown,
  TrendingUp,
  Wifi,
  WifiOff,
} from "lucide-react";
import {
  fetchMarketSeries,
  fetchMarketSnapshot,
  getMarketWebSocketUrl,
} from "./api/marketApi";
import { AlpacaPaperPanel } from "./components/AlpacaPaperPanel";
import { PriceMaChart } from "./components/PriceMaChart";
import type {
  ChartRange,
  FeedEvent,
  MarketSeriesOut,
  MarketSnapshotOut,
  MAType,
  QuoteOut,
} from "./types/market";

const QUOTE_ORDER = ["^IXIC", "^GSPC", "QQQ", "SPY"] as const;

function formatNum(val: number | null | undefined, digits = 2): string {
  if (val === null || val === undefined || Number.isNaN(val)) return "—";
  return val.toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function formatSigned(val: number | null | undefined, digits = 2, suffix = ""): string {
  if (val === null || val === undefined || Number.isNaN(val)) return "—";
  const sign = val > 0 ? "+" : "";
  return `${sign}${formatNum(val, digits)}${suffix}`;
}

function formatVolume(vol: number | null | undefined): string {
  if (vol === null || vol === undefined || vol === 0) return "—";
  if (vol >= 1e9) return `${(vol / 1e9).toFixed(2)}B`;
  if (vol >= 1e6) return `${(vol / 1e6).toFixed(2)}M`;
  if (vol >= 1e3) return `${(vol / 1e3).toFixed(1)}K`;
  return String(vol);
}

function nowTimeStr(): string {
  return new Date().toLocaleTimeString("zh-CN", { hour12: false });
}

export default function App() {
  // Active tab
  const [activeTab, setActiveTab] = useState<"market" | "alpaca">("market");
  const [alpacaConnected, setAlpacaConnected] = useState<boolean>(false);

  // Strategy indicator parameters
  const [maType, setMaType] = useState<MAType>("SMA");
  const [ixicMaPeriod, setIxicMaPeriod] = useState<number>(30);
  const [spxFastPeriod, setSpxFastPeriod] = useState<number>(50);
  const [spxSlowPeriod, setSpxSlowPeriod] = useState<number>(200);
  const [forceFallback, setForceFallback] = useState<boolean>(false);

  // Live polling & WebSocket state
  const [intervalSec, setIntervalSec] = useState<number>(15);
  const [paused, setPaused] = useState<boolean>(false);
  const [wsStatus, setWsStatus] = useState<"connecting" | "connected" | "disconnected">(
    "connecting"
  );
  const [tickPulse, setTickPulse] = useState<number>(0);

  // Snapshot data
  const [snapshot, setSnapshot] = useState<MarketSnapshotOut | null>(null);
  const [loadingSnapshot, setLoadingSnapshot] = useState<boolean>(true);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);

  // Chart data
  const [chartRange, setChartRange] = useState<ChartRange>("1y");
  const [ixicSeries, setIxicSeries] = useState<MarketSeriesOut | null>(null);
  const [spxSeries, setSpxSeries] = useState<MarketSeriesOut | null>(null);
  const [loadingCharts, setLoadingCharts] = useState<boolean>(false);
  const [chartError, setChartError] = useState<string | null>(null);

  // Live feed log
  const [events, setEvents] = useState<FeedEvent[]>([]);
  const lastSourceModeRef = useRef<string | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  const pushEvent = useCallback(
    (level: FeedEvent["level"], title: string, detail: string) => {
      setEvents((prev) => [
        {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          time: nowTimeStr(),
          level,
          title,
          detail,
        },
        ...prev.slice(0, 29),
      ]);
    },
    []
  );

  const applySnapshot = useCallback(
    (data: MarketSnapshotOut, origin: "WS" | "REST") => {
      setSnapshot(data);
      setSnapshotError(null);
      setLoadingSnapshot(false);
      setTickPulse((n) => n + 1);

      if (
        lastSourceModeRef.current !== null &&
        lastSourceModeRef.current !== data.data_source_mode
      ) {
        pushEvent(
          data.data_source_mode === "ETF_FALLBACK" ? "WARNING" : "INFO",
          data.data_source_mode === "ETF_FALLBACK"
            ? "行情已切换至 ETF 降级源"
            : "行情已恢复至指数主源",
          data.fallback_reason || "已切换回 ^IXIC / ^GSPC 指数实时行情"
        );
      } else if (
        lastSourceModeRef.current === null &&
        data.data_source_mode === "ETF_FALLBACK"
      ) {
        pushEvent(
          "WARNING",
          "当前处于 ETF 降级模式",
          data.fallback_reason || "使用 QQQ / SPY 计算均线指标"
        );
      }
      lastSourceModeRef.current = data.data_source_mode;

      const ind = data.indicators;
      pushEvent(
        "INFO",
        `[${origin}] 实时行情刷新 (${data.data_source_mode === "INDEX_PRIMARY" ? "指数主源" : "ETF降级"})`,
        `${ind.ixic_symbol}=${formatNum(ind.ixic_price)} (${ind.ma_type}${ind.ixic_ma_period}=${formatNum(ind.ixic_ma)}) | ${ind.spx_symbol}=${formatNum(ind.spx_price)} (${ind.ma_type}${ind.spx_fast_period}=${formatNum(ind.spx_fast_ma)}, ${ind.ma_type}${ind.spx_slow_period}=${formatNum(ind.spx_slow_ma)})`
      );
    },
    [pushEvent]
  );

  // Manual REST refresh
  const handleManualRefresh = useCallback(async () => {
    setLoadingSnapshot(true);
    try {
      const data = await fetchMarketSnapshot({
        force_fallback: forceFallback,
        ma_type: maType,
        ixic_ma: ixicMaPeriod,
        spx_fast: spxFastPeriod,
        spx_slow: spxSlowPeriod,
        refresh_history: true,
      });
      applySnapshot(data, "REST");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setSnapshotError(msg);
      setLoadingSnapshot(false);
      pushEvent("ERROR", "行情拉取失败", msg);
    }
  }, [
    forceFallback,
    maType,
    ixicMaPeriod,
    spxFastPeriod,
    spxSlowPeriod,
    applySnapshot,
    pushEvent,
  ]);

  // WebSocket live streaming lifecycle
  useEffect(() => {
    let closed = false;
    let reconnectTimer: number | undefined;

    const connect = () => {
      if (closed) return;
      setWsStatus("connecting");
      const ws = new WebSocket(getMarketWebSocketUrl());
      wsRef.current = ws;

      ws.onopen = () => {
        if (closed) return;
        setWsStatus("connected");
        ws.send(
          JSON.stringify({
            action: "configure",
            interval_sec: intervalSec,
            force_fallback: forceFallback,
            ma_type: maType,
            ixic_ma: ixicMaPeriod,
            spx_fast: spxFastPeriod,
            spx_slow: spxSlowPeriod,
            paused,
          })
        );
      };

      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === "snapshot" && msg.data) {
            applySnapshot(msg.data as MarketSnapshotOut, "WS");
          } else if (msg.type === "error") {
            setSnapshotError(msg.message || "实时行情推送异常");
            setLoadingSnapshot(false);
            pushEvent("ERROR", "WebSocket 推送异常", msg.message || "未知错误");
          }
        } catch {
          // ignore malformed payload
        }
      };

      ws.onclose = () => {
        if (closed) return;
        setWsStatus("disconnected");
        reconnectTimer = window.setTimeout(connect, 3000);
      };

      ws.onerror = () => {
        ws.close();
      };
    };

    connect();
    return () => {
      closed = true;
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      wsRef.current?.close();
      wsRef.current = null;
    };
    // Keep persistent socket; config updates are pushed via effect below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Push updated live parameters to active WebSocket
  useEffect(() => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          action: "configure",
          interval_sec: intervalSec,
          force_fallback: forceFallback,
          ma_type: maType,
          ixic_ma: ixicMaPeriod,
          spx_fast: spxFastPeriod,
          spx_slow: spxSlowPeriod,
          paused,
        })
      );
    }
  }, [
    intervalSec,
    forceFallback,
    maType,
    ixicMaPeriod,
    spxFastPeriod,
    spxSlowPeriod,
    paused,
  ]);

  // Fetch historical series for charts
  const activeIxicSym = useMemo<"^IXIC" | "QQQ">(() => {
    if (forceFallback || snapshot?.data_source_mode === "ETF_FALLBACK") {
      return "QQQ";
    }
    return "^IXIC";
  }, [forceFallback, snapshot?.data_source_mode]);

  const activeSpxSym = useMemo<"^GSPC" | "SPY">(() => {
    if (forceFallback || snapshot?.data_source_mode === "ETF_FALLBACK") {
      return "SPY";
    }
    return "^GSPC";
  }, [forceFallback, snapshot?.data_source_mode]);

  const loadCharts = useCallback(async () => {
    setLoadingCharts(true);
    setChartError(null);
    try {
      const [ix, sp] = await Promise.all([
        fetchMarketSeries({
          symbol: activeIxicSym,
          range: chartRange,
          ma_type: maType,
          ma_short: ixicMaPeriod,
        }),
        fetchMarketSeries({
          symbol: activeSpxSym,
          range: chartRange,
          ma_type: maType,
          ma_short: spxFastPeriod,
          ma_long: spxSlowPeriod,
        }),
      ]);
      setIxicSeries(ix);
      setSpxSeries(sp);
    } catch (err) {
      setChartError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingCharts(false);
    }
  }, [
    activeIxicSym,
    activeSpxSym,
    chartRange,
    maType,
    ixicMaPeriod,
    spxFastPeriod,
    spxSlowPeriod,
  ]);

  useEffect(() => {
    loadCharts();
  }, [loadCharts]);

  const indicators = snapshot?.indicators;

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      {/* Top Navigation & Status Bar */}
      <header className="sticky top-0 z-30 border-b border-slate-800/80 bg-slate-950/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-sky-500/15 text-sky-400 border border-sky-500/30">
              <Activity className="h-5 w-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-base font-semibold tracking-tight text-slate-50">
                  SPY / QQQ 量化交易策略 · 监控与模拟盘
                </h1>
                <div className="inline-flex rounded-lg border border-slate-800 bg-slate-900 p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setActiveTab("market")}
                    className={`rounded-md px-2.5 py-1 font-medium transition ${
                      activeTab === "market"
                        ? "bg-sky-500 text-slate-950"
                        : "text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    实时行情监控
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab("alpaca")}
                    className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition ${
                      activeTab === "alpaca"
                        ? "bg-sky-500 text-slate-950"
                        : "text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        alpacaConnected ? "bg-emerald-400" : "bg-slate-500"
                      }`}
                    />
                    Alpaca 模拟盘测试
                  </button>
                </div>
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-slate-400">
                {snapshot ? (
                  <>
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 font-medium ${
                        snapshot.market_session.is_open
                          ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                          : "bg-slate-800 text-slate-300 border border-slate-700"
                      }`}
                    >
                      <span
                        className={`h-1.5 w-1.5 rounded-full ${
                          snapshot.market_session.is_open
                            ? "bg-emerald-400 animate-pulse"
                            : "bg-slate-400"
                        }`}
                      />
                      {snapshot.market_session.label}
                    </span>
                    <span className="inline-flex items-center gap-1 tabular-nums">
                      <Clock className="h-3.5 w-3.5 text-slate-500" />
                      {snapshot.market_session.eastern_time}
                    </span>
                    <span className="text-slate-600">|</span>
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium ${
                        snapshot.data_source_mode === "INDEX_PRIMARY"
                          ? "bg-indigo-500/15 text-indigo-300 border border-indigo-500/30"
                          : "bg-amber-500/15 text-amber-300 border border-amber-500/30"
                      }`}
                    >
                      <Radio className="h-3 w-3" />
                      {snapshot.data_source_mode === "INDEX_PRIMARY"
                        ? "指数主源 (^IXIC / ^GSPC)"
                        : "ETF 降级源 (QQQ / SPY)"}
                    </span>
                    <span className="text-slate-600">|</span>
                    <span className="text-slate-400">
                      源: {snapshot.upstream_provider}
                    </span>
                  </>
                ) : (
                  <span>正在连接免费实时行情接口...</span>
                )}
              </div>
            </div>
          </div>

          {/* Right Controls */}
          <div className="flex flex-wrap items-center gap-2">
            {/* WS Connection Status */}
            <div
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium ${
                wsStatus === "connected"
                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                  : wsStatus === "connecting"
                  ? "border-sky-500/30 bg-sky-500/10 text-sky-300"
                  : "border-rose-500/30 bg-rose-500/10 text-rose-300"
              }`}
            >
              {wsStatus === "connected" ? (
                <Wifi className="h-3.5 w-3.5" />
              ) : (
                <WifiOff className="h-3.5 w-3.5" />
              )}
              {wsStatus === "connected"
                ? paused
                  ? "已暂停轮询"
                  : `WS 每 ${intervalSec}s`
                : wsStatus === "connecting"
                ? "连接中..."
                : "重连中..."}
            </div>

            {/* Interval Selector */}
            <select
              value={intervalSec}
              onChange={(e) => setIntervalSec(Number(e.target.value))}
              className="rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-200 focus:border-sky-500 focus:outline-none"
              title="自动轮询刷新周期"
            >
              <option value={10}>每 10 秒</option>
              <option value={15}>每 15 秒</option>
              <option value={30}>每 30 秒</option>
              <option value={60}>每 60 秒</option>
            </select>

            {/* Pause / Resume */}
            <button
              onClick={() => setPaused((p) => !p)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:border-slate-600 hover:bg-slate-800 transition"
            >
              {paused ? <Play className="h-3.5 w-3.5 text-emerald-400" /> : <Pause className="h-3.5 w-3.5 text-amber-400" />}
              {paused ? "恢复推送" : "暂停"}
            </button>

            {/* Fallback Test Switch */}
            <button
              onClick={() => setForceFallback((v) => !v)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                forceFallback
                  ? "border-amber-500/50 bg-amber-500/15 text-amber-300"
                  : "border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-600 hover:bg-slate-800"
              }`}
              title="模拟指数接口不可用时自动降级为 QQQ / SPY"
            >
              <ShieldAlert className="h-3.5 w-3.5" />
              {forceFallback ? "退出 ETF 降级" : "ETF 降级切换"}
            </button>

            {/* Manual Refresh */}
            <button
              onClick={() => {
                handleManualRefresh();
                loadCharts();
              }}
              disabled={loadingSnapshot}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-500 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-50 transition"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loadingSnapshot ? "animate-spin" : ""}`}
              />
              立即刷新
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl space-y-6 px-4 py-6 sm:px-6">
        {activeTab === "alpaca" ? (
          <AlpacaPaperPanel
            liveQuotes={snapshot?.quotes}
            onConnectionChange={setAlpacaConnected}
          />
        ) : (
        <>
        {/* Error / Fallback Banners */}
        {snapshotError && (
          <div className="flex items-start gap-3 rounded-xl border border-rose-500/40 bg-rose-500/10 p-4 text-sm text-rose-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <div>
              <p className="font-medium">实时行情拉取异常</p>
              <p className="mt-0.5 text-xs text-rose-300/90">{snapshotError}</p>
            </div>
          </div>
        )}

        {snapshot?.fallback_reason && (
          <div className="flex items-start gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <div>
              <span className="font-semibold">ETF 降级模式生效中：</span>
              <span>{snapshot.fallback_reason}</span>
            </div>
          </div>
        )}

        {/* 4 Live Quote Cards */}
        <section>
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-200">
              实时行情报价（指数主源 + 交易标的 ETF）
            </h2>
            {snapshot && (
              <span className="text-xs text-slate-400 tabular-nums">
                最近更新：{new Date(snapshot.fetched_at_utc).toLocaleTimeString("zh-CN", { hour12: false })}
              </span>
            )}
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {QUOTE_ORDER.map((sym) => {
              const q: QuoteOut | undefined = snapshot?.quotes[sym];
              const isActiveSignal =
                indicators?.ixic_symbol === sym || indicators?.spx_symbol === sym;
              const isPositive = (q?.change ?? 0) >= 0;

              return (
                <div
                  key={`${sym}-${tickPulse > 0 ? tickPulse % 2 : 0}`}
                  className={`rounded-2xl border p-4 transition ${
                    isActiveSignal
                      ? "border-sky-500/40 bg-slate-900/90"
                      : "border-slate-800/80 bg-slate-900/50"
                  } ${tickPulse > 0 ? "tick-flash" : ""}`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-base font-bold text-slate-50">
                          {sym}
                        </span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                            sym.startsWith("^")
                              ? "bg-indigo-500/15 text-indigo-300"
                              : "bg-emerald-500/15 text-emerald-300"
                          }`}
                        >
                          {sym.startsWith("^") ? "指数" : "ETF"}
                        </span>
                      </div>
                      <p className="mt-0.5 text-xs text-slate-400">
                        {q?.name ||
                          (sym === "^IXIC"
                            ? "纳斯达克综合指数"
                            : sym === "^GSPC"
                            ? "标普 500 指数"
                            : sym === "QQQ"
                            ? "纳指 100 ETF"
                            : "标普 500 ETF")}
                      </p>
                    </div>
                    {isActiveSignal && (
                      <span className="rounded-full bg-sky-500/15 px-2 py-0.5 text-[10px] font-medium text-sky-300 border border-sky-500/30">
                        当前信号源
                      </span>
                    )}
                  </div>

                  {q ? (
                    <>
                      <div className="mt-4 flex items-baseline justify-between gap-2">
                        <span className="text-2xl font-bold tracking-tight text-slate-50 tabular-nums">
                          {formatNum(q.price)}
                        </span>
                        <span
                          className={`inline-flex items-center gap-0.5 rounded-md px-2 py-0.5 text-xs font-semibold tabular-nums ${
                            isPositive
                              ? "bg-emerald-500/15 text-emerald-400"
                              : "bg-rose-500/15 text-rose-400"
                          }`}
                        >
                          {isPositive ? (
                            <ArrowUpRight className="h-3.5 w-3.5" />
                          ) : (
                            <ArrowDownRight className="h-3.5 w-3.5" />
                          )}
                          {formatSigned(q.change_pct, 2, "%")}
                        </span>
                      </div>

                      <div className="mt-2 flex items-center justify-between text-xs text-slate-400 tabular-nums">
                        <span className={isPositive ? "text-emerald-400/90" : "text-rose-400/90"}>
                          {formatSigned(q.change, 2)}
                        </span>
                        <span>昨收 {formatNum(q.prev_close)}</span>
                      </div>

                      <div className="mt-3 grid grid-cols-2 gap-2 border-t border-slate-800/80 pt-2.5 text-[11px] text-slate-400 tabular-nums">
                        <div>
                          日高/低：{formatNum(q.day_high, 1)} / {formatNum(q.day_low, 1)}
                        </div>
                        <div className="text-right">成交量：{formatVolume(q.volume)}</div>
                      </div>
                      <div className="mt-1.5 text-[10px] text-slate-500 tabular-nums">
                        报价时间：{q.quote_time_et}
                      </div>
                    </>
                  ) : (
                    <div className="mt-6 flex h-20 items-center justify-center text-xs text-slate-500">
                      {forceFallback && sym.startsWith("^")
                        ? "降级模式已跳过指数源"
                        : loadingSnapshot
                        ? "加载实时报价..."
                        : "暂无报价"}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>

        {/* Core Strategy Indicator Monitor */}
        <section className="rounded-2xl border border-slate-800/80 bg-slate-900/70 p-5">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 pb-4">
            <div className="flex items-center gap-2">
              <SlidersHorizontal className="h-4 w-4 text-sky-400" />
              <h2 className="text-sm font-semibold text-slate-100">
                策略核心实时指标（动态日均线：前 N-1 日收盘 + 当前实时价）
              </h2>
            </div>

            {/* Inline Parameter Controls */}
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <div className="inline-flex rounded-lg border border-slate-700 bg-slate-950 p-0.5">
                {(["SMA", "EMA"] as const).map((t) => (
                  <button
                    key={t}
                    onClick={() => setMaType(t)}
                    className={`rounded-md px-2.5 py-1 font-medium transition ${
                      maType === t
                        ? "bg-sky-500 text-slate-950"
                        : "text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    {t}
                  </button>
                ))}
              </div>

              <label className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1 text-slate-300">
                <span>IXIC MA</span>
                <input
                  type="number"
                  min={2}
                  max={300}
                  value={ixicMaPeriod}
                  onChange={(e) =>
                    setIxicMaPeriod(Math.max(2, Math.min(300, Number(e.target.value) || 30)))
                  }
                  className="w-12 bg-transparent text-right font-semibold text-sky-300 focus:outline-none tabular-nums"
                />
              </label>

              <label className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1 text-slate-300">
                <span>SPX 快线</span>
                <input
                  type="number"
                  min={2}
                  max={299}
                  value={spxFastPeriod}
                  onChange={(e) =>
                    setSpxFastPeriod(Math.max(2, Math.min(299, Number(e.target.value) || 50)))
                  }
                  className="w-12 bg-transparent text-right font-semibold text-indigo-300 focus:outline-none tabular-nums"
                />
              </label>

              <label className="inline-flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1 text-slate-300">
                <span>SPX 慢线</span>
                <input
                  type="number"
                  min={5}
                  max={500}
                  value={spxSlowPeriod}
                  onChange={(e) =>
                    setSpxSlowPeriod(
                      Math.max(spxFastPeriod + 1, Math.min(500, Number(e.target.value) || 200))
                    )
                  }
                  className="w-14 bg-transparent text-right font-semibold text-amber-300 focus:outline-none tabular-nums"
                />
              </label>
            </div>
          </div>

          {/* Two Indicator Cards */}
          <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
            {/* IXIC vs MA30 */}
            <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-slate-400">
                  纳指趋势条件 · {indicators?.ixic_symbol ?? "^IXIC"} 价格 vs {maType}
                  {ixicMaPeriod}
                </span>
                {indicators?.ixic_above_ma !== null && indicators?.ixic_above_ma !== undefined && (
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                      indicators.ixic_above_ma
                        ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                        : "bg-rose-500/15 text-rose-300 border border-rose-500/30"
                    }`}
                  >
                    {indicators.ixic_above_ma ? (
                      <TrendingUp className="h-3.5 w-3.5" />
                    ) : (
                      <TrendingDown className="h-3.5 w-3.5" />
                    )}
                    {indicators.ixic_above_ma ? "价格 > 均线（多头）" : "价格 ≤ 均线（空头）"}
                  </span>
                )}
              </div>

              <div className="mt-4 grid grid-cols-3 gap-3 tabular-nums">
                <div>
                  <div className="text-[11px] text-slate-500">当前最新价</div>
                  <div className="mt-1 text-lg font-bold text-slate-100">
                    {formatNum(indicators?.ixic_price)}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500">
                    动态 {maType}
                    {ixicMaPeriod}
                  </div>
                  <div className="mt-1 text-lg font-bold text-sky-300">
                    {formatNum(indicators?.ixic_ma)}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500">偏离均线</div>
                  <div
                    className={`mt-1 text-lg font-bold ${
                      (indicators?.ixic_diff ?? 0) > 0
                        ? "text-emerald-400"
                        : "text-rose-400"
                    }`}
                  >
                    {formatSigned(indicators?.ixic_diff_pct, 2, "%")}
                  </div>
                  <div className="text-[11px] text-slate-500">
                    {formatSigned(indicators?.ixic_diff, 2)} 点
                  </div>
                </div>
              </div>
            </div>

            {/* SPX MA50 vs MA200 */}
            <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-slate-400">
                  标普均线结构 · {indicators?.spx_symbol ?? "^GSPC"} {maType}
                  {spxFastPeriod} vs {maType}
                  {spxSlowPeriod}
                </span>
                {indicators?.spx_fast_above_slow !== null &&
                  indicators?.spx_fast_above_slow !== undefined && (
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                        indicators.spx_fast_above_slow
                          ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                          : "bg-rose-500/15 text-rose-300 border border-rose-500/30"
                      }`}
                    >
                      {indicators.spx_fast_above_slow ? (
                        <TrendingUp className="h-3.5 w-3.5" />
                      ) : (
                        <TrendingDown className="h-3.5 w-3.5" />
                      )}
                      {indicators.spx_fast_above_slow
                        ? `多头排列 (MA${spxFastPeriod} > MA${spxSlowPeriod})`
                        : `空头排列 (MA${spxFastPeriod} ≤ MA${spxSlowPeriod})`}
                    </span>
                  )}
              </div>

              <div className="mt-4 grid grid-cols-3 gap-3 tabular-nums">
                <div>
                  <div className="text-[11px] text-slate-500">
                    动态 {maType}
                    {spxFastPeriod}
                  </div>
                  <div className="mt-1 text-lg font-bold text-indigo-300">
                    {formatNum(indicators?.spx_fast_ma)}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500">
                    动态 {maType}
                    {spxSlowPeriod}
                  </div>
                  <div className="mt-1 text-lg font-bold text-amber-300">
                    {formatNum(indicators?.spx_slow_ma)}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500">快慢线差值</div>
                  <div
                    className={`mt-1 text-lg font-bold ${
                      (indicators?.spx_ma_diff ?? 0) > 0
                        ? "text-emerald-400"
                        : "text-rose-400"
                    }`}
                  >
                    {formatSigned(indicators?.spx_ma_diff_pct, 2, "%")}
                  </div>
                  <div className="text-[11px] text-slate-500">
                    {formatSigned(indicators?.spx_ma_diff, 2)} 点
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Condition Summary Banner */}
          {indicators && (
            <div className="mt-4 rounded-xl border border-slate-800/90 bg-slate-950/60 px-4 py-3 text-xs text-slate-300">
              <span className="font-semibold text-sky-300">当前策略区间研判：</span>
              <span>{indicators.condition_summary}</span>
            </div>
          )}
        </section>

        {/* Dual Interactive Charts */}
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-200">
              实时趋势与均线走势图
            </h2>
            <div className="inline-flex rounded-lg border border-slate-800 bg-slate-900 p-0.5 text-xs">
              {(
                [
                  ["1d", "1D 盘中分时 (1m)"],
                  ["6mo", "6M 日线"],
                  ["1y", "1Y 日线"],
                  ["2y", "2Y 日线"],
                ] as const
              ).map(([r, label]) => (
                <button
                  key={r}
                  onClick={() => setChartRange(r)}
                  className={`rounded-md px-3 py-1 font-medium transition ${
                    chartRange === r
                      ? "bg-sky-500 text-slate-950"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <PriceMaChart
              title={`${activeIxicSym} 价格与 ${maType}${ixicMaPeriod}`}
              subtitle="用于检测 QQQ 的上穿买入与下穿卖出信号"
              series={ixicSeries}
              loading={loadingCharts}
              error={chartError}
              accentColor="#38bdf8"
              maShortColor="#f472b6"
            />
            <PriceMaChart
              title={`${activeSpxSym} ${maType}${spxFastPeriod} 与 ${maType}${spxSlowPeriod}`}
              subtitle="用于检测 SPY 的金叉买入与死叉卖出信号"
              series={spxSeries}
              loading={loadingCharts}
              error={chartError}
              accentColor="#818cf8"
              maShortColor="#34d399"
              maLongColor="#f59e0b"
            />
          </div>
        </section>

        {/* Live Feed Event Log */}
        <section className="rounded-2xl border border-slate-800/80 bg-slate-900/60 p-4">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-200">
              实时行情推送日志（WebSocket / 降级监控）
            </h2>
            <span className="text-xs text-slate-500">
              最近 {events.length} 条记录
            </span>
          </div>
          {events.length === 0 ? (
            <p className="py-6 text-center text-xs text-slate-500">
              等待首次实时行情推送...
            </p>
          ) : (
            <div className="max-h-56 space-y-1.5 overflow-y-auto pr-1 font-mono text-xs">
              {events.map((ev) => (
                <div
                  key={ev.id}
                  className="flex items-start gap-2.5 rounded-lg bg-slate-950/70 px-3 py-2 border border-slate-800/60"
                >
                  <span className="shrink-0 text-slate-500 tabular-nums">
                    {ev.time}
                  </span>
                  <span
                    className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                      ev.level === "ERROR"
                        ? "bg-rose-500/20 text-rose-300"
                        : ev.level === "WARNING"
                        ? "bg-amber-500/20 text-amber-300"
                        : "bg-sky-500/15 text-sky-300"
                    }`}
                  >
                    {ev.level}
                  </span>
                  <span className="shrink-0 font-medium text-slate-200">
                    {ev.title}
                  </span>
                  <span className="truncate text-slate-400" title={ev.detail}>
                    {ev.detail}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
        </>
        )}
      </main>
    </div>
  );
}
