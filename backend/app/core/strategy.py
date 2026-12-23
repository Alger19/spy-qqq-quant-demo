"""Pure SPY / QQQ three-state strategy engine faithfully matching IMG_1268.png."""

from __future__ import annotations

import math
from dataclasses import dataclass
from enum import Enum


class HoldingState(str, Enum):
    CASH = "CASH"
    HOLDING_QQQ = "HOLDING_QQQ"
    HOLDING_SPY = "HOLDING_SPY"


class TradeSignal(str, Enum):
    NO_ACTION = "NO_ACTION"
    BUY_QQQ = "BUY_QQQ"
    SELL_QQQ = "SELL_QQQ"
    BUY_SPY = "BUY_SPY"
    SELL_SPY = "SELL_SPY"


@dataclass(frozen=True)
class Observation:
    ixic_price: float | None
    ixic_ma30: float | None
    spx_ma50: float | None
    spx_ma200: float | None
    source_mode: str = "INDEX_PRIMARY"

    def is_valid(self) -> bool:
        values = (self.ixic_price, self.ixic_ma30, self.spx_ma50, self.spx_ma200)
        return all(v is not None and math.isfinite(v) for v in values)


@dataclass(frozen=True)
class CrossoverFlags:
    ixic_cross_up: bool = False
    ixic_cross_down: bool = False
    spx_golden_cross: bool = False
    spx_death_cross: bool = False


@dataclass(frozen=True)
class EvaluationResult:
    signal: TradeSignal
    state_before: HoldingState
    state_after: HoldingState
    crossovers: CrossoverFlags
    reason: str


class StrategyEngine:
    """Strict 1:1 implementation of the SPY / QQQ flowchart in IMG_1268.png."""

    def __init__(self, initial_state: HoldingState = HoldingState.CASH) -> None:
        self.state: HoldingState = initial_state
        self.prev: Observation | None = None

    def reset_prev(self) -> None:
        """Clear previous observation (e.g., on primary/fallback data source switch)."""
        self.prev = None

    def evaluate(self, obs: Observation) -> EvaluationResult:
        state_before = self.state

        # 1. Validate all four inputs
        if not obs.is_valid():
            return EvaluationResult(
                signal=TradeSignal.NO_ACTION,
                state_before=state_before,
                state_after=self.state,
                crossovers=CrossoverFlags(),
                reason="存在空值或无效输入，返回 NO_ACTION 且不更新历史数据",
            )

        # Source-mode switch protection (Spec Section 4.2)
        if self.prev is not None and self.prev.source_mode != obs.source_mode:
            self.prev = obs
            return EvaluationResult(
                signal=TradeSignal.NO_ACTION,
                state_before=state_before,
                state_after=self.state,
                crossovers=CrossoverFlags(),
                reason=f"行情源切换至 {obs.source_mode}，重置同源上一期基准，返回 NO_ACTION",
            )

        # 2. First valid observation
        if self.prev is None:
            self.prev = obs
            return EvaluationResult(
                signal=TradeSignal.NO_ACTION,
                state_before=state_before,
                state_after=self.state,
                crossovers=CrossoverFlags(),
                reason="首次有效观测，已保存上一期数据，尚无交叉可检测",
            )

        assert (
            obs.ixic_price is not None
            and obs.ixic_ma30 is not None
            and obs.spx_ma50 is not None
            and obs.spx_ma200 is not None
            and self.prev.ixic_price is not None
            and self.prev.ixic_ma30 is not None
            and self.prev.spx_ma50 is not None
            and self.prev.spx_ma200 is not None
        )

        # 3. Detect crossover events (exact flowchart inequalities)
        crossovers = CrossoverFlags(
            ixic_cross_up=(
                self.prev.ixic_price <= self.prev.ixic_ma30
                and obs.ixic_price > obs.ixic_ma30
            ),
            ixic_cross_down=(
                self.prev.ixic_price > self.prev.ixic_ma30
                and obs.ixic_price <= obs.ixic_ma30
            ),
            spx_golden_cross=(
                self.prev.spx_ma50 <= self.prev.spx_ma200
                and obs.spx_ma50 > obs.spx_ma200
            ),
            spx_death_cross=(
                self.prev.spx_ma50 > self.prev.spx_ma200
                and obs.spx_ma50 <= obs.spx_ma200
            ),
        )

        # 4. State transitions
        signal = TradeSignal.NO_ACTION
        reason = "未触发状态转换条件，保持当前持仓"

        if self.state == HoldingState.HOLDING_QQQ:
            if crossovers.ixic_cross_down:
                signal = TradeSignal.SELL_QQQ
                self.state = HoldingState.CASH
                reason = "HOLDING_QQQ 下 IXIC 下穿/回到 MA30 下方 → SELL_QQQ"
        elif self.state == HoldingState.HOLDING_SPY:
            if crossovers.spx_death_cross:
                signal = TradeSignal.SELL_SPY
                self.state = HoldingState.CASH
                reason = "HOLDING_SPY 下 SPX MA50 下穿/回到 MA200 下方 → SELL_SPY"
        elif self.state == HoldingState.CASH:
            if crossovers.ixic_cross_up:
                signal = TradeSignal.BUY_QQQ
                self.state = HoldingState.HOLDING_QQQ
                reason = "CASH 下 IXIC 上穿 MA30 → BUY_QQQ"
            elif obs.ixic_price <= obs.ixic_ma30 and crossovers.spx_golden_cross:
                signal = TradeSignal.BUY_SPY
                self.state = HoldingState.HOLDING_SPY
                reason = "CASH 下 IXIC <= MA30 且 SPX MA50 上穿 MA200 → BUY_SPY"

        # 5. Always update previous observation at end of valid evaluation
        self.prev = obs

        return EvaluationResult(
            signal=signal,
            state_before=state_before,
            state_after=self.state,
            crossovers=crossovers,
            reason=reason,
        )
