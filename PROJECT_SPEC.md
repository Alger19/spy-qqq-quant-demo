# SPY / QQQ 长期量化交易与回测系统 — 项目详细规格说明书

> **版本**：v1.0  
> **基准逻辑图**：[IMG_1268.png](./IMG_1268.png)  
> **目标形态**：全自动模拟盘/实盘量化交易系统（含双模式历史回测、Web 可视化控制面板，一期实现本地可运行 Demo，二期平滑对接实盘券商与外部推送）

---

## 1. 项目概述与建设范围

### 1.1 项目背景
本项目围绕「SPY / QQQ 长期趋势轮动策略」构建一套端到端的量化研究与自动交易系统。策略核心基于纳斯达克综合指数（`IXIC`）30 日均线与标普 500 指数（`SPX`）50/200 日均线交叉信号，在空仓现金（`CASH`）、持有 `QQQ`（`HOLDING_QQQ`）与持有 `SPY`（`HOLDING_SPY`）三种状态之间进行确定性切换。

### 1.2 核心设计原则
1. **逻辑 100% 忠实于图示**：核心三态状态机严格遵循 [IMG_1268.png](./IMG_1268.png)，不引入隐藏变体或私自改动策略规则。
2. **行情与执行解耦**：免费行情源（`MarketDataProvider`）与下单通道（`BrokerAdapter`）完全抽象解耦，一期零成本跑通免费行情 + 本地模拟盘，二期无需修改策略代码即可接入 Alpaca / IBKR / 长桥 / 富途等实盘券商。
3. **回测与实盘共享策略内核**：回测引擎与盘中定时轮询引擎调用同一套 `StrategyEngine` 状态机，消除「回测一套代码、实盘另一套代码」带来的逻辑漂移。
4. **本地轻量、开箱即用**：面向本机（macOS）一键启动的 Demo 体验，采用 SQLite 零配置持久化，同时预留 Docker 容器化部署能力。

### 1.3 分期范围边界

| 模块 | 一期（Demo 交付范围） | 二期（后续扩展） |
| :--- | :--- | :--- |
| **策略内核** | 100% 还原三态状态机 + 可配置均线类型/周期 + 连续 N 次确认与冷却防抖 | 保持内核稳定，按需扩展多策略组合 |
| **行情接口** | Yahoo Finance 免费指数源（`^IXIC` / `^GSPC`），失败自动降级至 `QQQ` / `SPY` | 可插拔接入券商实时行情或商业行情源 |
| **交易执行** | 抽象 `BrokerAdapter` + `LocalPaperBroker` 本地模拟盘（含仓位/滑点/佣金模拟） | 接入 Alpaca / IBKR / 长桥 / 富途实盘与模拟盘 API |
| **历史回测** | 长期日线回测（10–20+ 年）+ 近期分钟/小时线盘中防抖验证回测 | 支持导入外部多年历史分钟线 Parquet/CSV |
| **告警通知** | 抽象 `Notifier` + Web 界面通知中心与审计日志 | 接入飞书 / 企业微信 / Telegram / 邮件推送 |
| **交互界面** | FastAPI 后端 + React/TypeScript/Vite 前端完整 Web 控制台 | 鉴权、多账户管理、云端持久化部署 |

---

## 2. 交易策略详细规范

### 2.1 标的与指标映射

| 角色 | 默认代码（主源） | 降级备用代码（ETF 替代源） | 说明 |
| :--- | :--- | :--- | :--- |
| **纳斯达克信号标的** | `^IXIC`（NASDAQ Composite） | `QQQ` | 用于计算现价与短期趋势均线（默认 MA30） |
| **标普信号标的** | `^GSPC`（S&P 500 Index） | `SPY` | 用于计算中长期趋势均线（默认 MA50 / MA200） |
| **实际交易标的** | `QQQ`、`SPY` | `QQQ`、`SPY` | 所有买卖订单均只针对美股 ETF `QQQ` 和 `SPY` |

### 2.2 均线口径与可配置参数
- **默认周期与类型**：日线级别（`1D`），简单移动平均线（`SMA`）：
  - `ixic_ma_period = 30`
  - `spx_fast_ma_period = 50`
  - `spx_slow_ma_period = 200`
  - `ma_type = "SMA"`（支持切换 `"EMA"`）
