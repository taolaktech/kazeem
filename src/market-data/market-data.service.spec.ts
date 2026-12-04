import { ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { HttpException, NotFoundException } from '@nestjs/common';
import { LiveCandleStore } from './live/live-candle.store.js';
import {
  MARKET_SESSION_CONFIG_KEY,
  MASSIVE_CONFIG_KEY,
  type MarketSessionConfig,
  type MassiveConfig,
} from './market-data.config.js';
import { MarketDataService } from './market-data.service.js';
import { MassiveHttpClient } from './massive-http.client.js';
import { MassiveService } from './massive.service.js';
import type { MassiveAggregate } from './massive.types.js';
import type { MarketCandle } from './interfaces/market-candle.interface.js';
import {
  candleSeries,
  easternInstant,
} from '../../test/factories/session-candles.js';

const config: MassiveConfig = {
  apiKey: 'test-key',
  restBaseUrl: 'https://api.massive.com',
  requestTimeoutMs: 1_000,
  maxPages: 3,
  regularHoursOnly: false,
};

const sessionConfig: MarketSessionConfig = {
  primaryTimeframeMinutes: 3,
  maxIndicatorCandles: 80,
  openingSettlementMinutes: 15,
};

/** 2026-08-28 (Friday) 14:00 UTC = 10:00 ET, inside the regular session. */
const BASE_TIMESTAMP = Date.UTC(2026, 7, 28, 14, 0);

function aggregate(
  minuteOffset: number,
  overrides: Partial<MassiveAggregate> = {},
): MassiveAggregate {
  return {
    t: BASE_TIMESTAMP + minuteOffset * 60_000,
    o: 100,
    h: 101,
    l: 99,
    c: 100.5,
    v: 1_000,
    ...overrides,
  };
}

function toAggregate(candle: MarketCandle): MassiveAggregate {
  return {
    t: candle.timestamp.getTime(),
    o: candle.open,
    h: candle.high,
    l: candle.low,
    c: candle.close,
    v: candle.volume,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

describe('MarketDataService', () => {
  let service: MarketDataService;
  let liveCandles: LiveCandleStore;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        MassiveHttpClient,
        MassiveService,
        LiveCandleStore,
        MarketDataService,
        {
          provide: ConfigService,
          useValue: {
            // Live feed config absent: in-memory store, default cache window.
            get: () => undefined,
            getOrThrow: (key: string) => {
              if (key === MASSIVE_CONFIG_KEY) {
                return config;
              }
              if (key === MARKET_SESSION_CONFIG_KEY) {
                return sessionConfig;
              }
              throw new Error(`Unexpected config key ${key}`);
            },
          },
        },
      ],
    }).compile();

    service = moduleRef.get(MarketDataService);
    liveCandles = moduleRef.get(LiveCandleStore);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns normalized candles for a valid symbol and uppercases it', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ status: 'OK', results: [aggregate(0), aggregate(1)] }),
    );

    const candles = await service.getRecentCandles('spy', 500);

    expect(candles).toHaveLength(2);
    expect(candles[0]).toEqual({
      timestamp: new Date(BASE_TIMESTAMP),
      open: 100,
      high: 101,
      low: 99,
      close: 100.5,
      volume: 1_000,
    });
    const requestedUrl = String(fetchMock.mock.calls[0][0]);
    expect(requestedUrl).toContain('/v2/aggs/ticker/SPY/range/3/minute/');
  });

  it('sorts candles oldest to newest', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ results: [aggregate(5), aggregate(1), aggregate(3)] }),
    );

    const candles = await service.getRecentCandles('SPY');

    expect(candles.map((candle) => candle.timestamp.getTime())).toEqual([
      BASE_TIMESTAMP + 60_000,
      BASE_TIMESTAMP + 3 * 60_000,
      BASE_TIMESTAMP + 5 * 60_000,
    ]);
  });

  it('removes duplicate timestamps', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        results: [aggregate(0), aggregate(0, { c: 100.9 }), aggregate(1)],
      }),
    );

    const candles = await service.getRecentCandles('SPY');

    expect(candles).toHaveLength(2);
    expect(candles[0].close).toBe(100.9);
  });

  it('rejects invalid candles', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        results: [
          aggregate(0),
          aggregate(1, { c: Number.NaN }),
          aggregate(2, { h: Number.POSITIVE_INFINITY }),
          aggregate(3, { o: -5 }),
          aggregate(4, { h: 90 }),
          aggregate(5, { l: 105 }),
          aggregate(6, { v: -1 }),
          { t: 'nope' },
        ],
      }),
    );

    const candles = await service.getRecentCandles('SPY');

    expect(candles).toHaveLength(1);
    expect(candles[0].timestamp.getTime()).toBe(BASE_TIMESTAMP);
  });

  it('takes only the most recent requested count', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        results: Array.from({ length: 10 }, (_, index) => aggregate(index)),
      }),
    );

    const candles = await service.getRecentCandles('SPY', 60);

    expect(candles).toHaveLength(10);
    expect(candles.at(-1)?.timestamp.getTime()).toBe(
      BASE_TIMESTAMP + 9 * 60_000,
    );
  });

  it('follows next_url pagination up to the configured page limit', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          results: [aggregate(0)],
          next_url: 'https://api.massive.com/v2/aggs/next',
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ results: [aggregate(1)] }));

    const candles = await service.getRecentCandles('SPY');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(candles).toHaveLength(2);
  });

  it('throws 404 when the provider returns no usable data', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 'OK', results: [] }));

    await expect(service.getRecentCandles('INVALID')).rejects.toThrow(
      NotFoundException,
    );
    await expect(service.getRecentCandles('INVALID')).rejects.toThrow(
      'No market data found for symbol INVALID',
    );
  });

  it.each([
    [401, 503],
    [403, 503],
    [429, 429],
    [500, 502],
    [503, 502],
  ])('maps provider HTTP %i to %i', async (providerStatus, expected) => {
    fetchMock.mockResolvedValue(jsonResponse({}, providerStatus));

    await expect(service.getRecentCandles('SPY')).rejects.toMatchObject({
      status: expected,
    });
  });

  it('does not leak the API key in provider errors', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}, 401));

    const error = await service
      .getRecentCandles('SPY')
      .catch((caught: HttpException) => caught);

    expect(
      JSON.stringify((error as HttpException).getResponse()),
    ).not.toContain(config.apiKey);
  });

  it('surfaces network failures and timeouts as 503', async () => {
    fetchMock.mockRejectedValue(
      Object.assign(new Error('timed out'), { name: 'TimeoutError' }),
    );

    await expect(service.getRecentCandles('SPY')).rejects.toMatchObject({
      status: 503,
    });
  });

  it('rejects malformed provider payloads', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ results: 'not-an-array' }));

    await expect(service.getRecentCandles('SPY')).rejects.toMatchObject({
      status: 502,
    });
  });
  it('partitions a single provider request into a session snapshot', async () => {
    const premarket = candleSeries(easternInstant(2026, 8, 28, 8, 0), 4, {
      timeframeMinutes: 3,
      startPrice: 108,
    });
    const previous = candleSeries(easternInstant(2026, 8, 27, 9, 30), 130, {
      timeframeMinutes: 3,
      startPrice: 100,
      step: 0.02,
    });
    const current = candleSeries(easternInstant(2026, 8, 28, 9, 30), 5, {
      timeframeMinutes: 3,
      startPrice: 110,
    });

    fetchMock.mockResolvedValue(
      jsonResponse({
        status: 'OK',
        results: [...previous, ...premarket, ...current].map(toAggregate),
      }),
    );

    const snapshot = await service.getSessionSnapshot('spy', {
      now: easternInstant(2026, 8, 28, 9, 45),
    });

    expect(snapshot.symbol).toBe('SPY');
    expect(snapshot.context.timeframeMinutes).toBe(3);
    expect(snapshot.context.currentSessionCandleCount).toBe(5);
    expect(snapshot.context.premarketCandleCount).toBe(4);
    expect(snapshot.context.indicatorCandleCount).toBe(80);
    expect(snapshot.context.tradeEvaluationAllowed).toBe(true);
    expect(String(fetchMock.mock.calls[0][0])).toContain(
      '/v2/aggs/ticker/SPY/range/3/minute/',
    );
  });

  describe('with the live feed', () => {
    const previous = candleSeries(easternInstant(2026, 8, 27, 9, 30), 130, {
      timeframeMinutes: 3,
      startPrice: 100,
      step: 0.02,
      volume: 1_000_000,
    });
    const today = candleSeries(easternInstant(2026, 8, 28, 9, 30), 10, {
      timeframeMinutes: 3,
      startPrice: 110,
      volume: 100_000,
    });
    /** 10:00 ET: the tenth candle of the day closed at this instant. */
    const now = easternInstant(2026, 8, 28, 10, 0);
    const endOfDayHistory = () =>
      jsonResponse({ status: 'OK', results: previous.map(toAggregate) });

    it('builds today from live candles when the provider stops at yesterday', async () => {
      fetchMock.mockResolvedValue(endOfDayHistory());
      liveCandles.add('SPY', 3, today, now);

      const snapshot = await service.getSessionSnapshot('SPY', { now });

      expect(snapshot.context.sessionDate).toBe('2026-08-28');
      expect(snapshot.context.currentSessionCandleCount).toBe(10);
      expect(snapshot.context.liveFeedCandleCount).toBe(10);
      expect(snapshot.context.liveFeedVolumeCalibrated).toBe(false);
      expect(snapshot.context.tradeEvaluationAllowed).toBe(true);
      expect(snapshot.currentSessionCandles.at(-1)?.close).toBe(
        today.at(-1)?.close,
      );
      expect(snapshot.warnings.join(' ')).not.toMatch(/No candles/);
    });

    it('rescales live volume once the feeds overlap for a session', async () => {
      fetchMock.mockResolvedValue(endOfDayHistory());
      liveCandles.add(
        'SPY',
        3,
        [
          ...previous.map((candle) => ({ ...candle, volume: 50_000 })),
          ...today,
        ],
        now,
      );

      const snapshot = await service.getSessionSnapshot('SPY', { now });

      expect(snapshot.context.liveFeedVolumeCalibrated).toBe(true);
      // 1,000,000 consolidated against 50,000 on the live feed: a factor of 20.
      expect(snapshot.currentSessionCandles.at(-1)?.volume).toBe(2_000_000);
    });

    it('warns when the live feed started after the open', async () => {
      fetchMock.mockResolvedValue(endOfDayHistory());
      liveCandles.add('SPY', 3, today.slice(6), now);

      const snapshot = await service.getSessionSnapshot('SPY', { now });

      expect(snapshot.context.liveFeedCandleCount).toBe(4);
      expect(snapshot.warnings.join(' ')).toMatch(
        /live feed is missing 6 of today's candles/,
      );
    });

    it('does not warn about a complete live-fed session', async () => {
      fetchMock.mockResolvedValue(endOfDayHistory());
      liveCandles.add('SPY', 3, today, now);

      const snapshot = await service.getSessionSnapshot('SPY', { now });

      expect(snapshot.warnings.join(' ')).not.toMatch(/live feed is missing/);
    });

    it('does not count a candle that has not closed on our clock yet', async () => {
      fetchMock.mockResolvedValue(endOfDayHistory());
      liveCandles.add('SPY', 3, today, now);

      const snapshot = await service.getSessionSnapshot('SPY', {
        now: new Date(now.getTime() - 1_000),
      });

      expect(snapshot.context.currentSessionCandleCount).toBe(9);
    });

    it('reports no live candles for a symbol the feed does not cover', async () => {
      fetchMock.mockResolvedValue(endOfDayHistory());
      liveCandles.add('QQQ', 3, today, now);

      const snapshot = await service.getSessionSnapshot('SPY', { now });

      expect(snapshot.context.sessionDate).toBe('2026-08-27');
      expect(snapshot.context.liveFeedCandleCount).toBe(0);
      expect(snapshot.context.liveFeedVolumeCalibrated).toBeNull();
    });

    it('reuses provider history while the live feed is delivering', async () => {
      fetchMock.mockResolvedValue(endOfDayHistory());
      liveCandles.add('SPY', 3, today, now);

      await service.getSessionSnapshot('SPY', { now });
      await service.getSessionSnapshot('SPY', {
        now: new Date(now.getTime() + 60_000),
      });
      await service.getSessionSnapshot('SPY', {
        now: new Date(now.getTime() + 8 * 60_000),
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Past the 10-minute cache window the provider is asked again.
      liveCandles.add(
        'SPY',
        3,
        candleSeries(easternInstant(2026, 8, 28, 10, 0), 4, {
          timeframeMinutes: 3,
          startPrice: 111,
        }),
        new Date(now.getTime() + 12 * 60_000),
      );
      await service.getSessionSnapshot('SPY', {
        now: new Date(now.getTime() + 12 * 60_000),
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('asks the provider every time without a fresh live feed', async () => {
      fetchMock.mockResolvedValue(endOfDayHistory());

      await service.getSessionSnapshot('SPY', { now });
      await service.getSessionSnapshot('SPY', {
        now: new Date(now.getTime() + 60_000),
      });

      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('survives a provider rate limit on history it already has', async () => {
      fetchMock.mockResolvedValueOnce(endOfDayHistory());
      liveCandles.add('SPY', 3, today, now);
      await service.getSessionSnapshot('SPY', { now });

      const later = new Date(now.getTime() + 12 * 60_000);
      liveCandles.add(
        'SPY',
        3,
        candleSeries(easternInstant(2026, 8, 28, 10, 0), 4, {
          timeframeMinutes: 3,
          startPrice: 111,
        }),
        later,
      );
      fetchMock.mockResolvedValue(jsonResponse({}, 429));

      const snapshot = await service.getSessionSnapshot('SPY', { now: later });

      expect(snapshot.context.currentSessionCandleCount).toBe(14);
    });

    it('still fails when the provider is down and the live feed is stale', async () => {
      fetchMock.mockResolvedValueOnce(endOfDayHistory());
      liveCandles.add('SPY', 3, today, now);
      await service.getSessionSnapshot('SPY', { now });

      fetchMock.mockResolvedValue(jsonResponse({}, 429));

      await expect(
        service.getSessionSnapshot('SPY', {
          now: new Date(now.getTime() + 30 * 60_000),
        }),
      ).rejects.toMatchObject({ status: 429 });
    });
  });
});
