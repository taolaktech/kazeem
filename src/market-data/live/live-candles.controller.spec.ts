import {
  BadRequestException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  LIVE_FEED_CONFIG_KEY,
  MARKET_SESSION_CONFIG_KEY,
  type LiveFeedConfig,
} from '../market-data.config.js';
import { LiveCandleStore } from './live-candle.store.js';
import { LiveCandlesController } from './live-candles.controller.js';

const SECRET = 'correct-horse-battery';

function build(webhookSecret: string) {
  const liveFeed: LiveFeedConfig = {
    webhookSecret,
    storeFile: null,
    providerCacheSeconds: 600,
  };
  const configService = {
    get: () => liveFeed,
    getOrThrow: (key: string) => {
      if (key === LIVE_FEED_CONFIG_KEY) return liveFeed;
      if (key === MARKET_SESSION_CONFIG_KEY) {
        return { primaryTimeframeMinutes: 3 };
      }
      throw new Error(`Unexpected config key ${key}`);
    },
  } as unknown as ConfigService;
  const store = new LiveCandleStore(configService);
  return { store, controller: new LiveCandlesController(store, configService) };
}

/** A candle that closed on the last 3-minute boundary before now. */
function lastClosedBar(): number[] {
  const timeframeMs = 3 * 60_000;
  const open = Math.floor(Date.now() / timeframeMs) * timeframeMs - timeframeMs;
  return [open, 100, 101, 99.5, 100.5, 1200];
}

describe('LiveCandlesController', () => {
  it('stores candles sent with the right secret', () => {
    const { controller, store } = build(SECRET);
    const result = controller.ingest({
      secret: SECRET,
      symbol: 'qqq',
      timeframe: 3,
      bars: [lastClosedBar()],
    });

    expect(result).toEqual({
      symbol: 'QQQ',
      received: 1,
      stored: 1,
      ignored: 0,
    });
    expect(store.get('QQQ', 3)).toHaveLength(1);
    expect(controller.status()).toMatchObject({
      enabled: true,
      series: [{ symbol: 'QQQ', candleCount: 1 }],
    });
  });

  it.each([
    ['a wrong secret', { secret: 'wrong-secret-value-1', symbol: 'QQQ' }],
    ['no secret', { symbol: 'QQQ' }],
    ['a non-string secret', { secret: 12345 }],
    ['a non-object body', 'text'],
  ])('rejects %s before reading the candles', (_label, body) => {
    const { controller, store } = build(SECRET);
    expect(() => controller.ingest(body)).toThrow(UnauthorizedException);
    expect(store.status()).toEqual([]);
  });

  it('validates the payload once the secret matches', () => {
    const { controller } = build(SECRET);
    expect(() =>
      controller.ingest({ secret: SECRET, symbol: 'QQQ', timeframe: 1 }),
    ).toThrow(BadRequestException);
  });

  it('answers 404 when no secret is configured, even to an empty secret', () => {
    const { controller } = build('');
    expect(() =>
      controller.ingest({
        secret: '',
        symbol: 'QQQ',
        timeframe: 3,
        bars: [lastClosedBar()],
      }),
    ).toThrow(NotFoundException);
    expect(controller.status()).toEqual({ enabled: false, series: [] });
  });
});
