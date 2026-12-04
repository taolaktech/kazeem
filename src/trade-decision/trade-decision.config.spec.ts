import { afterEach, describe, expect, it } from 'vitest';
import { tradeDecisionConfig } from './trade-decision.config.js';

describe('tradeDecisionConfig', () => {
  const original = process.env.ENTRY_LATE_RUN_UP_BARS;

  afterEach(() => {
    if (original === undefined) {
      delete process.env.ENTRY_LATE_RUN_UP_BARS;
    } else {
      process.env.ENTRY_LATE_RUN_UP_BARS = original;
    }
  });

  it('requires the option chain unless OPTION_CHAIN_REQUIRED is false', () => {
    const originalFlag = process.env.OPTION_CHAIN_REQUIRED;
    try {
      delete process.env.OPTION_CHAIN_REQUIRED;
      expect(tradeDecisionConfig().optionChainRequired).toBe(true);
      process.env.OPTION_CHAIN_REQUIRED = 'true';
      expect(tradeDecisionConfig().optionChainRequired).toBe(true);
      process.env.OPTION_CHAIN_REQUIRED = ' False ';
      expect(tradeDecisionConfig().optionChainRequired).toBe(false);
    } finally {
      if (originalFlag === undefined) delete process.env.OPTION_CHAIN_REQUIRED;
      else process.env.OPTION_CHAIN_REQUIRED = originalFlag;
    }
  });

  it('defaults the late-entry threshold to 3 average bars', () => {
    delete process.env.ENTRY_LATE_RUN_UP_BARS;
    expect(tradeDecisionConfig().lateEntryRunUpAverageBars).toBe(3);
  });

  it('reads the threshold when the config is resolved, not at import time', () => {
    process.env.ENTRY_LATE_RUN_UP_BARS = '4.5';
    expect(tradeDecisionConfig().lateEntryRunUpAverageBars).toBe(4.5);
  });

  it('accepts 0 as "guard off"', () => {
    process.env.ENTRY_LATE_RUN_UP_BARS = '0';
    expect(tradeDecisionConfig().lateEntryRunUpAverageBars).toBe(0);
  });

  it('rejects values that are not zero or a positive number', () => {
    process.env.ENTRY_LATE_RUN_UP_BARS = '-1';
    expect(() => tradeDecisionConfig()).toThrow(/zero or a positive number/);
    process.env.ENTRY_LATE_RUN_UP_BARS = 'abc';
    expect(() => tradeDecisionConfig()).toThrow(/zero or a positive number/);
  });
});
