import { BadRequestException } from '@nestjs/common';
import { easternInstant } from '../../../test/factories/session-candles.js';
import {
  MAX_BARS_PER_MESSAGE,
  parseTradingViewPayload,
} from './tradingview-payload.js';

const NOW = easternInstant(2026, 8, 28, 10, 6);
const options = { timeframeMinutes: 3, now: NOW };
const openAt = (hour: number, minute: number) =>
  easternInstant(2026, 8, 28, hour, minute).getTime();
const bar = (time: number, close = 100.5) => [
  time,
  100,
  101,
  99.5,
  close,
  1200,
];

function payload(overrides: Record<string, unknown> = {}) {
  return {
    secret: 'ignored-here',
    symbol: 'qqq',
    timeframe: 3,
    bars: [bar(openAt(10, 0)), bar(openAt(10, 3))],
    ...overrides,
  };
}

describe('parseTradingViewPayload', () => {
  it('accepts completed candles and uppercases the symbol', () => {
    const parsed = parseTradingViewPayload(payload(), options);
    expect(parsed.symbol).toBe('QQQ');
    expect(parsed.ignored).toBe(0);
    expect(parsed.candles).toEqual([
      {
        timestamp: new Date(openAt(10, 0)),
        open: 100,
        high: 101,
        low: 99.5,
        close: 100.5,
        volume: 1200,
      },
      expect.objectContaining({ timestamp: new Date(openAt(10, 3)) }),
    ]);
  });

  it('accepts the timeframe as a string, as TradingView may send it', () => {
    const parsed = parseTradingViewPayload(
      payload({ timeframe: '3' }),
      options,
    );
    expect(parsed.candles).toHaveLength(2);
  });

  it('rejects candles of another timeframe outright', () => {
    expect(() =>
      parseTradingViewPayload(payload({ timeframe: 1 }), options),
    ).toThrow(/timeframe must be 3/);
  });

  it('drops the candle that is still forming', () => {
    const parsed = parseTradingViewPayload(
      payload({ bars: [bar(openAt(10, 3)), bar(openAt(10, 6))] }),
      options,
    );
    expect(parsed.candles.map((candle) => candle.timestamp.getTime())).toEqual([
      openAt(10, 3),
    ]);
    expect(parsed.ignored).toBe(1);
  });

  it('accepts a candle whose close is a few seconds ahead of our clock', () => {
    const parsed = parseTradingViewPayload(
      payload({ bars: [bar(openAt(10, 3))] }),
      { timeframeMinutes: 3, now: new Date(NOW.getTime() - 3_000) },
    );
    expect(parsed.candles).toHaveLength(1);
  });

  it('drops malformed and misaligned candles without failing the batch', () => {
    const parsed = parseTradingViewPayload(
      payload({
        bars: [
          bar(openAt(10, 0)),
          bar(openAt(10, 1)), // not on a 3-minute boundary
          [openAt(9, 57), 100, 99, 101, 100, 10], // high below low
          [openAt(9, 54), 100, 101, 99, 100], // too short
          [openAt(9, 51), 100, 101, 99, '100', 10], // not numeric
          [openAt(9, 48), 100, 101, 99, 100, -1], // negative volume
          'nope',
        ],
      }),
      options,
    );
    expect(parsed.candles).toHaveLength(1);
    expect(parsed.ignored).toBe(6);
  });

  it.each([
    ['a non-object body', 'text'],
    ['an array body', []],
    ['a missing symbol', payload({ symbol: undefined })],
    ['an invalid symbol', payload({ symbol: 'QQ Q$' })],
    ['missing bars', payload({ bars: undefined })],
    ['empty bars', payload({ bars: [] })],
    [
      'too many bars',
      payload({
        bars: Array.from({ length: MAX_BARS_PER_MESSAGE + 1 }, () =>
          bar(openAt(10, 0)),
        ),
      }),
    ],
  ])('rejects %s', (_label, body) => {
    expect(() => parseTradingViewPayload(body, options)).toThrow(
      BadRequestException,
    );
  });
});
