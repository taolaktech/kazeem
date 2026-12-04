import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { MarketCandle } from '../interfaces/market-candle.interface.js';
import {
  LIVE_FEED_CONFIG_KEY,
  type LiveFeedConfig,
} from '../market-data.config.js';

const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;
/**
 * Long enough that the previous session survives a holiday weekend: its
 * candles overlap the provider's history, which is what calibrates volume.
 */
export const LIVE_CANDLE_RETENTION_DAYS = 6;

export interface LiveSeriesStatus {
  symbol: string;
  timeframeMinutes: number;
  candleCount: number;
  /** Close time of the newest stored candle. */
  latestCandleClose: Date | null;
}

type StoredCandle = [number, number, number, number, number, number];
interface StoreFile {
  version: 1;
  series: Record<string, StoredCandle[]>;
}

/**
 * Completed candles pushed to the API by a real-time source (the TradingView
 * webhook), kept in memory per symbol and timeframe. They fill the part of the
 * day the REST provider has not published yet. When `LIVE_CANDLES_FILE` is set
 * the store survives a restart; without it a restart loses today's candles
 * until the source resends them.
 */
@Injectable()
export class LiveCandleStore implements OnModuleInit {
  private readonly logger = new Logger(LiveCandleStore.name);
  private readonly series = new Map<string, Map<number, MarketCandle>>();
  private readonly file: string | null;

  constructor(configService: ConfigService) {
    this.file =
      configService.get<LiveFeedConfig>(LIVE_FEED_CONFIG_KEY)?.storeFile ??
      null;
  }

  onModuleInit(): void {
    this.load();
  }

  /**
   * Stores candles, replacing any with the same open time, and drops anything
   * older than the retention window. Returns how many were new or changed.
   */
  add(
    symbol: string,
    timeframeMinutes: number,
    candles: readonly MarketCandle[],
    now: Date = new Date(),
  ): number {
    const key = seriesKey(symbol, timeframeMinutes);
    const stored = this.series.get(key) ?? new Map<number, MarketCandle>();
    const oldest =
      now.getTime() - LIVE_CANDLE_RETENTION_DAYS * MILLISECONDS_PER_DAY;

    let changed = 0;
    for (const candle of candles) {
      const time = candle.timestamp.getTime();
      if (time < oldest) continue;
      const existing = stored.get(time);
      if (existing === undefined || !sameCandle(existing, candle)) {
        stored.set(time, candle);
        changed += 1;
      }
    }
    for (const time of stored.keys()) {
      if (time < oldest) stored.delete(time);
    }

    if (stored.size > 0) {
      this.series.set(key, stored);
    }
    if (changed > 0) {
      this.save();
    }
    return changed;
  }

  /** Stored candles for the series, oldest to newest. */
  get(symbol: string, timeframeMinutes: number): MarketCandle[] {
    const stored = this.series.get(seriesKey(symbol, timeframeMinutes));
    if (stored === undefined) return [];
    return [...stored.values()].sort(
      (left, right) => left.timestamp.getTime() - right.timestamp.getTime(),
    );
  }

  status(): LiveSeriesStatus[] {
    return [...this.series.entries()]
      .map(([key, stored]) => {
        const [symbol, timeframe] = key.split('|');
        const timeframeMinutes = Number(timeframe);
        const latest = Math.max(...stored.keys());
        return {
          symbol,
          timeframeMinutes,
          candleCount: stored.size,
          latestCandleClose: Number.isFinite(latest)
            ? new Date(latest + timeframeMinutes * 60_000)
            : null,
        };
      })
      .sort((left, right) => left.symbol.localeCompare(right.symbol));
  }

  private load(): void {
    if (this.file === null) return;
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf8');
    } catch {
      // No file yet: the first accepted candle creates it.
      return;
    }
    try {
      const parsed = JSON.parse(raw) as StoreFile;
      let total = 0;
      for (const [key, rows] of Object.entries(parsed.series ?? {})) {
        const stored = new Map<number, MarketCandle>();
        for (const [time, open, high, low, close, volume] of rows) {
          stored.set(time, {
            timestamp: new Date(time),
            open,
            high,
            low,
            close,
            volume,
          });
        }
        if (stored.size > 0) {
          this.series.set(key, stored);
          total += stored.size;
        }
      }
      this.logger.log(`Restored ${total} live candle(s) from ${this.file}`);
    } catch {
      this.logger.warn(
        `Live candle file ${this.file} could not be read; starting empty.`,
      );
    }
  }

  /** Write-then-rename, so a crash mid-write never leaves a half file. */
  private save(): void {
    if (this.file === null) return;
    const body: StoreFile = { version: 1, series: {} };
    for (const [key, stored] of this.series) {
      body.series[key] = [...stored.values()].map((candle) => [
        candle.timestamp.getTime(),
        candle.open,
        candle.high,
        candle.low,
        candle.close,
        candle.volume,
      ]);
    }
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const temporary = `${this.file}.tmp`;
      writeFileSync(temporary, JSON.stringify(body));
      renameSync(temporary, this.file);
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'unknown error';
      this.logger.warn(`Live candles could not be saved: ${reason}`);
    }
  }
}

function seriesKey(symbol: string, timeframeMinutes: number): string {
  return `${symbol.trim().toUpperCase()}|${timeframeMinutes}`;
}

function sameCandle(left: MarketCandle, right: MarketCandle): boolean {
  return (
    left.open === right.open &&
    left.high === right.high &&
    left.low === right.low &&
    left.close === right.close &&
    left.volume === right.volume
  );
}