- **价格取值口径**：
  - 指数主源（`^IXIC` / `^GSPC`）：使用日收盘价 `Close`（指数无分红拆股）。
  - ETF 降级源及回测收益核算（`QQQ` / `SPY`）：历史数据使用**复权收盘价 `Adj Close`**，确保均线与总回报准确反映分红与拆股。
- **盘中动态日均线计算方式**：
  - 在美股交易时段进行盘中轮询时，当日尚未收盘，动态均线由「最近 $N-1$ 个已完成交易日收盘价 + 当前盘中最新价」实时计算：
    - $\text{SMA}_N^{\text{live}} = \frac{\sum_{i=1}^{N-1} C_{t-i} + P_{\text{live}}}{N}$
    - $\text{EMA}_N^{\text{live}} = \alpha \cdot P_{\text{live}} + (1 - \alpha) \cdot \text{EMA}_{N, t-1}$，其中 $\alpha = \frac{2}{N+1}$。

### 2.3 核心状态机逻辑（严格 1:1 还原逻辑图）

#### 输入校验与初始化
每次策略评估接收四项输入：`ixic_price`、`ixic_ma30`、`spx_ma50`、`spx_ma200`。
1. **有效性校验**：若四个输入中任意一项为 `None` / `NaN` / 非法数值 → 返回 `NO_ACTION`，**不更新**历史快照（`prev_*`）。
2. **首次有效观测**：若 `prev_ixic_price is None` → 保存当前四项行情为上一期数据，返回 `NO_ACTION`（尚无交叉可检测）。

#### 交叉事件定义（严格边界不等式）
设上一期数据为 `prev_*`，当前数据为 `curr_*`：
- **IXIC 上穿 MA30**（`ixic_cross_up`）：
  `prev_ixic_price <= prev_ixic_ma30` 且 `curr_ixic_price > curr_ixic_ma30`
- **IXIC 下穿/回到均线下**（`ixic_cross_down`）：
  `prev_ixic_price > prev_ixic_ma30` 且 `curr_ixic_price <= curr_ixic_ma30`
- **SPX MA50 上穿 MA200**（`spx_golden_cross`）：
  `prev_spx_ma50 <= prev_spx_ma200` 且 `curr_spx_ma50 > curr_spx_ma200`
- **SPX MA50 下穿/回到均线下**（`spx_death_cross`）：
  `prev_spx_ma50 > prev_spx_ma200` 且 `curr_spx_ma50 <= curr_spx_ma200`

#### 状态转移矩阵

| 当前状态 (`state`) | 判定条件（按优先级） | 输出信号 (`signal`) | 下一状态 (`next_state`) |
| :--- | :--- | :--- | :--- |
| `HOLDING_QQQ` | `ixic_cross_down == True` | `SELL_QQQ` | `CASH` |
| `HOLDING_QQQ` | 其他情况 | `NO_ACTION` | `HOLDING_QQQ` |
| `HOLDING_SPY` | `spx_death_cross == True` | `SELL_SPY` | `CASH` |
| `HOLDING_SPY` | 其他情况 | `NO_ACTION` | `HOLDING_SPY` |
| `CASH` | 1. `ixic_cross_up == True` | `BUY_QQQ` | `HOLDING_QQQ` |
| `CASH` | 2. 非上述情况，且 `curr_ixic_price <= curr_ixic_ma30` 且 `spx_golden_cross == True` | `BUY_SPY` | `HOLDING_SPY` |
| `CASH` | 3. 其他情况 | `NO_ACTION` | `CASH` |

每次有效观测（无论是否触发买卖）流程末尾均执行：`prev_* = curr_*`。

```mermaid
stateDiagram-v2
    [*] --> CASH: 初始状态

    CASH --> HOLDING_QQQ: BUY_QQQ\n(IXIC 上穿 MA30)
    CASH --> HOLDING_SPY: BUY_SPY\n(IXIC <= MA30 且 SPX MA50 上穿 MA200)

    HOLDING_QQQ --> CASH: SELL_QQQ\n(IXIC 下穿/回到 MA30 下方)
    HOLDING_SPY --> CASH: SELL_SPY\n(SPX MA50 下穿/回到 MA200 下方)
```

