import { ConfigService } from '@nestjs/config';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  candleSeries,
  easternInstant,
} from '../../../test/factories/session-candles.js';
import type { LiveFeedConfig } from '../market-data.config.js';
import {
  LIVE_CANDLE_RETENTION_DAYS,
  LiveCandleStore,
} from './live-candle.store.js';

const OPEN = easternInstant(2026, 8, 28, 9, 30);
const NOW = easternInstant(2026, 8, 28, 10, 0);

function storeWith(storeFile: string | null): LiveCandleStore {
  const config: LiveFeedConfig = {
    webhookSecret: 'a-long-enough-secret',
    storeFile,
    providerCacheSeconds: 600,
  };
  const store = new LiveCandleStore({
    get: () => config,
  } as unknown as ConfigService);
  store.onModuleInit();
  return store;
}

describe('LiveCandleStore', () => {
  it('returns stored candles oldest to newest, per symbol and timeframe', () => {
    const store = storeWith(null);
    const candles = candleSeries(OPEN, 3);
    store.add('qqq', 3, [candles[2], candles[0], candles[1]], NOW);
    store.add('IWM', 3, candleSeries(OPEN, 1), NOW);

    expect(store.get('QQQ', 3)).toEqual(candles);
    expect(store.get('QQQ', 5)).toEqual([]);
    expect(store.get('IWM', 3)).toHaveLength(1);
  });

  it('counts only new or changed candles, so resends are cheap', () => {
    const store = storeWith(null);
    const candles = candleSeries(OPEN, 3);
    expect(store.add('QQQ', 3, candles, NOW)).toBe(3);
    expect(store.add('QQQ', 3, candles, NOW)).toBe(0);

    const revised = { ...candles[2], close: candles[2].close + 0.01 };
    expect(store.add('QQQ', 3, [revised], NOW)).toBe(1);
    expect(store.get('QQQ', 3).at(-1)?.close).toBe(revised.close);
  });

  it('drops candles older than the retention window', () => {
    const store = storeWith(null);
    const old = candleSeries(
      new Date(
        NOW.getTime() - (LIVE_CANDLE_RETENTION_DAYS + 1) * 24 * 60 * 60 * 1000,
      ),
      2,
    );
    expect(store.add('QQQ', 3, old, NOW)).toBe(0);
    expect(store.get('QQQ', 3)).toEqual([]);
    expect(store.status()).toEqual([]);
  });

  it('reports the newest candle close per series', () => {
    const store = storeWith(null);
    store.add('QQQ', 3, candleSeries(OPEN, 4), NOW);
    expect(store.status()).toEqual([
      {
        symbol: 'QQQ',
        timeframeMinutes: 3,
        candleCount: 4,
        latestCandleClose: easternInstant(2026, 8, 28, 9, 42),
      },
    ]);
  });

  describe('with a store file', () => {
    let directory: string;
    beforeEach(() => {
      directory = mkdtempSync(join(tmpdir(), 'kazeem-live-'));
    });
    afterEach(() => {
      rmSync(directory, { recursive: true, force: true });
    });

    it('restores candles after a restart', () => {
      const file = join(directory, 'nested', 'live.json');
      const candles = candleSeries(OPEN, 5);
      storeWith(file).add('QQQ', 3, candles, NOW);

      expect(storeWith(file).get('QQQ', 3)).toEqual(candles);
      expect(JSON.parse(readFileSync(file, 'utf8')).version).toBe(1);
    });

    it('starts empty when the file is unreadable', () => {
      const file = join(directory, 'live.json');
      writeFileSync(file, '{not json');
      expect(storeWith(file).get('QQQ', 3)).toEqual([]);
    });
  });
});
