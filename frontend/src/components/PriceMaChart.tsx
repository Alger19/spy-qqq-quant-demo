import { useEffect, useRef } from "react";
import * as echarts from "echarts";
import type { MarketSeriesOut } from "../types/market";

interface PriceMaChartProps {
  title: string;
  subtitle: string;
  series: MarketSeriesOut | null;
  loading: boolean;
  error: string | null;
  accentColor: string;
  maShortColor: string;
  maLongColor?: string;
}

export function PriceMaChart({
  title,
  subtitle,
  series,
  loading,
  error,
  accentColor,
  maShortColor,
  maLongColor = "#f59e0b",
}: PriceMaChartProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const chart = echarts.init(el, undefined, { renderer: "canvas" });
    chartRef.current = chart;

    const ro = new ResizeObserver(() => {
      chart.resize();
    });
    ro.observe(el);

    return () => {
      ro.disconnect();
      chart.dispose();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || !series || series.points.length === 0) return;

    const times = series.points.map((p) => p.time);
    const closes = series.points.map((p) => p.close);
    const maShort = series.points.map((p) => p.ma_short);
    const maLong = series.points.map((p) => p.ma_long);

    const shortLabel = `${series.ma_type}${series.ma_short_period}`;
    const longLabel = series.ma_long_period
      ? `${series.ma_type}${series.ma_long_period}`
      : null;

    const legendItems = [series.symbol, shortLabel];
    const chartSeries: echarts.SeriesOption[] = [
      {
        name: series.symbol,
        type: "line",
        data: closes,
        showSymbol: false,
        smooth: false,
        lineStyle: { width: 2, color: accentColor },
        areaStyle: {
          color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
            { offset: 0, color: `${accentColor}33` },
            { offset: 1, color: `${accentColor}02` },
          ]),
        },
      },
      {
        name: shortLabel,
        type: "line",
        data: maShort,
        showSymbol: false,
        smooth: false,
        lineStyle: { width: 1.75, color: maShortColor },
      },
    ];

    if (longLabel) {
      legendItems.push(longLabel);
      chartSeries.push({
        name: longLabel,
        type: "line",
        data: maLong,
        showSymbol: false,
        smooth: false,
        lineStyle: { width: 1.75, color: maLongColor, type: "dashed" },
      });
    }

    chart.setOption(
      {
        backgroundColor: "transparent",
        animationDuration: 260,
        tooltip: {
          trigger: "axis",
          backgroundColor: "rgba(15, 23, 42, 0.95)",
          borderColor: "#334155",
          textStyle: { color: "#e2e8f0", fontSize: 12 },
          axisPointer: {
            type: "cross",
            lineStyle: { color: "#64748b", width: 1 },
            crossStyle: { color: "#64748b" },
          },
          valueFormatter: (val: unknown) =>
            typeof val === "number"
              ? val.toLocaleString("en-US", {
                  minimumFractionDigits: 2,
                  maximumFractionDigits: 2,
                })
              : "—",
        },
        legend: {
          top: 4,
          right: 8,
          data: legendItems,
          textStyle: { color: "#94a3b8", fontSize: 12 },
          itemWidth: 16,
          itemHeight: 8,
        },
        grid: {
          left: 64,
          right: 20,
          top: 38,
          bottom: 58,
        },
        xAxis: {
          type: "category",
          data: times,
          boundaryGap: false,
          axisLine: { lineStyle: { color: "#1e293b" } },
          axisLabel: { color: "#64748b", fontSize: 11 },
        },
        yAxis: {
          type: "value",
          scale: true,
          splitLine: { lineStyle: { color: "#1e293b", type: "dashed" } },
          axisLabel: {
            color: "#64748b",
            fontSize: 11,
            formatter: (v: number) =>
              v >= 1000 ? v.toLocaleString("en-US", { maximumFractionDigits: 0 }) : v.toFixed(1),
          },
        },
        dataZoom: [
          { type: "inside", start: 0, end: 100 },
          {
            type: "slider",
            height: 20,
            bottom: 8,
            borderColor: "#1e293b",
            backgroundColor: "#0f172a",
            fillerColor: "rgba(56, 189, 248, 0.16)",
            handleStyle: { color: "#38bdf8", borderColor: "#0284c7" },
            textStyle: { color: "#64748b", fontSize: 10 },
          },
        ],
        series: chartSeries,
      },
      true
    );
  }, [series, accentColor, maShortColor, maLongColor]);

  return (
    <div className="rounded-2xl border border-slate-800/80 bg-slate-900/70 p-4 backdrop-blur">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-slate-100">{title}</h3>
            {series?.used_fallback && (
              <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-300 border border-amber-500/30">
                已降级至 {series.symbol}
              </span>
            )}
          </div>
          <p className="text-xs text-slate-400">{subtitle}</p>
        </div>
        {series && (
          <span className="rounded-md bg-slate-800/90 px-2 py-1 text-[11px] text-slate-300 tabular-nums">
            {series.interval} · {series.points.length} 根 K 线
          </span>
        )}
      </div>

      <div className="relative h-[320px] w-full">
        <div ref={containerRef} className="h-full w-full" />
        {loading && (
          <div className="absolute inset-0 flex items-center justify-center rounded-xl bg-slate-950/60 backdrop-blur-[1px]">
            <div className="flex items-center gap-2 text-xs text-slate-300">
              <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-sky-400 border-t-transparent" />
              正在加载历史与均线数据...
            </div>
          </div>
        )}
        {error && !loading && (
          <div className="absolute inset-0 flex items-center justify-center rounded-xl bg-slate-950/80 p-4 text-center">
            <p className="text-xs text-rose-400">{error}</p>
          </div>
        )}
      </div>
    </div>
  );
}