#### 明确确认的边界约束
- **初始启动**：系统初始状态固定为 `CASH`。若启动时 `IXIC` 早已在 `MA30` 上方（未发生新交叉），策略严格保持空仓，直至后续出现有效交叉。
- **不跨仓直接轮动**：在 `HOLDING_SPY` 状态下，即使 `IXIC` 上穿 `MA30`，也不会卖出 `SPY` 换仓为 `QQQ`。
- **单周期单步转换**：在 `HOLDING_QQQ` 触发 `SELL_QQQ` 回到 `CASH` 后，当次观测不会在同一周期内立即执行 `BUY_SPY`。

### 2.4 盘中定时轮询的「连续 N 次确认 + 冷却防抖」机制

在**盘中定时轮询模式**（默认每 `15` 分钟轮询一次，可配置如 `5 / 15 / 30` 分钟）下，系统严格按流程图在每次有效轮询后更新 `prev_*`。为防止价格在均线附近震荡导致盘中反复扫损，在策略执行层增加可配置的**信号过滤器（SignalGuard）**：

1. **连续 N 次确认机制（默认 `confirm_ticks = 2`，设为 `1` 时等同即时触发）**：
   - **关键细节**：由于第 1 次轮询（`t`）检测到交叉后，`prev_*` 会更新为 `curr(t)`，因此在第 2 次轮询（`t+1`）时不能重复要求「再次发生交叉」，而应检验**价格/均线是否继续维持在突破后的同侧**。
   - **具体流转**：
     - 当第 1 次轮询在 `t` 检测到原始交叉信号 `raw_signal`（如 `BUY_QQQ`）且 `confirm_ticks > 1` 时：
       - 状态机暂不切换持仓，写入挂起态 `pending_signal = BUY_QQQ`、`confirm_count = 1`。
     - 后续轮询检验对应**同侧维持条件**：
       - `BUY_QQQ` 维持条件：`curr_ixic_price > curr_ixic_ma30`
       - `SELL_QQQ` 维持条件：`curr_ixic_price <= curr_ixic_ma30`
       - `BUY_SPY` 维持条件：`curr_ixic_price <= curr_ixic_ma30` 且 `curr_spx_ma50 > curr_spx_ma200`
       - `SELL_SPY` 维持条件：`curr_spx_ma50 <= curr_spx_ma200`
     - 若维持条件成立：`confirm_count += 1`；一旦 `confirm_count >= confirm_ticks`，正式发出确认信号、下单执行并切换持仓 `state`，清空 `pending_signal`。
     - 若任一次轮询维持条件失效（假突破回落）：立即清空 `pending_signal` 与 `confirm_count`，不下单。
2. **成交后冷却机制（默认 `cooldown_mode = "SAME_DAY"`）**：
   - 一旦成功执行一笔买单或卖单，记录 `cooldown_until`（默认锁定至**当前美东交易日收盘 16:00 ET**，也支持配置为固定时长如 `60/120` 分钟或 `NONE` 禁用）。
   - 冷却期内轮询照常拉取行情、记录日志并更新 `prev_*`，但抑制任何新的开平仓信号（防止同日反向来回交易及未来实盘触发 PDT 限制）。
3. **日线回测兼容性**：
   - 在长期日线（`1D`）回测模式下，默认 `confirm_ticks = 1`、`cooldown_mode = "NONE"`（100% 原始日线交叉语义）；在近期盘中分钟/小时线回测模式下，默认启用与模拟盘一致的 `confirm_ticks` 与 `cooldown_mode`。

---

## 3. 资金管理、下单执行与风控规则

### 3.1 仓位管理（满仓整股模式）
- **买入计算**：
  - 可用资金缓冲系数：`cash_buffer_ratio = 0.01`（默认动用可用现金的 **99%**，预留 1% 应对市价单滑点及手续费，防止券商拒单）。
  - 下单股数：`shares = floor((available_cash * (1 - cash_buffer_ratio)) / execution_price)`。
  - 若 `shares < 1`（账户现金不足购买 1 股），放弃本次下单并写入一条 `WARNING` 通知，持仓状态保持 `CASH` 不变。
