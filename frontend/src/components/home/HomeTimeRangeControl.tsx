import { useEffect, useRef, useState } from 'react'
import type { HomeDay, HomeQuery } from '../../api'
import {
  formatLocalDateISO,
  resolveCalendarShortcut,
  type CalendarShortcut,
} from '../../homeDashboardModel'
import { useI18n } from '../../i18n'

interface HomeTimeRangeControlProps {
  query: HomeQuery
  reportDays?: HomeDay[]
  onQueryChange: (query: HomeQuery) => void
}

const PRESETS: readonly { days: number; key: string }[] = [
  { days: 1, key: 'home.today' },
  { days: 7, key: 'home.days7' },
  { days: 14, key: 'home.days14' },
  { days: 30, key: 'home.days30' },
  { days: 90, key: 'home.days90' },
  { days: 0, key: 'home.allTime' },
]

const SHORTCUTS: readonly { id: CalendarShortcut; key: string }[] = [
  { id: 'this_week', key: 'home.rangeThisWeek' },
  { id: 'this_month', key: 'home.rangeThisMonth' },
  { id: 'this_year', key: 'home.rangeThisYear' },
]

export default function HomeTimeRangeControl({
  query,
  reportDays,
  onQueryChange,
}: HomeTimeRangeControlProps) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [draftFrom, setDraftFrom] = useState('')
  const [draftTo, setDraftTo] = useState('')
  const containerRef = useRef<HTMLDivElement>(null)

  const todayISO = formatLocalDateISO(new Date())
  const isCustomActive = Boolean((query.from || query.to) && !query.day)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const openPopover = () => {
    if (open) {
      setOpen(false)
      return
    }
    const fallbackFrom = reportDays && reportDays.length > 0 ? reportDays[0].date : todayISO
    const fallbackTo = reportDays && reportDays.length > 0 ? reportDays[reportDays.length - 1].date : todayISO
    setDraftFrom(query.from || fallbackFrom)
    setDraftTo(query.to || fallbackTo)
    setOpen(true)
  }

  const selectPreset = (days: number) => {
    setOpen(false)
    onQueryChange({
      ...query,
      windowDays: days,
      from: '',
      to: '',
      day: '',
    })
  }

  const applyCustomRange = (from: string, to: string) => {
    if (!from || !to || from > to) return
    setOpen(false)
    onQueryChange({
      ...query,
      from,
      to,
      day: '',
    })
  }

  const applyShortcut = (shortcut: CalendarShortcut) => {
    const bounds = resolveCalendarShortcut(shortcut)
    applyCustomRange(bounds.from, bounds.to)
  }

  const invalidRange = Boolean(draftFrom && draftTo && draftFrom > draftTo)
  const customLabel = isCustomActive
    ? formatCompactCustomLabel(query.from || query.to, query.to || query.from)
    : t('home.customRange')

  return (
    <div ref={containerRef} className="relative flex flex-wrap items-center gap-1.5">
      <div
        className="inline-flex items-center rounded-lg border border-[var(--border-muted)] bg-[var(--bg-inset)] p-0.5"
        role="group"
        aria-label={t('home.title')}
      >
        {PRESETS.map(preset => {
          const active = !isCustomActive && !query.day && query.windowDays === preset.days
          return (
            <button
              key={preset.days}
              type="button"
              onClick={() => selectPreset(preset.days)}
              aria-pressed={active}
              className={`h-7 rounded-md px-2.5 text-helper font-medium transition-colors whitespace-nowrap ${
                active
                  ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {t(preset.key)}
            </button>
          )
        })}
      </div>

      <button
        type="button"
        data-testid="home-custom-range-trigger"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={openPopover}
        className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-helper font-medium transition-colors whitespace-nowrap ${
          isCustomActive || open
            ? 'border-[var(--accent-blue)] bg-[var(--accent-blue)]/10 text-[var(--accent-blue)]'
            : 'border-[var(--border-muted)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-default)] hover:text-[var(--text-primary)]'
        }`}
      >
        <CalendarIcon />
        <span className={isCustomActive ? 'font-mono text-meta tabular-nums' : ''}>
          {customLabel}
        </span>
      </button>

      {open && (
        <div
          role="dialog"
          aria-label={t('home.customRange')}
          data-testid="home-custom-range-popover"
          className="absolute right-0 top-full z-[var(--z-dropdown)] mt-1.5 w-[296px] rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-3.5 shadow-[var(--elev-lg)]"
        >
          {/* Calendar shortcuts */}
          <div className="flex flex-wrap gap-1.5 pb-3 border-b border-[var(--border-muted)]">
            {SHORTCUTS.map(item => (
              <button
                key={item.id}
                type="button"
                onClick={() => applyShortcut(item.id)}
                className="rounded-md border border-[var(--border-muted)] bg-[var(--bg-inset)]/60 px-2.5 py-1 text-meta font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--border-default)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
              >
                {t(item.key)}
              </button>
            ))}
          </div>

          {/* Start / End date inputs */}
          <div className="mt-3 space-y-2.5">
            <label className="block">
              <span className="mb-1 block text-meta font-medium text-[var(--text-secondary)]">
                {t('home.rangeFrom')}
              </span>
              <input
                type="date"
                data-testid="home-range-from"
                value={draftFrom}
                max={todayISO}
                onChange={event => setDraftFrom(event.target.value)}
                className="w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-primary)] px-2.5 py-1.5 font-mono text-helper text-[var(--text-primary)] focus:border-[var(--accent-blue)] focus:outline-hidden"
              />
            </label>

            <label className="block">
              <span className="mb-1 block text-meta font-medium text-[var(--text-secondary)]">
                {t('home.rangeTo')}
              </span>
              <input
                type="date"
                data-testid="home-range-to"
                value={draftTo}
                max={todayISO}
                onChange={event => setDraftTo(event.target.value)}
                className="w-full rounded-lg border border-[var(--border-default)] bg-[var(--bg-primary)] px-2.5 py-1.5 font-mono text-helper text-[var(--text-primary)] focus:border-[var(--accent-blue)] focus:outline-hidden"
              />
            </label>

            {invalidRange && (
              <p className="text-meta text-[var(--error)]">{t('home.rangeInvalid')}</p>
            )}

            <div className="flex justify-end pt-1">
              <button
                type="button"
                data-testid="home-range-apply"
                disabled={!draftFrom || !draftTo || invalidRange}
                onClick={() => applyCustomRange(draftFrom, draftTo)}
                className="rounded-lg bg-[var(--accent-blue)] px-3 py-1.5 text-helper font-medium text-[var(--text-inverse)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {t('home.rangeApply')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function formatCompactCustomLabel(from: string, to: string): string {
  if (!from && !to) return ''
  if (from === to) return from
  const crossYear = from.slice(0, 4) !== to.slice(0, 4)
  return crossYear ? `${from} – ${to}` : `${from.slice(5)} – ${to.slice(5)}`
}

function CalendarIcon() {
  return (
    <svg
      className="h-3.5 w-3.5 shrink-0"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2" y="3" width="12" height="11" rx="2" />
      <path d="M5 1.5v3M11 1.5v3M2 6.5h12" />
    </svg>
  )
}
