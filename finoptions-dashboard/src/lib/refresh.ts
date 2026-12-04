import type { TradeDecisionResponse } from '@/types/trade-decision'

/** The API decides on completed candles of this size unless it says otherwise. */
const DEFAULT_BAR_MINUTES = 3
/** Give the provider a few seconds to publish a bar after it closes. */
const AFTER_BAR_CLOSE_MS = 8_000
/** If the bar that just closed is not in the response yet, look again soon… */
const MISSING_BAR_RETRY_MS = 10_000
/** …but only this long after the close, so a quiet symbol is not hammered. */
const MISSING_BAR_RETRY_WINDOW_MS = 35_000
/** Outside trading hours nothing on the page changes bar to bar. */
const IDLE_REFRESH_MINUTES = 15
/** The same two-bars-plus-a-minute rule the API uses for its stale blocker. */
const STALE_BARS = 2
const STALE_GRACE_MS = 60_000

const TRADING_SESSIONS = new Set(['REGULAR', 'OPENING_SETTLEMENT'])

function barMs(data: TradeDecisionResponse | null): number {
  const minutes = data?.marketContext.timeframeMinutes
  return (minutes && minutes > 0 ? minutes : DEFAULT_BAR_MINUTES) * 60_000
}

/** Milliseconds until `AFTER_BAR_CLOSE_MS` past the next multiple of `periodMs`. */
function msUntilAfterNextBoundary(periodMs: number, now: number): number {
  const next = Math.ceil((now - AFTER_BAR_CLOSE_MS + 1) / periodMs) * periodMs
  return next + AFTER_BAR_CLOSE_MS - now
}

/**
 * When to ask the API again, given the last response (null after an error).
 *
 * - Trading hours: just after every bar closes. If the bar that just closed is
 *   missing from the response, retry every 10 s for a short window instead of
 *   showing a decision that is one bar old until the next close.
 * - Premarket, after hours, closed: every 15 minutes on the quarter hour,
 *   which lands on 09:30 ET so the open is picked up straight away.
 */
export function nextRefreshDelayMs(
  data: TradeDecisionResponse | null,
  now: number = Date.now(),
): number {
  const bar = barMs(data)
  if (data === null) return msUntilAfterNextBoundary(bar, now)

  if (!TRADING_SESSIONS.has(data.marketContext.marketSession)) {
    return msUntilAfterNextBoundary(IDLE_REFRESH_MINUTES * 60_000, now)
  }

  const asOf = data.marketContext.marketDataAsOf
  const asOfMs = asOf ? Date.parse(asOf) : Number.NaN
  const lastClose = Math.floor(now / bar) * bar
  const justClosedBarMissing = lastClose - asOfMs === bar
  if (justClosedBarMissing && now - lastClose < MISSING_BAR_RETRY_WINDOW_MS) {
    return MISSING_BAR_RETRY_MS
  }
  return msUntilAfterNextBoundary(bar, now)
}

export interface DataFreshness {
  /** False when the API is too old to report data age. */
  known: boolean
  /** True when decisions are being made on data that lags the live market. */
  behind: boolean
  /** Whole minutes between the newest candle's close and the evaluation. */
  ageMinutes: number | null
  /** The session shown is not today's (no candles for today reached the API). */
  wrongDay: boolean
}

/** New York calendar date (YYYY-MM-DD) of an ISO instant. */
function easternDate(iso: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(iso))
}

/**
 * How far the data behind a decision lags the market. Only trading hours can
 * be "behind": before the open and after the close old data is expected.
 */
export function dataFreshness(data: TradeDecisionResponse): DataFreshness {
  const context = data.marketContext
  const age = context.marketDataAgeMinutes
  if (age === undefined || context.sessionDate === undefined) {
    return { known: false, behind: false, ageMinutes: null, wrongDay: false }
  }
  const trading = TRADING_SESSIONS.has(context.marketSession)
  const wrongDay = trading && context.sessionDate !== easternDate(data.timestamp)
  const limitMinutes = (STALE_BARS * barMs(data) + STALE_GRACE_MS) / 60_000
  // No completed candle yet is normal in the first minutes after the open.
  const tooOld =
    age === null ? context.marketSession === 'REGULAR' : trading && age > limitMinutes
  return {
    known: true,
    behind: wrongDay || tooOld,
    ageMinutes: age === null ? null : Math.round(age),
    wrongDay,
  }
}