- **卖出计算**：
  - 全仓清仓：卖出当前持有的全部 `QQQ` 或 `SPY` 股数，回笼现金全部进入 `CASH`。
- **空仓资金处理**：
  - 处于 `CASH` 状态时保持纯美元现金，年化收益按 `0%` 计。

### 3.2 交易成本模型（回测与本地模拟盘统一）
- **滑点（Slippage）**：默认单边 `0.05%`（`5 bps`，可配置），买入成交价为 `price * (1 + slippage)`，卖出成交价为 `price * (1 - slippage)`。
- **佣金（Commission）**：可配置支持两种模式：
  - 免佣模式（默认，如 Alpaca）：`0 USD`；
  - 按股计费模式（如 IBKR）：`max(min_fee, shares * per_share_fee)`，默认参考 `$0.005/股`、最低 `$1.00`。

### 3.3 运行安全与风控护栏
1. **交易日历感知**：使用 `exchange_calendars`（XNYS 纽交所日历）精确识别美股夏令时/冬令时开收盘时间（09:30–16:00 ET）、节假日与半日市（13:00 ET 收盘），非交易时段自动休眠不轮询。
2. **行情异常校验**：
   - 校验行情时间戳，若最新报价过期超过阈值（如盘中超过 30 分钟无更新）则跳过本轮并告警。
   - 校验单次轮询价格跳变（如 15 分钟内指数涨跌幅 > 10% 视为异常脏数据），拦截并告警。
3. **幂等与防重下单**：每次信号附带唯一 `signal_id`（基于策略 ID + 时间窗口 + 动作），订单状态机严格串行化（`PENDING -> FILLED / REJECTED`），避免并发轮询重复发单。
4. **重启恢复与持仓对账**：系统重启时从 SQLite 加载最新 `state` 与 `prev_*`，并与 `BrokerAdapter.get_positions()` 返回的实际持仓比对；若发现不一致（例如外部手动干预持仓），自动暂停调度并推送高优先级告警。

---

## 4. 免费行情源与自动降级机制

### 4.1 主源与降级策略
- **主数据源（Primary）**：通过 `yfinance` / Yahoo Finance Chart API 免费拉取：
  - 历史日线数据：`^IXIC`、`^GSPC`（计算前 $N-1$ 日收盘价，本地 SQLite/内存按交易日缓存，避免重复请求限流）；
  - 盘中实时/最新价：`^IXIC`、`^GSPC` 最新报价，以及交易标的 `QQQ`、`SPY` 最新成交价（用于模拟盘撮合）。
- **自动降级策略（Fallback）**：
  - 当指数主源连续重试（如 3 次指数退避）仍失败、返回空值或超时，自动切换为 ETF 替代源（`^IXIC -> QQQ`、`^GSPC -> SPY`）。
  - 触发降级或从降级恢复主源时，向 Web 通知中心推送一条 `WARNING` / `INFO` 通知，并在轮询日志中明确标记 `data_source_mode = "INDEX_PRIMARY" | "ETF_FALLBACK"`。

### 4.2 降级切换时的防虚假交叉保护（关键工程细节）
> [!IMPORTANT]
> `^IXIC` 点位量级（约 15,000–20,000）与 `QQQ` 股价量级（约 400–600）完全不同，绝不能用上一期的指数价格直接与本期的 ETF 价格做交叉比较！

- **处理规范**：
  - 每次保存 `prev_*` 快照时，必须绑定对应的 `source_mode`（`INDEX_PRIMARY` 或 `ETF_FALLBACK`）。
  - 当系统在 `INDEX_PRIMARY` 与 `ETF_FALLBACK` 之间发生切换时：
    1. 本次降级后的历史均线严格基于同源标的（`QQQ`/`SPY`）重新计算；
    2. 立即清空挂起的 `pending_signal`；
    3. 将本次切换后的首条有效观测视为**同源首次观测**（重置 `prev_*` 并返回 `NO_ACTION`），待下一次同源轮询再正常恢复交叉判定，彻底杜绝因量纲跳变引发的误触发。

---

## 5. 双模式历史回测引擎设计

### 5.1 回测模式对比

