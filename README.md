# SPY / QQQ 长期量化交易策略与实时监控系统

本项目基于美股指数均线交叉状态机（逻辑见 [IMG_1268.png](./IMG_1268.png)），旨在构建一套**回测与实盘共享策略内核、行情与券商通道解耦**的自动化量化交易系统，覆盖历史回测、本地模拟盘自动轮询、异常容错与 Web 可视化监控台。

---

## 1. 项目目的与核心策略

### 1.1 策略核心逻辑
策略严格遵循三态状态机（`CASH` / `HOLDING_QQQ` / `HOLDING_SPY`），根据纳斯达克综合指数（`^IXIC`）与标普 500 指数（`^GSPC`）的动态日均线交叉进行确定性仓位切换：

- **输入行情**：`IXIC 价格`、`IXIC MA30`、`SPX MA50`、`SPX MA200`（任意为空或首次有效观测均返回 `NO_ACTION`）。
- **买入信号（仅在 `CASH` 状态）**：
  1. 优先检测 `IXIC` 上穿 `MA30` → 发出 `BUY_QQQ`，切换至 `HOLDING_QQQ`；
  2. 否则若当前 `IXIC <= MA30` 且 `SPX MA50` 上穿 `MA200` → 发出 `BUY_SPY`，切换至 `HOLDING_SPY`。
- **卖出信号**：
  - `HOLDING_QQQ` 下，若 `IXIC` 下穿/回到 `MA30` 下方 → `SELL_QQQ`，切回 `CASH`；
  - `HOLDING_SPY` 下，若 `SPX MA50` 下穿/回到 `MA200` 下方 → `SELL_SPY`，切回 `CASH`；
  - 持仓互斥，不跨仓直接轮动，卖出回 `CASH` 后不在同周期内反手买入另一标的。

> 完整设计规格与二期演进规划详见 [PROJECT_SPEC.md](./PROJECT_SPEC.md)。

---

## 2. 当前项目状态

目前已完成 **Step 1：核心策略内核 + 免费实时行情接口 + Web 实时行情监控台**：

### 已实现模块
- **策略与指标内核（`backend/app/core/`）**
  - `indicators.py`：`SMA` / `EMA` 序列计算，以及基于「前 $N-1$ 个已完成交易日收盘价 + 当前盘中最新价」的动态日均线计算。
  - `strategy.py`：100% 忠实于流程图的纯三态状态机引擎，内置主源/降级源切换时的快照重置保护（防止指数点位与 ETF 股价量纲差异导致虚假交叉）。
- **免费多源行情适配器与 API（`backend/app/adapters/` & `backend/app/api/`）**
  - `market_data.py`：以腾讯财经美股接口作为低延迟主通道、Yahoo Finance 作为备用通道，支持 `^IXIC`、`^GSPC`、`QQQ`、`SPY` 实时报价、前复权历史日线及当日 1 分钟分时；指数源异常时自动降级至 `QQQ` / `SPY`。
  - `market.py` / `main.py`：提供 `/api/health`、`/api/market/snapshot`、`/api/market/series` REST 接口及 `WS /api/ws/market` 实时推送。
- **React + TypeScript + Vite 前端监控台（`frontend/`）**
  - 展示美股交易时段、美东时间、数据源模式（指数主源 / ETF 降级源）、WebSocket 连接状态；
  - 4 张实时行情卡片（`^IXIC`、`^GSPC`、`QQQ`、`SPY`）、动态 `MA30/MA50/MA200` 偏离度面板与在线均线参数调节；
  - 双 ECharts 交互式趋势与均线走势图（支持 `1D 盘中分时 (1m)`、`6M`、`1Y`、`2Y`）、一键 ETF 降级测试开关及实时推送日志。
- **单元测试与一键启动**
  - `backend/tests/` 包含指标、状态机全分支与行情降级单元测试；
  - 根目录提供 `start.sh` 本地一键启动前后端服务脚本。

### 规划中的后续模块
- **Step 2 — 信号防抖层与双模式历史回测**：连续 $N$ 次确认 + 同日冷却防抖（`signal_guard.py`）、长期日线（10–20 年）与近期分钟线验证回测引擎，以及前端回测工作台（基准对比、净值/回撤图、买卖点标记与 CSV 导出）。
- **Step 3 — 容错异常处理 + 本地模拟盘与持久化**：分级 Error Handling（断网重试、脏数据跳过、两阶段幂等下单与账实对账）、SQLite 持久化、`LocalPaperBroker`、美股交易日历调度及 Web 通知中心。
- **Step 4 — 实盘与外部通知扩展**：通过抽象 `BrokerAdapter` 与 `Notifier` 接口平滑接入实盘券商（Alpaca / IBKR / 长桥 / 富途等）与外部消息推送（飞书 / Telegram / 邮件）。

---

## 3. 快速启动（本地）

### 环境要求
- Python 3.11+（推荐 `uv`）
- Node.js 18+ & npm

### 安装依赖
```bash
# 1. 后端虚拟环境与依赖
cd backend
uv venv .venv
uv pip install --python .venv/bin/python -e ".[dev]"

# 2. 前端依赖
cd ../frontend
npm install
```

### 一键启动前后端
```bash
./start.sh
```
启动后访问：
- **Web 实时监控台**：http://127.0.0.1:5173
- **后端 Swagger API 文档**：http://127.0.0.1:8000/docs

### 运行后端测试
```bash
cd backend && .venv/bin/pytest -v
```
