import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { LiveCandleStore } from './live/live-candle.store.js';
import { LiveCandlesController } from './live/live-candles.controller.js';
import {
  liveFeedConfig,
  marketSessionConfig,
  massiveConfig,
} from './market-data.config.js';
import { MarketDataService } from './market-data.service.js';
import { MassiveHttpClient } from './massive-http.client.js';
import { MassiveService } from './massive.service.js';

@Module({
  imports: [
    ConfigModule.forFeature(massiveConfig),
    ConfigModule.forFeature(marketSessionConfig),
    ConfigModule.forFeature(liveFeedConfig),
  ],
  controllers: [LiveCandlesController],
  providers: [
    MassiveHttpClient,
    MassiveService,
    LiveCandleStore,
    MarketDataService,
  ],
  exports: [MarketDataService, MassiveHttpClient],
})
export class MarketDataModule {}
