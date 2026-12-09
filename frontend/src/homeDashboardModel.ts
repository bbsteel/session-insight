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

/** Short human date range label from the report's days array (e.g. "11-18 – 11-24" or "2025-11-18 – 2026-01-05"). */
export function formatDaySpan(days: HomeDay[]): string {
  if (days.length === 0) return ''
  const firstFull = days[0].date
  const lastFull = days[days.length - 1].date
  if (firstFull === lastFull) return firstFull
  const crossYear = firstFull.slice(0, 4) !== lastFull.slice(0, 4)
  if (crossYear) return `${firstFull} – ${lastFull}`
  return `${firstFull.slice(5)} – ${lastFull.slice(5)}`
}

/** Format an X-axis tick label concisely, showing YY-MM-DD when the span crosses years. */
export function formatDayTickLabel(date: string, crossYear: boolean): string {
  return crossYear ? date.slice(2) : date.slice(5)
}

/** Format a local Date object as YYYY-MM-DD. */
export function formatLocalDateISO(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export type CalendarShortcut = 'this_week' | 'this_month' | 'this_year'

/** Compute inclusive YYYY-MM-DD custom bounds for common calendar shortcuts. */
export function resolveCalendarShortcut(
  shortcut: CalendarShortcut,
  now: Date = new Date(),
): { from: string; to: string } {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const to = formatLocalDateISO(today)
  if (shortcut === 'this_week') {
    // Monday-based week start
    const dayOfWeek = today.getDay()
    const daysSinceMonday = (dayOfWeek + 6) % 7
    const monday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - daysSinceMonday)
    return { from: formatLocalDateISO(monday), to }
  }
  if (shortcut === 'this_month') {
    const first = new Date(today.getFullYear(), today.getMonth(), 1)
    return { from: formatLocalDateISO(first), to }
  }
  const jan1 = new Date(today.getFullYear(), 0, 1)
  return { from: formatLocalDateISO(jan1), to }
}
