import { Clock } from 'lucide-react'

import { Card, CardContent, CardTitle } from '@/components/ui/card'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { formatEasternDate, formatEasternTime } from '@/lib/formatters'
import type { DataFreshness } from '@/lib/refresh'
import { cn } from '@/lib/utils'

interface TimestampCardProps {
  timestamp: string
  /** Close time of the newest candle the decision was built on. */
  marketDataAsOf?: string | null
  freshness: DataFreshness
  /** True when today's candles are arriving through the live feed. */
  liveFeed?: boolean
}

function ageLabel(freshness: DataFreshness): string {
  if (freshness.wrongDay) return 'not today\u2019s session'
  if (freshness.ageMinutes === null) return 'no candle yet'
  if (freshness.ageMinutes < 1) return 'under a minute old'
  return `${freshness.ageMinutes} min old`
}

export function TimestampCard({
  timestamp,
  marketDataAsOf,
  freshness,
  liveFeed = false,
}: TimestampCardProps) {
  return (
    <Card>
      <CardContent className="pt-4">
        <CardTitle className="flex items-center gap-1.5">
          <Clock className="h-3.5 w-3.5" /> Timestamp
        </CardTitle>
        <TooltipProvider delayDuration={200}>
          <Tooltip>
            <TooltipTrigger asChild>
              <div className="mt-2 cursor-help">
                <div className="text-lg font-semibold">{formatEasternDate(timestamp)}</div>
                <div className="tabular text-sm text-muted-foreground">
                  {formatEasternTime(timestamp)}
                </div>
              </div>
            </TooltipTrigger>
            <TooltipContent className="font-mono">{timestamp}</TooltipContent>
          </Tooltip>
        </TooltipProvider>
        {freshness.known ? (
          <div
            className={cn(
              'tabular mt-2 border-t border-border pt-2 text-xs',
              freshness.behind ? 'font-semibold text-destructive' : 'text-muted-foreground',
            )}
          >
            Market data as of{' '}
            {marketDataAsOf
              ? `${formatEasternDate(marketDataAsOf)} ${formatEasternTime(marketDataAsOf)}`
              : '\u2014'}{' '}
            · {ageLabel(freshness)}
            {liveFeed ? ' · live feed' : ''}
          </div>
        ) : null}
      </CardContent>
    </Card>
  )
}
