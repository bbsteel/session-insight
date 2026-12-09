import type { CodingQuotaProvider, HomeCost, HomeDay, HomeReport } from './api'
import { resolveAgentStyle } from './agentStyles.js'
import { formatTokenCount, type TokenCompactUnits, type TokenCountLocale } from './formatTokenCount.js'

export type ActivityMetric = 'turns' | 'messages' | 'tokens'

export interface ActivitySummary {
  activeDays: number
  totalDays: number
  maxValue: number
  peakDay: HomeDay | null
  totalValue: number
}

/**
 * Format a HomeCost array cleanly so raw floats like 12.3400000001 never leak
 * into the dashboard KPI card.
 */
export function formatHomeCosts(
  costs: HomeCost[] | null | undefined,
  locale: TokenCountLocale,
): string {
  if (!costs || costs.length === 0) return '—'
  return costs
    .map(cost => {
      const unit = cost.unit.trim().toLowerCase()
      if (unit === 'usd') {
        const digits = cost.amount > 0 && cost.amount < 0.01 ? 4 : 2
        return `$${new Intl.NumberFormat(locale, {
          minimumFractionDigits: 2,
          maximumFractionDigits: digits,
        }).format(cost.amount)}`
      }
      if (unit === 'aiu') {
        return `${new Intl.NumberFormat(locale, {
          minimumFractionDigits: 0,
          maximumFractionDigits: 2,
        }).format(cost.amount)} AIU`
      }
      if (unit === 'premium_requests') {
        return `${new Intl.NumberFormat(locale, {
          maximumFractionDigits: 1,
        }).format(cost.amount)} req`
      }
      const formatted = new Intl.NumberFormat(locale, {
        maximumFractionDigits: 2,
      }).format(cost.amount)
      return cost.unit ? `${formatted} ${cost.unit}` : formatted
    })
    .join(' · ')
}

export function activityMetricValue(day: HomeDay, metric: ActivityMetric): number {
  switch (metric) {
    case 'messages':
      return day.messages
    case 'tokens':
      return day.tokens
    case 'turns':
    default:
      return day.turns
  }
}

export function summarizeActivity(days: HomeDay[], metric: ActivityMetric): ActivitySummary {
  let activeDays = 0
  let maxValue = 0
  let peakDay: HomeDay | null = null
  let totalValue = 0
  for (const day of days) {
    const val = activityMetricValue(day, metric)
    if (val > 0) activeDays += 1
    totalValue += val
    if (val > maxValue) {
      maxValue = val
      peakDay = day
    }
  }
  return {
    activeDays,
    totalDays: days.length,
    maxValue,
    peakDay,
    totalValue,
  }
}

/** Format compact Y-axis tick values for the daily activity chart. */
export function formatActivityValue(
  value: number,
  metric: ActivityMetric,
  locale: TokenCountLocale,
  units: TokenCompactUnits,
): string {
  if (metric === 'tokens') {
    return formatTokenCount(locale, value, 'compact', units)
  }
  if (value >= 10_000) {
    return formatTokenCount(locale, value, 'compact', units)
  }
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(Math.round(value))
}

/**
 * Decide which X-axis date indices receive visible labels so 7-day windows
 * show every day while 30-day windows stay crisp with ~6 evenly spaced ticks.
 */
export function visibleDayTickIndices(count: number): Set<number> {
  const indices = new Set<number>()
  if (count <= 0) return indices
  if (count <= 10) {
    for (let i = 0; i < count; i += 1) indices.add(i)
    return indices
  }
  const step = Math.max(1, Math.ceil((count - 1) / 5))
  for (let i = 0; i < count; i += step) indices.add(i)
  indices.add(count - 1)
  return indices
}

/** Filter quota providers down to those configured and meaningful on Home. */
export function visibleQuotaProviders(providers: CodingQuotaProvider[] | undefined): CodingQuotaProvider[] {
  if (!providers) return []
  return providers.filter(
    provider => provider.snapshot.status !== 'not_configured' && provider.snapshot.status !== 'unsupported',
  )
}

/**
 * Return a CSS color suitable for small progress bars in both light and dark
 * themes. Grok's brand accent is near-black (#111111), which disappears on
 * dark surfaces, so fall back to --text-secondary for dark-unsafe hex accents.
 */
export function safeAgentBarColor(agentType: string): string {
  const accent = resolveAgentStyle(agentType)?.accent
  if (!accent) return 'var(--accent-blue)'
  const normalized = accent.trim().toLowerCase()
  if (normalized === '#111111' || normalized === '#000000' || normalized === '#111') {
    return 'var(--text-secondary)'
  }
  return accent
}

/** Count total health events across all four evidence buckets. */
export function totalHealthEvents(health: HomeReport['health']): number {
  return (
    health.tool_failures
    + health.duration_spikes
    + health.continuation_nudges
    + health.missing_shutdowns
  )
}

/** Short human date range label from the report's days array (e.g. "11-18 – 11-24"). */
export function formatDaySpan(days: HomeDay[]): string {
  if (days.length === 0) return ''
  const first = days[0].date.slice(5)
  const last = days[days.length - 1].date.slice(5)
  return first === last ? first : `${first} – ${last}`
}
