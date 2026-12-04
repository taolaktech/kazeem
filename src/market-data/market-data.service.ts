import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { filterRegularSession } from './candle-normalizer.js';
import type { MarketCandle } from './interfaces/market-candle.interface.js';
import { LiveCandleStore } from './live/live-candle.store.js';
import {
  mergeLiveCandles,
  type MergedCandles,
} from './live/merge-live-candles.js';
import {
  LIVE_FEED_CONFIG_KEY,
  MARKET_SESSION_CONFIG_KEY,
  MASSIVE_CONFIG_KEY,
  type LiveFeedConfig,
  type MarketSessionConfig,
  type MassiveConfig,
} from './market-data.config.js';
import { MassiveService } from './massive.service.js';
import type { MarketSessionSnapshot } from './session/session-context.interface.js';
import {
  candleCloseTime,
  isCompletedCandle,
  REGULAR_OPEN_MINUTE,
  toEastern,
} from './session/session-clock.js';
import { partitionSessionCandles } from './session/session-partition.js';

/** Fallback size of the indicator window when no caller override is given. */
export const DEFAULT_CANDLE_COUNT = 80;

/** Minutes in one US regular trading session (09:30–16:00 ET). */
const REGULAR_SESSION_MINUTES = 390;
/** Calendar days per trading week, used to absorb weekends. */
const CALENDAR_DAYS_PER_TRADING_WEEK = 7 / 5;
/** Extra calendar days requested to absorb market holidays and long weekends. */
const HOLIDAY_BUFFER_DAYS = 5;
const MIN_LOOKBACK_DAYS = 7;
const MAX_LOOKBACK_DAYS = 60;

const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;

/** The live feed counts as delivering while its newest candle is this recent. */
const LIVE_FEED_FRESH_CANDLES = 3;
/** Missing candles tolerated before a live-fed session is called incomplete. */
const LIVE_FEED_GAP_TOLERANCE = 2;
/** Oldest provider history still usable when the provider itself is failing. */
const MAX_FALLBACK_HISTORY_AGE_MS = 12 * 60 * 60 * 1000;

interface CachedHistory {
  fetchedAt: number;
  lookbackDays: number;
  candles: MarketCandle[];
}

export interface SessionSnapshotOptions {
  /** Evaluation instant; injectable so session behaviour is testable. */
  now?: Date;
  /** Overrides the configured maximum indicator history. */
  maxIndicatorCandles?: number;
}

/**
 * Provider-agnostic entry point for market data. Callers receive canonical
 * candles and never see provider-specific payloads.
 */
@Injectable()
export class MarketDataService {
  private readonly logger = new Logger(MarketDataService.name);
  private readonly config: MassiveConfig;
  private readonly sessionConfig: MarketSessionConfig;
  private readonly providerCacheMs: number;
  private readonly providerHistory = new Map<string, CachedHistory>();

  constructor(
    private readonly provider: MassiveService,
    private readonly liveCandles: LiveCandleStore,
    configService: ConfigService,
  ) {
    this.config = configService.getOrThrow<MassiveConfig>(MASSIVE_CONFIG_KEY);
    this.sessionConfig = configService.getOrThrow<MarketSessionConfig>(
      MARKET_SESSION_CONFIG_KEY,
    );
    this.providerCacheMs =
      (configService.get<LiveFeedConfig>(LIVE_FEED_CONFIG_KEY)
        ?.providerCacheSeconds ?? 600) * 1000;
  }

  get primaryTimeframeMinutes(): number {
    return this.sessionConfig.primaryTimeframeMinutes;
  }

