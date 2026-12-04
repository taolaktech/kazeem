import { registerAs } from '@nestjs/config';
import { ENTRY_TIMING } from './constants/trade-decision-weights.js';

export const TRADE_DECISION_CONFIG_KEY = 'tradeDecision';

export interface TradeDecisionConfig {
  /**
   * Run-up, in average bars, at or beyond which an entry is late and TRADE is
   * held at WAIT. 0 turns the late-entry guard off.
   */
  lateEntryRunUpAverageBars: number;
  /**
   * When false, an unavailable option chain no longer blocks a decision: the
   * direction call goes through and the contract is chosen by hand.
   */
  optionChainRequired: boolean;
}

/** Like the other configs' readNumber, except 0 is a valid "off" value. */
function readNonNegativeNumber(
  value: string | undefined,
  fallback: number,
): number {
  if (value === undefined || value.trim() === '') {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Expected zero or a positive number, received "${value}".`);
  }
  return parsed;
}

export const tradeDecisionConfig = registerAs(
  TRADE_DECISION_CONFIG_KEY,
  (): TradeDecisionConfig => {
    return {
      lateEntryRunUpAverageBars: readNonNegativeNumber(
        process.env.ENTRY_LATE_RUN_UP_BARS,
        ENTRY_TIMING.lateRunUpAverageBars,
      ),
      optionChainRequired:
        process.env.OPTION_CHAIN_REQUIRED?.trim().toLowerCase() !== 'false',
    };
  },
);
