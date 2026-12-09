import { useMemo, useState } from 'react'
import type { HomeDay } from '../../api'
import { formatNumber, useI18n } from '../../i18n'
import {
  activityMetricValue,
  formatActivityValue,
  formatDayTickLabel,
  summarizeActivity,
  visibleDayTickIndices,
  type ActivityMetric,
} from '../../homeDashboardModel'
import { BentoCard, CardHeader } from './HomePrimitives'

interface HomeActivityCardProps {
  days: HomeDay[]
  selectedDay: string
  onSelectDay: (day: string) => void
}

const METRICS: ActivityMetric[] = ['turns', 'messages', 'tokens']

export default function HomeActivityCard({
  days,
  selectedDay,
  onSelectDay,
}: HomeActivityCardProps) {
  const { t, locale } = useI18n()
  const [metric, setMetric] = useState<ActivityMetric>('turns')
  const [hoveredDate, setHoveredDate] = useState<string | null>(null)

  const tokenUnits = useMemo(
    () => ({
      tenThousand: t('token.unit.tenThousand'),
      hundredMillion: t('token.unit.hundredMillion'),
    }),
    [t],
  )

  const summary = useMemo(() => summarizeActivity(days, metric), [days, metric])
  const tickIndices = useMemo(() => visibleDayTickIndices(days.length), [days.length])

  const inspectedDay = useMemo(() => {
    if (hoveredDate) {
      return days.find(day => day.date === hoveredDate) ?? null
    }
    if (selectedDay) {
      return days.find(day => day.date === selectedDay) ?? null
    }
    return null
  }, [days, hoveredDate, selectedDay])

  const metricLabel = (m: ActivityMetric) => {
    if (m === 'messages') return t('home.messages')
    if (m === 'tokens') return t('home.tokens')
    return t('home.turns')
  }

  const maxDisplay = summary.maxValue > 0 ? summary.maxValue : 1
  const midDisplay = summary.maxValue > 0 ? Math.round(summary.maxValue / 2) : 0
  const crossYear =
    days.length > 1 && days[0].date.slice(0, 4) !== days[days.length - 1].date.slice(0, 4)

  const barGapClass =
    days.length <= 14
      ? 'gap-1.5'
      : days.length <= 45
        ? 'gap-1'
        : days.length <= 120
          ? 'gap-[2px]'
          : 'gap-px'

  const buttonPadClass = days.length <= 45 ? 'px-0.5' : 'px-0'
  const barWidthClass =
    days.length <= 14
      ? 'max-w-[36px] rounded-t-[4px]'
      : days.length <= 45
        ? 'max-w-[24px] rounded-t-[3px]'
        : days.length <= 120
          ? 'max-w-[14px] rounded-t-[2px]'
          : 'rounded-t-[1px]'

  return (
    <BentoCard testId="home-activity">
      <CardHeader
        title={t('home.activity')}
        subtitle={
          selectedDay
            ? t('home.selectedDay', { day: selectedDay })
            : t('home.activityHint')
        }
        action={
          <div
            className="inline-flex rounded-lg border border-[var(--border-muted)] bg-[var(--bg-inset)] p-0.5"
            role="group"
            aria-label={t('home.activity')}
          >
            {METRICS.map(item => {
              const active = metric === item
              return (
                <button
                  key={item}
                  type="button"
                  onClick={() => setMetric(item)}
                  aria-pressed={active}
                  className={`rounded-md px-2.5 py-1 text-meta font-medium transition-colors ${
                    active
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {metricLabel(item)}
                </button>
              )
            })}
          </div>
        }
      />

      <div className="px-4 pb-3 pt-4">
        <div className="flex gap-2.5">
          {/* Y-axis scale labels */}
          <div className="flex h-[160px] w-11 shrink-0 flex-col justify-between pb-1 text-right font-mono text-meta text-[var(--text-muted)] tabular-nums">
            <span>{summary.maxValue > 0 ? formatActivityValue(maxDisplay, metric, locale, tokenUnits) : '0'}</span>
            <span>{midDisplay > 0 ? formatActivityValue(midDisplay, metric, locale, tokenUnits) : ''}</span>
            <span>0</span>
          </div>

          {/* Plot canvas */}
          <div className="relative min-w-0 flex-1">
            {/* Subtle horizontal guide lines */}
            <div className="pointer-events-none absolute inset-x-0 top-0 flex h-[160px] flex-col justify-between">
              <div className="border-t border-dashed border-[var(--border-muted)]" />
              <div className="border-t border-dashed border-[var(--border-muted)]" />
              <div className="border-t border-[var(--border-default)]" />
            </div>

            {/* Interactive bar columns */}
            <div
              className={`relative flex h-[160px] items-end ${barGapClass}`}
              onMouseLeave={() => setHoveredDate(null)}
            >
              {days.map(day => {
                const value = activityMetricValue(day, metric)
                const ratio = summary.maxValue > 0 ? value / summary.maxValue : 0
                const barHeightPx = value > 0 ? Math.max(6, Math.round(ratio * 150)) : 2
                const isSelected = selectedDay === day.date
                const isHovered = hoveredDate === day.date
                const isDimmed = Boolean(selectedDay) && !isSelected

                const barColorClass =
                  value === 0
                    ? isSelected
                      ? 'bg-[var(--accent-blue)]/70'
                      : 'bg-[var(--border-default)] group-hover:bg-[var(--text-muted)]/60'
                    : isSelected
                      ? 'bg-[var(--accent-blue)] shadow-[0_0_0_2px_rgba(37,99,235,0.22)]'
                      : isHovered
                        ? 'bg-[var(--accent-blue)]'
                        : 'bg-[var(--accent-blue)]/65 group-hover:bg-[var(--accent-blue)]'

                return (
                  <button
                    key={day.date}
                    type="button"
                    data-testid={`home-day-${day.date}`}
                    aria-pressed={isSelected}
                    title={`${day.date} · ${t('home.turns')} ${formatNumber(locale, day.turns)} · ${t('home.messages')} ${formatNumber(locale, day.messages)} · ${t('home.tokens')} ${formatNumber(locale, day.tokens)}`}
                    onClick={() => onSelectDay(isSelected ? '' : day.date)}
                    onMouseEnter={() => setHoveredDate(day.date)}
                    onFocus={() => setHoveredDate(day.date)}
                    onBlur={() => setHoveredDate(prev => (prev === day.date ? null : prev))}
                    className={`group relative flex h-full min-w-0 flex-1 flex-col items-center justify-end rounded-t-md ${buttonPadClass} transition-colors focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-[var(--accent-blue)] ${
                      isSelected && days.length > 1
                        ? 'bg-[var(--accent-blue)]/8'
                        : 'hover:bg-[var(--bg-inset)]/70'
                    }`}
                  >
                    <span
                      className={`block w-full transition-all duration-150 ${barWidthClass} ${barColorClass} ${
                        isDimmed ? 'opacity-35' : 'opacity-100'
                      }`}
                      style={{ height: `${barHeightPx}px` }}
                    />
                  </button>
                )
              })}
            </div>

            {/* Adaptive X-axis date ticks */}
            <div className={`mt-1.5 flex items-center ${barGapClass}`}>
              {days.map((day, idx) => {
                const showLabel = tickIndices.has(idx) || selectedDay === day.date
                const isSelected = selectedDay === day.date
                const tickText = formatDayTickLabel(day.date, crossYear)
                const alignClass =
                  days.length > 10 && idx === 0
                    ? 'justify-start'
                    : days.length > 10 && idx === days.length - 1
                      ? 'justify-end'
                      : 'justify-center'
                return (
                  <div
                    key={`tick-${day.date}`}
                    className={`flex min-w-0 flex-1 overflow-visible font-mono text-meta tabular-nums ${alignClass}`}
                  >
                    {showLabel ? (
                      <span
                        className={`inline-block whitespace-nowrap ${
                          isSelected
                            ? 'font-semibold text-[var(--accent-blue)]'
                            : 'text-[var(--text-muted)]'
                        }`}
                      >
                        {tickText}
                      </span>
                    ) : (
                      <span className="sr-only">{tickText}</span>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      </div>

      {/* Interactive readout / summary footer */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-[var(--border-muted)] bg-[var(--bg-inset)]/40 px-4 py-2 text-meta tabular-nums rounded-b-xl">
        {inspectedDay ? (
          <>
            <span className="font-mono font-medium text-[var(--text-primary)]">
              {inspectedDay.date}
            </span>
            <div className="flex flex-wrap items-center gap-3 text-[var(--text-secondary)]">
              <span>
                <span className="text-[var(--text-muted)]">{t('home.turns')} </span>
                <span className="font-medium text-[var(--text-primary)]">
                  {formatNumber(locale, inspectedDay.turns)}
                </span>
              </span>
              <span>
                <span className="text-[var(--text-muted)]">{t('home.messages')} </span>
                <span className="font-medium text-[var(--text-primary)]">
                  {formatNumber(locale, inspectedDay.messages)}
                </span>
              </span>
              <span>
                <span className="text-[var(--text-muted)]">{t('home.tokens')} </span>
                <span className="font-medium text-[var(--text-primary)]">
                  {formatActivityValue(inspectedDay.tokens, 'tokens', locale, tokenUnits)}
                </span>
              </span>
            </div>
          </>
        ) : (
          <>
            <span className="text-[var(--text-secondary)]">
              {t('home.activeDays', { active: summary.activeDays, total: summary.totalDays })}
            </span>
            {summary.peakDay && summary.maxValue > 0 && (
              <span className="text-[var(--text-secondary)]">
                {t('home.peakDay', {
                  day: summary.peakDay.date.slice(5),
                  value: formatActivityValue(summary.maxValue, metric, locale, tokenUnits),
                })}
              </span>
            )}
          </>
        )}
      </div>
    </BentoCard>
  )
}