  /**
   * Single provider request, partitioned into previous-session warm-up
   * history, completed current-session candles and premarket context. The
   * partition is what makes recent evidence distinguishable from history.
   */
  async getSessionSnapshot(
    symbol: string,
    options: SessionSnapshotOptions = {},
  ): Promise<MarketSessionSnapshot> {
    const normalizedSymbol = symbol.trim().toUpperCase();
    const now = options.now ?? new Date();
    const maxIndicatorCandles =
      options.maxIndicatorCandles ?? this.sessionConfig.maxIndicatorCandles;

    const merged = await this.fetch(
      normalizedSymbol,
      // Two sessions of warm-up plus the holiday buffer is enough for the
      // indicator window; the extended-hours bars come from the same request.
      this.lookbackDaysFor(maxIndicatorCandles * 2),
      now,
    );
    const { candles } = merged;
    if (candles.length === 0) {
      throw new NotFoundException(
        `No market data found for symbol ${normalizedSymbol}`,
      );
    }

    const snapshot = partitionSessionCandles(candles, {
      symbol: normalizedSymbol,
      now,
      timeframeMinutes: this.sessionConfig.primaryTimeframeMinutes,
      maxIndicatorCandles,
      openingSettlementMinutes: this.sessionConfig.openingSettlementMinutes,
      openingRangeMinutes: this.sessionConfig.openingRangeMinutes,
      openingRangeBreakoutTolerancePercent:
        this.sessionConfig.openingRangeBreakoutTolerancePercent,
    });

    // Reported as context rather than as a warning: warnings lower confidence,
    // and candles arriving from the live feed are the healthy case.
    const liveFeedCandleCount = snapshot.currentSessionCandles.filter(
      (candle) => merged.liveTimestamps.has(candle.timestamp.getTime()),
    ).length;
    snapshot.context.liveFeedCandleCount = liveFeedCandleCount;
    snapshot.context.liveFeedVolumeCalibrated =
      liveFeedCandleCount > 0 ? merged.volumeScale !== null : null;
    if (liveFeedCandleCount > 0) {
      // A feed that started mid-session leaves the open and the opening range
      // wrong, which is a real data-quality problem and so is a warning.
      const missing = missingSessionCandles(snapshot);
      if (missing > LIVE_FEED_GAP_TOLERANCE) {
        snapshot.warnings.push(
          `The live feed is missing ${missing} of today's candles; session levels such as the open and the opening range may be wrong.`,
        );
      }
    }

    this.logger.log(
      `${normalizedSymbol}: ${snapshot.context.marketSession}, ${snapshot.context.currentSessionCandleCount} current-session (${liveFeedCandleCount} from the live feed) and ${snapshot.context.previousSessionWarmupCandleCount} warm-up candle(s)`,
    );

    return snapshot;
  }

  /**
   * Returns up to `count` of the most recent completed regular-session candles
   * at the configured primary timeframe. The lookback window is expressed in
   * calendar days and deliberately over-requests, because weekends, holidays
   * and overnight gaps mean N calendar minutes never equal N trading candles.
   */
  async getRecentCandles(
    symbol: string,
    count: number = DEFAULT_CANDLE_COUNT,
  ): Promise<MarketCandle[]> {
    const normalizedSymbol = symbol.trim().toUpperCase();
    const lookbackDays = this.lookbackDaysFor(count);
    const { candles } = await this.fetch(
      normalizedSymbol,
      lookbackDays,
      new Date(),
    );

    const sessionCandles = this.config.regularHoursOnly
      ? filterRegularSession(candles)
      : candles;

    if (sessionCandles.length === 0) {
      throw new NotFoundException(
        `No market data found for symbol ${normalizedSymbol}`,
      );
    }

    const recent = sessionCandles.slice(-count);
    if (recent.length < count) {
      this.logger.warn(
        `Only ${recent.length} of the requested ${count} candle(s) were available for ${normalizedSymbol} over the last ${lookbackDays} calendar day(s)`,
      );
    }

    return recent;
  }

  /**
   * Latest traded price for `symbol`, taken from the close of the most recent
   * regular-session candle.
   */
  async getLatestPrice(symbol: string): Promise<number> {
    const [candle] = await this.getRecentCandles(symbol, 1);
    return candle.close;
  }

