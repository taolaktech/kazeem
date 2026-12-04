import {
  Body,
  Controller,
  Get,
  HttpCode,
  Logger,
  NotFoundException,
  Param,
  Post,
  Query,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, timingSafeEqual } from 'node:crypto';
import {
  LIVE_FEED_CONFIG_KEY,
  MARKET_SESSION_CONFIG_KEY,
  type LiveFeedConfig,
  type MarketSessionConfig,
} from '../market-data.config.js';
import { LiveCandleStore, type LiveSeriesStatus } from './live-candle.store.js';
import { parseTradingViewPayload } from './tradingview-payload.js';

export interface LiveCandleIngestResult {
  symbol: string;
  received: number;
  /** New or changed candles; resent candles that match are not counted. */
  stored: number;
  ignored: number;
}

export interface LiveCandleSeries {
  symbol: string;
  timeframeMinutes: number;
  /** [openTimeMs, open, high, low, close, volume], oldest first. */
  candles: number[][];
}

export interface LiveFeedStatus {
  enabled: boolean;
  series: LiveSeriesStatus[];
}

/**
 * Receives completed candles from a real-time source so decisions do not wait
 * for the REST provider. TradingView cannot send custom headers, so the shared
 * secret travels in the JSON body (over HTTPS).
 */
@Controller('market-data/live-candles')
export class LiveCandlesController {
  private readonly logger = new Logger(LiveCandlesController.name);
  private readonly secret: string;
  private readonly timeframeMinutes: number;

  constructor(
    private readonly store: LiveCandleStore,
    configService: ConfigService,
  ) {
    this.secret =
      configService.getOrThrow<LiveFeedConfig>(
        LIVE_FEED_CONFIG_KEY,
      ).webhookSecret;
    this.timeframeMinutes = configService.getOrThrow<MarketSessionConfig>(
      MARKET_SESSION_CONFIG_KEY,
    ).primaryTimeframeMinutes;
  }

  @Post('tradingview')
  @HttpCode(200)
  ingest(@Body() body: unknown): LiveCandleIngestResult {
    if (this.secret === '') {
      // Not configured: behave as if the route did not exist.
      throw new NotFoundException();
    }
    const supplied =
      typeof body === 'object' && body !== null
        ? (body as Record<string, unknown>).secret
        : undefined;
    if (typeof supplied !== 'string' || !secretsMatch(supplied, this.secret)) {
      throw new UnauthorizedException();
    }

    const now = new Date();
    const parsed = parseTradingViewPayload(body, {
      timeframeMinutes: this.timeframeMinutes,
      now,
    });
    const stored = this.store.add(
      parsed.symbol,
      this.timeframeMinutes,
      parsed.candles,
      now,
    );
    if (stored > 0) {
      this.logger.log(
        `${parsed.symbol}: stored ${stored} live ${this.timeframeMinutes}-minute candle(s)`,
      );
    }
    return {
      symbol: parsed.symbol,
      received: parsed.candles.length + parsed.ignored,
      stored,
      ignored: parsed.ignored,
    };
  }

  /** Which symbols the live feed is delivering, and how recently. */
  @Get('status')
  status(): LiveFeedStatus {
    return { enabled: this.secret !== '', series: this.store.status() };
  }

  /**
   * The candles the live feed delivered for one symbol, in the webhook's own
   * row format. `since` (epoch milliseconds) keeps only candles that opened at
   * or after it. Declared after `status` so that route keeps its name.
   */
  @Get(':symbol')
  candles(
    @Param('symbol') symbol: string,
    @Query('since') since?: string,
  ): LiveCandleSeries {
    if (this.secret === '') {
      throw new NotFoundException();
    }
    const from = since === undefined ? Number.NaN : Number(since);
    const candles = this.store
      .get(symbol, this.timeframeMinutes)
      .filter(
        (candle) =>
          !Number.isFinite(from) || candle.timestamp.getTime() >= from,
      )
      .map((candle) => [
        candle.timestamp.getTime(),
        candle.open,
        candle.high,
        candle.low,
        candle.close,
        candle.volume,
      ]);
    return {
      symbol: symbol.trim().toUpperCase(),
      timeframeMinutes: this.timeframeMinutes,
      candles,
    };
  }
}

/** Compared as digests so neither length nor content leaks through timing. */
function secretsMatch(supplied: string, expected: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(supplied), digest(expected));
}