| 维度 | 模式 A：长期日线回测（主回测） | 模式 B：盘中轮询验证回测（辅助验证） |
| :--- | :--- | :--- |
| **核心目的** | 验证策略跨越牛熊的长期收益、回撤控制与相对基准表现 | 验证盘中定时轮询 + 连续 N 次确认 + 冷却防抖的实际触发效果 |
| **数据来源与范围** | Yahoo Finance 日线（`1D`），可回溯至 **1999-03-10（QQQ 上市日）至今**，默认最近 10 年或 15 年 | Yahoo Finance 分钟/小时线：`15m`（最近 60 天）或 `1h`（最近 730 天） |
| **指标预热** | 自动向 `start_date` 之前多拉取至少 260 个交易日（约 1 年+），保证回测起始日 `MA200` 即刻有效 | 日线历史自动前置拉取 260 交易日，盘中每根 bar 动态合成当日 MA |
| **成交价假设** | 默认 **T 日收盘价**（可一键切换 **T+1 日开盘价** 对比滑点与隔夜跳空影响） | 触发确认的当根盘中 bar 收盘价（叠加滑点与佣金） |
| **默认防抖设置** | `confirm_ticks = 1`, `cooldown = NONE` | 默认复用模拟盘配置（如 `confirm_ticks = 2`, `cooldown = SAME_DAY`） |

### 5.2 绩效评估指标与对比基准
- **自动对比基准**：
  1. `Buy & Hold SPY`（全程买入并持有 SPY，含复权分红）
  2. `Buy & Hold QQQ`（全程买入并持有 QQQ，含复权分红）
  3. `50/50 SPY+QQQ`（等权买入并持有基准）
- **核心统计指标**：
  - 收益类：期末净值、总收益率（Total Return）、年化复合收益率（CAGR）、逐年收益热力/柱状表；
  - 风险类：最大回撤（Max Drawdown）、最大回撤起止与修复天数、年化波动率；
  - 风险调整收益：夏普比率（Sharpe Ratio）、索提诺比率（Sortino Ratio）、卡玛比率（Calmar Ratio）；
  - 交易行为类：总交易次数、完整交易轮次胜率、盈亏比、平均持仓天数、各状态时间占比（`CASH %` / `HOLDING_QQQ %` / `HOLDING_SPY %`）、总滑点与佣金成本。

---

## 6. 系统架构与技术栈

### 6.1 总体架构图

```mermaid
flowchart LR
    subgraph Frontend["前端 Web 控制台 (React + TS + Vite)"]
        UI_Dash["模拟盘监控与控制页"]
        UI_BT["双模式回测分析页"]
        UI_Cfg["策略与参数配置页"]
        UI_Log["轮询日志与通知中心"]
    end

    subgraph Backend["后端服务 (Python + FastAPI)"]
        API["REST API + WebSocket/SSE"]
        Sched["APScheduler 定时调度器\n(XNYS 交易日历感知)"]
        Core["共享策略内核\nStrategyEngine + SignalGuard"]
        BT["BacktestEngine\n(日线 / 盘中双模式)"]
        Runner["LivePaperRunner\n(状态机驱动 + 风控校验)"]
    end

    subgraph Adapters["可插拔适配层"]
        MD["MarketDataProvider\n(Yahoo Finance 主源 + ETF 降级)"]
        Broker["BrokerAdapter\n(一期: LocalPaperBroker\n二期: Alpaca / IBKR / 长桥)"]
        Notify["Notifier\n(一期: Web 通知中心\n二期: 飞书 / Telegram / 邮件)"]
    end

    DB[("SQLite 本地数据库\n状态 / 订单 / 日志 / 回测 / 通知")]

    Frontend <-->|"HTTP / WS"| API
    API --> BT
    API --> Runner
    Sched --> Runner
    BT --> Core
    Runner --> Core
    BT --> MD
    Runner --> MD
    Runner --> Broker
    Runner --> Notify
    Backend <--> DB
```

