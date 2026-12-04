import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import type { MarketCandle } from '../src/market-data/interfaces/market-candle.interface.js';
import { candleSeries, easternInstant } from './factories/session-candles.js';

/**
 * The whole wire, with only the outside world replaced: an end-of-day data
 * plan (history stops at yesterday, no option chain, no VIX) plus candles
 * pushed through the TradingView webhook.
 */
const SECRET = 'e2e-secret-of-sufficient-length';
/** Friday 2026-08-28, five seconds after the 10:27 candle closed. */
const NOW = new Date(easternInstant(2026, 8, 28, 10, 30).getTime() + 5_000);

const yesterday = candleSeries(easternInstant(2026, 8, 27, 9, 30), 130, {
  startPrice: 600,
  step: 0.02,
  volume: 900_000,
});
const today = candleSeries(easternInstant(2026, 8, 28, 9, 30), 20, {
  startPrice: 603,
  step: 0.15,
  volume: 80_000,
});
const toBar = (candle: MarketCandle) => [
  candle.timestamp.getTime(),
  candle.open,
  candle.high,
  candle.low,
  candle.close,
  candle.volume,
];

function json(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

describe('Live feed (e2e)', () => {
  let app: INestApplication<App>;
  const environment = { ...process.env };

  beforeAll(async () => {
    process.env.MASSIVE_API_KEY = 'e2e-key';
    process.env.TRADINGVIEW_WEBHOOK_SECRET = SECRET;
    process.env.OPTION_CHAIN_REQUIRED = 'false';
    delete process.env.LIVE_CANDLES_FILE;

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        // Stock candle history is the one thing an end-of-day plan serves.
        if (/\/v2\/aggs\/ticker\/(QQQ|IWM)\/range\/3\/minute\//.test(url)) {
          return json({
            status: 'OK',
            results: yesterday.map((candle) => ({
              t: candle.timestamp.getTime(),
              o: candle.open,
              h: candle.high,
              l: candle.low,
              c: candle.close,
              v: candle.volume,
            })),
          });
        }
        return json({ status: 'NOT_AUTHORIZED' }, 403);
      }),
    );

    const { AppModule } = await import('../src/app.module.js');
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    process.env = environment;
  });

  const webhook = (body: object) =>
    request(app.getHttpServer())
      .post('/market-data/live-candles/tradingview')
      .send(body);

  it('refuses candles sent with the wrong secret', async () => {
    await webhook({
      secret: 'not-the-right-secret',
      symbol: 'QQQ',
      timeframe: 3,
      bars: today.map(toBar),
    }).expect(401);
  });

  it('without live candles the decision is a day behind and held', async () => {
    const { body } = await request(app.getHttpServer())
      .get('/trade-decision/IWM?maxBudget=120')
      .expect(200);

    expect(body.marketContext.sessionDate).toBe('2026-08-27');
    expect(body.marketContext.liveFeedCandleCount).toBe(0);
    expect(body.decision).not.toBe('TRADE');
  });

  it('accepts the candles and decides on today, up to the last closed bar', async () => {
    const accepted = await webhook({
      secret: SECRET,
      symbol: 'QQQ',
      timeframe: 3,
      bars: today.map(toBar),
    }).expect(200);
    expect(accepted.body).toEqual({
      symbol: 'QQQ',
      received: 20,
      stored: 20,
      ignored: 0,
    });

    const status = await request(app.getHttpServer())
      .get('/market-data/live-candles/status')
      .expect(200);
    expect(status.body).toEqual({
      enabled: true,
      series: [
        {
          symbol: 'QQQ',
          timeframeMinutes: 3,
          candleCount: 20,
          latestCandleClose: easternInstant(2026, 8, 28, 10, 30).toISOString(),
        },
      ],
    });

    const { body } = await request(app.getHttpServer())
      .get('/trade-decision/QQQ?maxBudget=120')
      .expect(200);

    expect(body.marketContext.sessionDate).toBe('2026-08-28');
    expect(body.marketContext.liveFeedCandleCount).toBe(20);
    expect(body.marketContext.marketDataAgeMinutes).toBeLessThan(1);
    expect(body.marketContext.currentPrice).toBeCloseTo(today[19].close, 2);
    expect(body.tradeEvaluationAllowed).toBe(true);
    const blockers = (body.hardBlockers as string[]).join(' | ');
    expect(blockers).not.toMatch(/stale/i);
    expect(blockers).not.toMatch(/Option chain provider/);
    expect(body.missingIntelligence).toContain(
      'Option chain provider unavailable',
    );
  });
});
