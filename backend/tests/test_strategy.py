from app.core.strategy import HoldingState, Observation, StrategyEngine, TradeSignal


def test_none_input_no_action_and_no_prev_update():
    engine = StrategyEngine()
    r1 = engine.evaluate(Observation(100, 100, 100, 100))
    assert r1.signal == TradeSignal.NO_ACTION
    assert engine.prev is not None

    r2 = engine.evaluate(Observation(None, 100, 100, 100))
    assert r2.signal == TradeSignal.NO_ACTION
    assert engine.prev.ixic_price == 100


def test_first_valid_observation_never_buys_even_above_ma30():
    engine = StrategyEngine()
    res = engine.evaluate(Observation(150, 100, 200, 180))
    assert res.signal == TradeSignal.NO_ACTION
    assert engine.state == HoldingState.CASH


def test_cash_prioritizes_buy_qqq_over_buy_spy():
    engine = StrategyEngine()
    engine.evaluate(Observation(100, 100, 200, 200))
    # Both IXIC cross up AND SPX golden cross happen simultaneously
    res = engine.evaluate(Observation(105, 100, 205, 200))
    assert res.signal == TradeSignal.BUY_QQQ
    assert engine.state == HoldingState.HOLDING_QQQ


def test_holding_qqq_sell_does_not_buy_spy_same_bar():
    engine = StrategyEngine(initial_state=HoldingState.HOLDING_QQQ)
    engine.evaluate(Observation(105, 100, 199, 200))
    # IXIC drops to == MA30 AND SPX golden crosses on same bar
    res = engine.evaluate(Observation(100, 100, 205, 200))
    assert res.signal == TradeSignal.SELL_QQQ
    assert engine.state == HoldingState.CASH


def test_holding_spy_does_not_rotate_to_qqq():
    engine = StrategyEngine(initial_state=HoldingState.HOLDING_SPY)
    engine.evaluate(Observation(99, 100, 210, 200))
    # IXIC crosses above MA30 while holding SPY -> must stay HOLDING_SPY
    res = engine.evaluate(Observation(105, 100, 212, 200))
    assert res.signal == TradeSignal.NO_ACTION
    assert engine.state == HoldingState.HOLDING_SPY

    # SPX MA50 drops to == MA200 -> SELL_SPY
    res2 = engine.evaluate(Observation(108, 100, 200, 200))
    assert res2.signal == TradeSignal.SELL_SPY
    assert engine.state == HoldingState.CASH


def test_source_switch_resets_prev_without_false_signal():
    engine = StrategyEngine(initial_state=HoldingState.HOLDING_QQQ)
    engine.evaluate(Observation(18000, 17900, 5800, 5500, source_mode="INDEX_PRIMARY"))
    # Fallback switches to ETF scale (~500 vs ~18000) -> must NOT fire false SELL_QQQ
    res = engine.evaluate(Observation(510, 500, 580, 550, source_mode="ETF_FALLBACK"))
    assert res.signal == TradeSignal.NO_ACTION
    assert engine.state == HoldingState.HOLDING_QQQ
    assert engine.prev is not None and engine.prev.source_mode == "ETF_FALLBACK"
