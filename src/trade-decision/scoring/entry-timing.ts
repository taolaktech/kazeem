import type { MarketCandle } from '../../market-data/interfaces/market-candle.interface.js';
import { ENTRY_TIMING } from '../constants/trade-decision-weights.js';
import { TradeDirection } from '../enums/trade-decision.enum.js';
import { round2 } from './scoring.util.js';

export interface EntryTimingInput {
  /** Warm-up plus current-session candles, oldest to newest. */
  indicatorCandles: readonly MarketCandle[];
  currentSessionCandles: readonly MarketCandle[];
  timeframeMinutes: number;
  direction: TradeDirection;
  /** Run-up that counts as late; 0 disables the guard. Defaults to V1's 3. */
  lateRunUpAverageBars?: number;
}

export interface EntryTiming {
  /** Typical close-to-close move of one candle, in price units. */
  averageBarMove: number | null;
  /** Move in the trade direction over the lookback, in average bars. */
  runUpInAverageBars: number | null;
  late: boolean;
  /** One line for the blocker / risk flag when the entry is late. */
  description: string | null;
}

/**
 * Is the thesis still early? The other categories collect confirmations that
 * keep growing while a move runs, so on their own they peak just as the move
 * is stretched: in 3-minute QQQ/SPY/IWM replays the engine's TRADE calls came
 * after the price had already run about two average bars in the trade
 * direction.
 *
 * A late entry does exactly one thing: it holds a decision that would have
 * been TRADE at WAIT until the move resets. It is not a conflict and never
 * touches the score or grade, because a stretched move is not evidence against
 * the direction — deducting for it turned WAIT into NO_TRADE in the middle of
 * strong moves. It also cannot make a call earlier; it only removes late ones.
 */
export function assessEntryTiming(input: EntryTimingInput): EntryTiming {
  const none: EntryTiming = {
    averageBarMove: null,
    runUpInAverageBars: null,
    late: false,
    description: null,
  };
  const lateRunUp =
    input.lateRunUpAverageBars ?? ENTRY_TIMING.lateRunUpAverageBars;
  if (input.direction === TradeDirection.NONE || lateRunUp <= 0) {
    return none;
  }

  const averageBarMove = averageCloseToCloseMove(
    input.indicatorCandles,
    input.timeframeMinutes,
  );
  const session = input.currentSessionCandles;
  const latest = session.at(-1);
  if (averageBarMove === null || averageBarMove <= 0 || latest === undefined) {
    return none;
  }

  const lookback = ENTRY_TIMING.lookbackCandles;
  // Early in the session, measure from the open rather than from yesterday.
  const reference =
    session.length > lookback
      ? session[session.length - 1 - lookback].close
      : session[0].open;
  const sign = input.direction === TradeDirection.CALL ? 1 : -1;
  const runUp = round2(((latest.close - reference) * sign) / averageBarMove);
  const late = runUp >= lateRunUp;

  const minutes = Math.min(lookback, session.length) * input.timeframeMinutes;

  return {
    averageBarMove: round2(averageBarMove),
    runUpInAverageBars: runUp,
    late,
    description: late
      ? `price already moved ${runUp} average bars in the ${input.direction} direction over the last ${minutes} minutes`
      : null,
  };
}

/**
 * Mean absolute close-to-close change between consecutive candles, skipping
 * overnight and other gaps so the opening jump does not inflate it.
 */
function averageCloseToCloseMove(
  candles: readonly MarketCandle[],
  timeframeMinutes: number,
): number | null {
  const maxGapMs = timeframeMinutes * 1.5 * 60_000;
  let total = 0;
  let count = 0;
  for (let i = 1; i < candles.length; i += 1) {
    const gap =
      candles[i].timestamp.getTime() - candles[i - 1].timestamp.getTime();
    if (gap > maxGapMs) continue;
    total += Math.abs(candles[i].close - candles[i - 1].close);
    count += 1;
  }
  return count >= ENTRY_TIMING.minCandlesForAverage ? total / count : null;
}
