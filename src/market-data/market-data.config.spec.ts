import { afterEach, describe, expect, it } from 'vitest';
import { liveFeedConfig } from './market-data.config.js';

describe('liveFeedConfig', () => {
  const keys = [
    'TRADINGVIEW_WEBHOOK_SECRET',
    'LIVE_CANDLES_FILE',
    'PROVIDER_HISTORY_CACHE_SECONDS',
  ] as const;
  const original = Object.fromEntries(
    keys.map((key) => [key, process.env[key]]),
  );

  afterEach(() => {
    for (const key of keys) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  });

  it('leaves the webhook disabled and candles in memory by default', () => {
    for (const key of keys) delete process.env[key];
    expect(liveFeedConfig()).toEqual({
      webhookSecret: '',
      storeFile: null,
      providerCacheSeconds: 600,
    });
  });

  it('reads the secret, the store file and the cache window', () => {
    process.env.TRADINGVIEW_WEBHOOK_SECRET = '  sixteen-chars-ok  ';
    process.env.LIVE_CANDLES_FILE = './data/live.json';
    process.env.PROVIDER_HISTORY_CACHE_SECONDS = '120';
    expect(liveFeedConfig()).toEqual({
      webhookSecret: 'sixteen-chars-ok',
      storeFile: './data/live.json',
      providerCacheSeconds: 120,
    });
  });

  it('refuses a secret short enough to guess', () => {
    process.env.TRADINGVIEW_WEBHOOK_SECRET = 'short';
    expect(() => liveFeedConfig()).toThrow(/at least 16 characters/);
  });
});
