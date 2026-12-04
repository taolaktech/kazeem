import {
  candleSeries,
  easternInstant,
} from '../../../test/factories/session-candles.js';
import {
  mergeLiveCandles,
  MIN_OVERLAP_FOR_VOLUME_SCALE,
} from './merge-live-candles.js';

const YESTERDAY_OPEN = easternInstant(2026, 8, 27, 9, 30);
const TODAY_OPEN = easternInstant(2026, 8, 28, 9, 30);

describe('mergeLiveCandles', () => {
  it('returns the provider history untouched when there is no live feed', () => {
    const provider = candleSeries(YESTERDAY_OPEN, 10);
    const merged = mergeLiveCandles(provider, []);
    expect(merged.candles).toEqual(provider);
    expect(merged.liveTimestamps.size).toBe(0);
    expect(merged.volumeScale).toBeNull();
  });

  it('appends only the live candles newer than the provider history', () => {
    const provider = candleSeries(YESTERDAY_OPEN, 130);
    const liveToday = candleSeries(TODAY_OPEN, 4, { startPrice: 105 });
    const merged = mergeLiveCandles(provider, liveToday);

    expect(merged.candles).toHaveLength(134);
    expect(merged.candles.at(-1)?.timestamp).toEqual(
      liveToday.at(-1)?.timestamp,
    );
    expect([...merged.liveTimestamps]).toEqual(
      liveToday.map((candle) => candle.timestamp.getTime()),
    );
  });

  it('keeps the provider candle where both feeds have one', () => {
    const provider = candleSeries(YESTERDAY_OPEN, 30, { startPrice: 100 });
    const liveSameBars = candleSeries(YESTERDAY_OPEN, 30, { startPrice: 999 });
    const merged = mergeLiveCandles(provider, liveSameBars);
    expect(merged.candles).toEqual(provider);
    expect(merged.liveTimestamps.size).toBe(0);
  });

  it('rescales live volume by the ratio seen on overlapping candles', () => {
    const provider = candleSeries(YESTERDAY_OPEN, 130, { volume: 1_000_000 });
    const live = [
      // Yesterday through the live feed: one venue, a tenth of the tape.
      ...candleSeries(YESTERDAY_OPEN, 130, { volume: 100_000 }),
      ...candleSeries(TODAY_OPEN, 3, { volume: 150_000 }),
    ];
    const merged = mergeLiveCandles(provider, live);

    expect(merged.volumeScale).toBeCloseTo(10);
    expect(merged.candles.slice(-3).map((candle) => candle.volume)).toEqual([
      1_500_000, 1_500_000, 1_500_000,
    ]);
  });

  it('leaves live volume alone until enough candles overlap', () => {
    const provider = candleSeries(YESTERDAY_OPEN, 130, { volume: 1_000_000 });
    const overlap = MIN_OVERLAP_FOR_VOLUME_SCALE - 1;
    const live = [
      ...candleSeries(YESTERDAY_OPEN, overlap, { volume: 100_000 }),
      ...candleSeries(TODAY_OPEN, 2, { volume: 150_000 }),
    ];
    const merged = mergeLiveCandles(provider, live);

    expect(merged.volumeScale).toBeNull();
    expect(merged.candles.at(-1)?.volume).toBe(150_000);
  });

  it('ignores an implausible volume ratio', () => {
    const provider = candleSeries(YESTERDAY_OPEN, 130, { volume: 1_000_000 });
    const live = [
      ...candleSeries(YESTERDAY_OPEN, 130, { volume: 1 }),
      ...candleSeries(TODAY_OPEN, 1, { volume: 5 }),
    ];
    expect(mergeLiveCandles(provider, live).volumeScale).toBeNull();
  });

  it('uses the live candles alone when the provider has nothing', () => {
    const live = candleSeries(TODAY_OPEN, 5);
    const merged = mergeLiveCandles([], live);
    expect(merged.candles).toEqual(live);
    expect(merged.liveTimestamps.size).toBe(5);
  });
});