### 6.2 核心技术栈
- **后端**：Python 3.11+、FastAPI、Uvicorn、SQLAlchemy 2.0 + SQLite、APScheduler、Pandas / NumPy、`yfinance`、`exchange_calendars`、Pydantic v2、Pytest。
- **前端**：React 18+、TypeScript、Vite、Tailwind CSS、Apache ECharts（净值/回撤/状态分布图）与 TradingView Lightweight Charts（K 线/均线/买卖点标记图）、TanStack Query / Axios。
- **运行与部署**：
  - 一期主打 **macOS 本地一键启动**（提供根目录 `start.sh` / `Makefile`，单条命令拉起前后端）；
  - 预留 `Dockerfile` + `docker-compose.yml`，后续可无缝迁移至 Linux 云服务器 7×24 运行。

### 6.3 关键抽象接口设计（为二期平滑演进预留）

```python
class MarketDataProvider(Protocol):
    def get_daily_history(self, symbol: str, start: date, end: date) -> pd.DataFrame: ...
    def get_intraday_history(self, symbol: str, interval: str, period: str) -> pd.DataFrame: ...
    def get_latest_quote(self, symbol: str) -> QuoteSnapshot: ...

class BrokerAdapter(Protocol):
    def get_account(self) -> AccountSnapshot: ...
    def get_positions(self) -> list[Position]: ...
    def submit_market_order(self, symbol: str, side: OrderSide, quantity: int, client_order_id: str) -> OrderResult: ...
    def get_order_history(self, limit: int = 100) -> list[OrderRecord]: ...

class Notifier(Protocol):
    def send(self, level: Literal["INFO", "WARNING", "TRADE", "ERROR"], title: str, message: str, payload: dict | None = None) -> None: ...
```

### 6.4 面向 Demo 的非交易时段调试能力
由于美股交易时间处于北京时间夜间，系统在 Web 控制台内置两项 Demo 友好功能：
1. **立即执行一次手动轮询（Manual Tick）**：不等待定时周期，立刻拉取最新行情并展示当前四项指标、均线偏离度与状态判定过程（非美股开盘时可勾选「允许休市模拟测试」）。
2. **历史行情单步/快进回放（Demo Replay）**：在模拟盘模式下支持按选定历史时间段快进回放，直观演示从 `CASH -> 待确认 -> 触发 BUY_QQQ -> 冷却 -> 触发 SELL_QQQ` 的完整自动化流转与 Web 通知弹出效果。

---

## 7. 数据模型（SQLite）与核心 API

### 7.1 核心数据表设计

| 表名 | 用途 | 核心字段 |
| :--- | :--- | :--- |
| `strategy_configs` | 策略与运行参数配置 | `id`, `name`, `ma_type`, `ixic_ma_period`, `spx_fast_period`, `spx_slow_period`, `poll_interval_min`, `confirm_ticks`, `cooldown_mode`, `cash_buffer_ratio`, `slippage_bps`, `commission_mode`, `updated_at` |
| `paper_runtime_state` | 模拟盘状态机快照（单行持久化） | `is_running`, `state` (`CASH`/`HOLDING_QQQ`/`HOLDING_SPY`), `source_mode`, `prev_ixic_price`, `prev_ixic_ma`, `prev_spx_fast_ma`, `prev_spx_slow_ma`, `pending_signal`, `confirm_count`, `cooldown_until`, `last_tick_at` |
| `paper_account` | 本地模拟盘资金与持仓 | `initial_capital`, `cash_balance`, `holding_symbol`, `holding_qty`, `avg_cost`, `updated_at` |
| `orders` | 模拟/实盘订单与成交记录 | `id`, `client_order_id`, `signal`, `symbol`, `side`, `quantity`, `quote_price`, `filled_price`, `commission`, `slippage_cost`, `status`, `created_at`, `filled_at` |
| `tick_logs` | 每次轮询审计日志 | `id`, `timestamp`, `source_mode`, `ixic_price`, `ixic_ma`, `spx_fast_ma`, `spx_slow_ma`, `raw_signal`, `final_signal`, `state_before`, `state_after`, `note` |
| `notifications` | Web 通知中心消息 | `id`, `level`, `title`, `message`, `payload_json`, `is_read`, `created_at` |
| `backtest_runs` | 历史回测任务与结果摘要 | `id`, `mode` (`DAILY`/`INTRADAY`), `params_json`, `start_date`, `end_date`, `metrics_json`, `result_blob_path`, `created_at` |

