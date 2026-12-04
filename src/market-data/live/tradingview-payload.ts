import { BadRequestException } from '@nestjs/common';
import type { MarketCandle } from '../interfaces/market-candle.interface.js';

/** Most bars one alert message may carry (TradingView caps messages at 4 KB). */
export const MAX_BARS_PER_MESSAGE = 100;
/** Allowance for the sender's clock running slightly ahead of ours. */
const CLOCK_SKEW_MS = 5_000;
const SYMBOL_PATTERN = /^[A-Z][A-Z0-9.-]{0,9}$/;

export interface TradingViewCandles {
  symbol: string;
  candles: MarketCandle[];
  /** Bars dropped as malformed, misaligned or not yet closed. */
  ignored: number;
}

/**
 * Validates the JSON sent by the "Kazeem live feed" TradingView alert:
 *
 *   { "secret": "...", "symbol": "QQQ", "timeframe": 3,
 *     "bars": [[openTimeMs, open, high, low, close, volume], ...] }
 *
 * Only completed candles of the engine's own timeframe are accepted, so a
 * chart left on the wrong interval is rejected instead of silently mixing
 * 1-minute bars into a 3-minute series.
 */
export function parseTradingViewPayload(
  body: unknown,
  options: { timeframeMinutes: number; now: Date },
): TradingViewCandles {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestException('Expected a JSON object.');
  }
  const payload = body as Record<string, unknown>;

  const symbol =
    typeof payload.symbol === 'string'
      ? payload.symbol.trim().toUpperCase()
      : '';
  if (!SYMBOL_PATTERN.test(symbol)) {
    throw new BadRequestException('symbol must be a valid ticker.');
  }

  const timeframe = Number(payload.timeframe);
  if (timeframe !== options.timeframeMinutes) {
    throw new BadRequestException(
      `timeframe must be ${options.timeframeMinutes} (minutes): set the chart to ${options.timeframeMinutes}-minute candles.`,
    );
  }

  const bars = payload.bars;
  if (!Array.isArray(bars) || bars.length === 0) {
    throw new BadRequestException('bars must be a non-empty array.');
  }
  if (bars.length > MAX_BARS_PER_MESSAGE) {
    throw new BadRequestException(
      `bars may hold at most ${MAX_BARS_PER_MESSAGE} candles.`,
    );
  }

  const timeframeMs = timeframe * 60_000;
  const latestAllowedClose = options.now.getTime() + CLOCK_SKEW_MS;
  const candles: MarketCandle[] = [];
  for (const bar of bars) {
    const candle = toCandle(bar);
    if (
      candle !== undefined &&
      candle.timestamp.getTime() % timeframeMs === 0 &&
      candle.timestamp.getTime() + timeframeMs <= latestAllowedClose
    ) {
      candles.push(candle);
    }
  }

  return { symbol, candles, ignored: bars.length - candles.length };
}

function toCandle(bar: unknown): MarketCandle | undefined {
  if (!Array.isArray(bar) || bar.length !== 6) return undefined;
  const values = bar as unknown[];
  if (
    !values.every(
      (value) => typeof value === 'number' && Number.isFinite(value),
    )
  ) {
    return undefined;
  }
  const [time, open, high, low, close, volume] = values as number[];
  if (!Number.isInteger(time) || time <= 0) return undefined;
  if (open <= 0 || high <= 0 || low <= 0 || close <= 0 || volume < 0) {
    return undefined;
  }
  if (high < low || high < open || high < close || low > open || low > close) {
    return undefined;
  }
  return { timestamp: new Date(time), open, high, low, close, volume };
}