  /**
   * Provider history with the live feed's newer candles appended. Symbols the
   * live feed does not cover behave exactly as before.
   */
  private async fetch(
    symbol: string,
    lookbackDays: number,
    now: Date,
  ): Promise<MergedCandles> {
    const timeframe = this.sessionConfig.primaryTimeframeMinutes;
    const live = this.liveCandles
      .get(symbol, timeframe)
      // A candle the sender closed a moment early is not evidence yet.
      .filter((candle) => isCompletedCandle(candle, timeframe, now));
    const history = await this.providerHistoryFor(
      symbol,
      lookbackDays,
      now,
      this.liveFeedIsFresh(live, now),
    );
    return mergeLiveCandles(history, live);
  }

  /**
   * While the live feed supplies the recent candles, provider history only
   * has to be right up to the previous close, so it is reused for a few
   * minutes and survives a provider error. Without a fresh live feed every
   * call goes to the provider, as it always did.
   */
  private async providerHistoryFor(
    symbol: string,
    lookbackDays: number,
    now: Date,
    liveFeedFresh: boolean,
  ): Promise<MarketCandle[]> {
    const cached = this.providerHistory.get(symbol);
    const cacheAgeMs =
      cached === undefined
        ? Number.POSITIVE_INFINITY
        : now.getTime() - cached.fetchedAt;
    const usable =
      liveFeedFresh &&
      cached !== undefined &&
      cached.lookbackDays >= lookbackDays &&
      cacheAgeMs >= 0;
    if (usable && cacheAgeMs < this.providerCacheMs) {
      return cached.candles;
    }

    try {
      const candles = await this.provider.getHistoricalCandles(symbol, {
        multiplier: this.sessionConfig.primaryTimeframeMinutes,
        timespan: 'minute',
        from: toDateString(
          new Date(now.getTime() - lookbackDays * MILLISECONDS_PER_DAY),
        ),
        to: toDateString(now),
      });
      this.providerHistory.set(symbol, {
        fetchedAt: now.getTime(),
        lookbackDays,
        candles,
      });
      return candles;
    } catch (error) {
      if (usable && cacheAgeMs < MAX_FALLBACK_HISTORY_AGE_MS) {
        const reason = error instanceof Error ? error.message : 'unknown error';
        this.logger.warn(
          `${symbol}: provider history failed (${reason}); reusing history fetched ${Math.round(cacheAgeMs / 60_000)} minute(s) ago with the live feed`,
        );
        return cached.candles;
      }
      throw error;
    }
  }

  private liveFeedIsFresh(live: readonly MarketCandle[], now: Date): boolean {
    const latest = live.at(-1);
    if (latest === undefined) return false;
    const timeframe = this.sessionConfig.primaryTimeframeMinutes;
    const closedAt = candleCloseTime(latest, timeframe).getTime();
    return (
      now.getTime() - closedAt <= LIVE_FEED_FRESH_CANDLES * timeframe * 60_000
    );
  }

  private lookbackDaysFor(count: number): number {
    const candlesPerSession = Math.max(
      1,
      Math.floor(
        REGULAR_SESSION_MINUTES / this.sessionConfig.primaryTimeframeMinutes,
      ),
    );
    const tradingDays = Math.ceil(Math.max(count, 1) / candlesPerSession);
    const days =
      Math.ceil(tradingDays * CALENDAR_DAYS_PER_TRADING_WEEK) +
      HOLIDAY_BUFFER_DAYS;
    return Math.min(Math.max(days, MIN_LOOKBACK_DAYS), MAX_LOOKBACK_DAYS);
  }
}

/**
 * Candles the session should have produced up to its newest one, minus the
 * candles it actually has.
 */
function missingSessionCandles(snapshot: MarketSessionSnapshot): number {
  const latest = snapshot.currentSessionCandles.at(-1);
  if (latest === undefined) return 0;
  const minutesIntoSession =
    toEastern(latest.timestamp).minutesOfDay - REGULAR_OPEN_MINUTE;
  const expected =
    Math.floor(minutesIntoSession / snapshot.context.timeframeMinutes) + 1;
  return Math.max(
    0,
    expected - snapshot.currentSessionFeatures.totalSessionCandleCount,
  );
}

/** Massive expects range bounds as YYYY-MM-DD dates. */
function toDateString(date: Date): string {
  return date.toISOString().slice(0, 10);
}
