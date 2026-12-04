import type { MarketCandle } from '../interfaces/market-candle.interface.js';

/** Overlapping candles needed before the two feeds' volumes are compared. */
export const MIN_OVERLAP_FOR_VOLUME_SCALE = 20;
/** A ratio outside this band means the feeds disagree, not that one is partial. */
const VOLUME_SCALE_BOUNDS = { min: 0.2, max: 200 };

export interface MergedCandles {
  /** Provider history followed by the live candles it does not have yet. */
  candles: MarketCandle[];
  /** Open times of the candles that came from the live feed. */
  liveTimestamps: ReadonlySet<number>;
  /**
   * Factor applied to live-feed volume so it is comparable with the provider's
   * consolidated volume; null when the feeds have not overlapped enough yet.
   */
  volumeScale: number | null;
}

/**
 * Appends live candles newer than the provider's last candle. The provider
 * stays authoritative wherever it has data: only the missing tail is filled.
 *
 * A real-time feed usually reports one venue's volume while the provider
 * reports the consolidated tape, so raw live volume would read as a collapse
 * in relative volume. Where the two feeds cover the same candles, their volume
 * ratio rescales the live tail.
 */
export function mergeLiveCandles(
  provider: readonly MarketCandle[],
  live: readonly MarketCandle[],
): MergedCandles {
  if (live.length === 0) {
    return {
      candles: [...provider],
      liveTimestamps: new Set(),
      volumeScale: null,
    };
  }

  const providerByTime = new Map(
    provider.map((candle) => [candle.timestamp.getTime(), candle]),
  );
  const lastProviderTime =
    provider.length > 0
      ? provider[provider.length - 1].timestamp.getTime()
      : Number.NEGATIVE_INFINITY;

  let overlap = 0;
  let providerVolume = 0;
  let liveVolume = 0;
  for (const candle of live) {
    const match = providerByTime.get(candle.timestamp.getTime());
    if (match === undefined || match.volume <= 0 || candle.volume <= 0) {
      continue;
    }
    overlap += 1;
    providerVolume += match.volume;
    liveVolume += candle.volume;
  }
  const ratio = liveVolume > 0 ? providerVolume / liveVolume : Number.NaN;
  const volumeScale =
    overlap >= MIN_OVERLAP_FOR_VOLUME_SCALE &&
    ratio >= VOLUME_SCALE_BOUNDS.min &&
    ratio <= VOLUME_SCALE_BOUNDS.max
      ? ratio
      : null;

  const tail = live
    .filter((candle) => candle.timestamp.getTime() > lastProviderTime)
    .sort((left, right) => left.timestamp.getTime() - right.timestamp.getTime())
    .map((candle) =>
      volumeScale === null
        ? candle
        : { ...candle, volume: Math.round(candle.volume * volumeScale) },
    );

  return {
    candles: [...provider, ...tail],
    liveTimestamps: new Set(tail.map((candle) => candle.timestamp.getTime())),
    volumeScale,
  };
}
