import { describe, expect, it } from 'vitest';
import type { MarketCandle } from '../../market-data/interfaces/market-candle.interface.js';
import { TradeDirection } from '../enums/trade-decision.enum.js';
import { assessEntryTiming } from './entry-timing.js';

const START = new Date('2026-12-02T15:00:00.000Z').getTime();

/** 3-minute candles with the given closes; open = previous close. */
function candles(closes: number[], startMs = START): MarketCandle[] {
  return closes.map((close, i) => ({
    timestamp: new Date(startMs + i * 3 * 60_000),
    open: i === 0 ? close : closes[i - 1],
    high: close + 0.1,
    low: close - 0.1,
    close,
    volume: 1000,
  }));
}

/** 20 candles alternating ±1, so the average bar move is exactly 1. */
const CHOP = Array.from({ length: 20 }, (_, i) => 100 + (i % 2));

function timing(closes: number[], direction: TradeDirection) {
  const all = candles(closes);
  return assessEntryTiming({
    indicatorCandles: all,
    currentSessionCandles: all,
    timeframeMinutes: 3,
    direction,
  });
}

describe('assessEntryTiming', () => {
  it('flags a CALL after price already ran 3+ average bars in 30 minutes', () => {
    // last 10 bars climb +0.5 each => +5 vs the close 10 bars earlier
    const closes = [
      ...CHOP,
      ...Array.from({ length: 10 }, (_, i) => 101 + (i + 1) * 0.5),
    ];
    const result = timing(closes, TradeDirection.CALL);
    expect(result.late).toBe(true);
    expect(result.description).toMatch(
      /^price already moved [\d.]+ average bars in the CALL direction over the last 30 minutes$/,
    );
    expect(result.runUpInAverageBars).toBeGreaterThanOrEqual(3);
  });

  it('does not flag a CALL early in the move', () => {
    const closes = [...CHOP, 101.5, 102];
    const result = timing(closes, TradeDirection.CALL);
    expect(result.late).toBe(false);
    expect(result.description).toBeNull();
  });

  it('measures in the trade direction: a rally is not late for a PUT', () => {
    const closes = [
      ...CHOP,
      ...Array.from({ length: 10 }, (_, i) => 101 + (i + 1) * 0.5),
    ];
    const result = timing(closes, TradeDirection.PUT);
    expect(result.late).toBe(false);
    expect(result.runUpInAverageBars).toBeLessThan(0);
  });

  it('flags a PUT after a sharp drop', () => {
    const closes = [
      ...CHOP,
      ...Array.from({ length: 10 }, (_, i) => 100 - (i + 1) * 0.5),
    ];
    expect(timing(closes, TradeDirection.PUT).late).toBe(true);
  });

  it('ignores the overnight gap when sizing an average bar', () => {
    const yesterday = candles(CHOP, START - 24 * 60 * 60_000);
    const today = candles([110, 110.5, 111], START);
    const result = assessEntryTiming({
      indicatorCandles: [...yesterday, ...today],
      currentSessionCandles: today,
      timeframeMinutes: 3,
      direction: TradeDirection.CALL,
    });
    // the 10-point gap is skipped, so the average bar stays near 1
    expect(result.averageBarMove).toBeLessThan(1.1);
  });

  it('stays silent without a direction or enough history', () => {
    expect(timing([...CHOP, 105], TradeDirection.NONE).late).toBe(false);
    expect(
      timing([100, 101, 102], TradeDirection.CALL).averageBarMove,
    ).toBeNull();
  });

  it('honours a custom threshold, and 0 turns the guard off', () => {
    const closes = [...CHOP, 101.5, 102, 102.5, 103];
    const all = candles(closes);
    const run = (lateRunUpAverageBars: number) =>
      assessEntryTiming({
        indicatorCandles: all,
        currentSessionCandles: all,
        timeframeMinutes: 3,
        direction: TradeDirection.CALL,
        lateRunUpAverageBars,
      });
    expect(run(2).late).toBe(true);
    expect(run(6).late).toBe(false);
    expect(run(0).late).toBe(false);
    expect(run(0).runUpInAverageBars).toBeNull();
  });
});