### 7.2 核心 API 端点规划

- **策略配置**
  - `GET /api/config` / `PUT /api/config`：读取与更新策略、轮询防抖及成本参数。
- **模拟盘控制与监控**
  - `GET /api/paper/status`：获取账户净值、当前持仓状态、`prev_*` 快照、待确认状态、冷却状态、美股开闭市倒计时。
  - `POST /api/paper/start` / `POST /api/paper/stop`：启动/停止盘中定时轮询调度器。
  - `POST /api/paper/reset`：重置本地模拟盘账户（可自定义初始资金，清空持仓与状态回到 `CASH`）。
  - `POST /api/paper/tick`：手动触发单次轮询（支持 Demo 演示）。
  - `GET /api/paper/orders`、`GET /api/paper/ticks`：分页查询成交记录与每次轮询快照日志。
- **历史回测**
  - `POST /api/backtest/run`：触发日线或盘中验证回测并返回完整指标、净值序列、基准对比与交易明细。
  - `GET /api/backtest/history` / `GET /api/backtest/{id}`：查询历史回测列表与详情。
  - `GET /api/backtest/{id}/trades.csv`：导出交易明细 CSV。
- **Web 通知中心 & 实时推送**
  - `GET /api/notifications`、`POST /api/notifications/read`：查询及标记已读。
  - `WS /api/ws/events`：实时推送最新轮询快照、下单成交事件与通知弹窗。

---

## 8. Web 前端页面规划

1. **模拟盘监控台（Dashboard）**
   - 顶部状态栏：当前持仓状态大徽章（`CASH` / `HOLDING_QQQ` / `HOLDING_SPY`）、美股交易状态（开盘中/休市）、当前行情源标识（指数主源 / ETF 降级）、一键「启动 / 暂停 / 手动 Tick / 重置模拟盘」操作按钮。
   - 核心 KPI 卡片：总资产净值、累计盈亏、可用现金、当前持仓股数与浮盈、待确认/冷却倒计时提示。
   - 实时指标面板：`IXIC` 现价 vs `MA30` 偏离度、`SPX MA50` vs `MA200` 偏离度可视化卡片与近期走势图。
   - 右上角通知中心徽标 + 抽屉：按级别（成交/警告/异常/信息）高亮展示最新事件。
2. **双模式回测工作台（Backtest Lab）**
   - 左侧配置栏：模式切换（长期日线 / 盘中防抖验证）、回测时间区间、初始资金、均线参数、滑点与佣金、日线成交价模式（T 日收盘 / T+1 开盘）。
   - 右侧分析区：
     - 策略 vs `SPY` / `QQQ` / `50-50` 对比指标表；
     - 交互式资金净值曲线 + 持仓状态底色区间（直观区分何时持 QQQ、何时持 SPY、何时全仓避险）；
     - 动态回撤曲线图；
     - 指数与均线图叠加 `BUY_QQQ` / `SELL_QQQ` / `BUY_SPY` / `SELL_SPY` 买卖点标记；
     - 可筛选与导出 CSV 的完整交易流水表。
3. **策略与风控设置页（Settings）**
   - 表单化管理均线类型/周期、轮询间隔、连续确认次数 `N`、冷却模式、资金缓冲比例与成本参数；展示参数变更对状态机的影响说明。
4. **轮询日志与审计页（Audit Logs）**
   - 表格展示每一次定时/手动轮询的输入行情、交叉计算布尔值、确认计数变化、最终信号与状态迁移，方便逐笔核对是否 100% 符合流程图。

---

## 9. 推荐项目目录结构

```text
Stock Demo/
├── IMG_1268.png                  # 原始策略逻辑图
├── PROJECT_SPEC.md               # 本项目详细规格说明书
├── start.sh                      # macOS 本地一键启动前后端脚本
├── docker-compose.yml            # 预留容器化部署配置
├── backend/
│   ├── pyproject.toml
│   ├── app/
│   │   ├── main.py               # FastAPI 入口与生命周期管理
│   │   ├── config.py             # 默认配置与环境变量
│   │   ├── db/                   # SQLAlchemy 模型与 SQLite 会话
│   │   ├── core/
│   │   │   ├── strategy.py       # 100% 忠实于流程图的纯状态机引擎
│   │   │   ├── signal_guard.py   # 连续 N 次确认 + 冷却防抖层
│   │   │   ├── indicators.py     # SMA/EMA 与盘中动态均线计算
│   │   │   └── backtester.py     # 日线 & 盘中双模式回测引擎
│   │   ├── adapters/
│   │   │   ├── market_data.py    # Yahoo Finance 主源 + ETF 降级适配器
│   │   │   ├── broker.py         # 抽象 Broker 接口 + LocalPaperBroker
│   │   │   └── notifier.py       # 抽象 Notifier + WebNotifier
│   │   ├── services/
│   │   │   ├── paper_runner.py   # 模拟盘运行器、定时任务与 Demo 回放
│   │   │   └── market_clock.py   # XNYS 美股交易日历与开闭市判定
│   │   └── api/                  # REST 路由与 WebSocket 推送
│   └── tests/
│       ├── test_strategy.py      # 状态机全路径与边界单元测试
│       ├── test_signal_guard.py  # 防抖确认与冷却期单元测试
│       ├── test_fallback.py      # 指数降级至 ETF 防虚假交叉测试
│       └── test_backtester.py    # 回测资金/整股/基准核对测试
└── frontend/
    ├── package.json
    ├── vite.config.ts
    └── src/
        ├── api/                  # 类型安全的 API 客户端与 WS Hook
        ├── pages/                # Dashboard / Backtest / Settings / Logs
        └── components/           # 金融图表、状态徽章、通知中心抽屉
```

---

## 10. 一期开发里程碑与核心验收标准

### 10.1 里程碑拆分
- **M1 — 策略内核与单元测试**：完成 `strategy.py`、`signal_guard.py`、`indicators.py`，并 100% 通过状态机全分支单元测试。
- **M2 — 行情适配与双模式回测引擎**：完成 Yahoo Finance 主源 + ETF 降级、长期日线回测与盘中防抖验证回测，产出完整指标与基准对比数据。
- **M3 — 本地模拟盘与 FastAPI 服务**：完成 SQLite 持久化、`LocalPaperBroker`、美股交易日历调度、手动 Tick / 回放演示接口及 WebSocket 通知。
- **M4 — React 前端控制台与联调**：完成 4 大核心页面、交互式金融图表、通知中心及 `start.sh` 一键启动验证。

### 10.2 核心验收用例（必须全部通过）
1. **任意输入为空**：四项输入任一为 `None` 时返回 `NO_ACTION`，且 `prev_*` 保持原值不变。
2. **首次有效观测**：`prev_ixic_price is None` 时保存当前数据并返回 `NO_ACTION`，即使当前 `IXIC > MA30` 也不买入。
3. **优先级与互斥**：在 `CASH` 状态若同时发生 `IXIC` 上穿 `MA30` 与 `SPX MA50` 上穿 `MA200`，必须优先触发 `BUY_QQQ`；在 `HOLDING_SPY` 状态若发生 `IXIC` 上穿 `MA30`，必须保持 `HOLDING_SPY` 返回 `NO_ACTION`。
4. **单步转换**：在 `HOLDING_QQQ` 状态若同周期发生 `IXIC` 下穿 `MA30` 且 `SPX MA50` 上穿 `MA200`，仅触发 `SELL_QQQ` 回到 `CASH`，不同期买入 `SPY`。
5. **精确边界**：`prev == MA` 且 `curr > MA` 判定为上穿；`prev > MA` 且 `curr == MA` 判定为下穿/回到均线下。
6. **防抖与冷却**：`confirm_ticks = 2` 时，首轮上穿进入待确认、次轮保持上方触发买入、同日冷却期内不再触发反向卖出；若次轮回落均线下方则取消待确认不下单。
7. **行情降级安全**：模拟 `^IXIC` 接口失败自动切至 `QQQ` 时，不触发因量纲变化导致的误买卖，并在 Web 通知中心记录降级告警。
8. **整股与资金缓冲**：买入严格满足 `qty = floor(cash * 0.99 / exec_price)` 且成交后现金余额非负。
