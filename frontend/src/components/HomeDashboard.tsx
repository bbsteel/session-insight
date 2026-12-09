import { useEffect, useMemo, useState, type MouseEvent } from 'react'
import {
  fetchCodingQuotas,
  fetchHome,
  watchSessionsChanged,
  type CodingQuotaResponse,
  type HomeQuery,
  type HomeReport,
  type HomeSessionCard,
} from '../api'
import { formatTokenCount } from '../formatTokenCount'
import { formatDaySpan, formatHomeCosts } from '../homeDashboardModel'
import { formatNumber, useI18n } from '../i18n'
import { openOnModifiedClick } from '../sessionLink'
import { getAgentLabel } from '../sidebarRows'
import GlobalSearch from './GlobalSearch'
import InstantTooltip from './InstantTooltip'
import { AlertTriangleIcon, InfoIcon } from './icons'
import HomeActivityCard from './home/HomeActivityCard'
import HomeCapabilitiesRow from './home/HomeCapabilitiesRow'
import { HomeLoadingSkeleton, KpiCard } from './home/HomePrimitives'
import HomeSessionHub from './home/HomeSessionHub'
import HomeTelemetryRail from './home/HomeTelemetryRail'

interface HomeDashboardProps {
  query: HomeQuery
  onQueryChange: (query: HomeQuery) => void
  onSelect?: (sessionId: string, agentType?: string) => void
  onOpenCodingQuotas?: () => void
}

export default function HomeDashboard({
  query,
  onQueryChange,
  onSelect,
  onOpenCodingQuotas,
}: HomeDashboardProps) {
  const { t, locale } = useI18n()
  const [report, setReport] = useState<HomeReport | null>(null)
  const [quotas, setQuotas] = useState<CodingQuotaResponse | null>(null)
  const [quotasLoading, setQuotasLoading] = useState(true)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  const [refreshVersion, setRefreshVersion] = useState(0)
  const load = () => setRefreshVersion(version => version + 1)

  const tokenUnits = useMemo(
    () => ({
      tenThousand: t('token.unit.tenThousand'),
      hundredMillion: t('token.unit.hundredMillion'),
    }),
    [t],
  )

  useEffect(() => {
    let pendingRequest: AbortController | null = null
    const loadReport = () => {
      pendingRequest?.abort()
      const requestController = new AbortController()
      pendingRequest = requestController
      setLoading(true)
      setError(false)
      fetchHome(query, requestController.signal)
        .then(next => {
          if (requestController.signal.aborted) return
          setReport(next)
          setNow(Date.now())
          setLoading(false)
        })
        .catch(() => {
          if (requestController.signal.aborted) return
          setError(true)
          setLoading(false)
        })
    }
    setReport(null)
    loadReport()
    const stopWatching = watchSessionsChanged(loadReport)
    return () => {
      pendingRequest?.abort()
      stopWatching()
    }
  }, [query, refreshVersion])

  useEffect(() => {
    let active = true
    fetchCodingQuotas()
      .then(next => {
        if (active) setQuotas(next)
      })
      .catch(() => {
        if (active) setQuotas(null)
      })
      .finally(() => {
        if (active) setQuotasLoading(false)
      })
    return () => {
      active = false
    }
  }, [])

  const openSession = (event: MouseEvent, session: HomeSessionCard) => {
    if (openOnModifiedClick(event, session.agent_type, session.id)) return
    onSelect?.(session.id, session.agent_type)
  }

  const toggleFocus = (kind: HomeQuery['focusKind'], value: string) => {
    if (query.focusKind === kind && query.focusValue === value) {
      onQueryChange({ ...query, focusKind: '', focusValue: '' })
      return
    }
    onQueryChange({ ...query, focusKind: kind, focusValue: value })
  }

  const filtersActive = Boolean(query.day || query.project || query.agent || query.focusKind)
  const daySpan = report ? formatDaySpan(report.days) : ''
  const globalNotes = report ? coverageNotesList(t, report) : []

  return (
    <main
      className="flex min-w-[360px] flex-1 flex-col bg-[var(--bg-primary)]"
      data-testid="session-home"
    >
      <GlobalSearch onSelect={onSelect} onOpenCodingQuotas={onOpenCodingQuotas} />

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-[1360px] space-y-4 px-5 py-5">
          {/* Header & Window Controls */}
          <header className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 flex-wrap items-center gap-2.5">
              <h2 className="text-[18px] font-semibold tracking-tight text-[var(--text-primary)]">
                {t('home.title')}
              </h2>
              {daySpan && (
                <span className="rounded-md border border-[var(--border-muted)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-meta text-[var(--text-muted)] tabular-nums">
                  {query.day || daySpan}
                </span>
              )}
              {globalNotes.length > 0 && (
                <InstantTooltip
                  placement="bottom"
                  maxWidth={340}
                  content={
                    <ul className="space-y-1 text-meta text-[var(--text-secondary)]">
                      {globalNotes.map(note => (
                        <li key={note}>{note}</li>
                      ))}
                    </ul>
                  }
                >
                  <span className="inline-flex cursor-help items-center gap-1 rounded-full border border-[var(--warning)]/30 bg-[var(--warning)]/10 px-2 py-0.5 text-meta font-medium text-[var(--warning)]">
                    <InfoIcon className="h-3 w-3 shrink-0" />
                    <span>
                      {globalNotes.length === 1
                        ? t('home.coverageNoteSingle')
                        : t('home.coverageNotes', { count: globalNotes.length })}
                    </span>
                  </span>
                </InstantTooltip>
              )}
            </div>

            <div
              className="inline-flex rounded-lg border border-[var(--border-muted)] bg-[var(--bg-inset)] p-0.5"
              role="group"
              aria-label={t('home.title')}
            >
              <WindowButton
                active={query.windowDays === 7 && !query.day}
                label={t('home.days7')}
                onClick={() => onQueryChange({ ...query, windowDays: 7, day: '' })}
              />
              <WindowButton
                active={query.windowDays === 30 && !query.day}
                label={t('home.days30')}
                onClick={() => onQueryChange({ ...query, windowDays: 30, day: '' })}
              />
            </div>
          </header>

          {/* Active Filter Ribbon */}
          {filtersActive && (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--accent-blue)]/25 bg-[var(--accent-blue)]/6 px-3.5 py-2"
              data-testid="home-filters"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="mr-1 text-meta font-medium text-[var(--text-secondary)]">
                  {t('home.filtersLabel')}
                </span>
                {query.day && (
                  <FilterChip
                    label={t('home.filterDay', { day: query.day })}
                    onClick={() => onQueryChange({ ...query, day: '' })}
                  />
                )}
                {query.project && (
                  <FilterChip
                    label={t('home.filterProject', { name: query.project })}
                    onClick={() => onQueryChange({ ...query, project: '' })}
                  />
                )}
                {query.agent && (
                  <FilterChip
                    label={t('home.filterAgent', { name: getAgentLabel(query.agent) })}
                    onClick={() => onQueryChange({ ...query, agent: '' })}
                  />
                )}
                {query.focusKind && query.focusValue && (
                  <FilterChip
                    label={t('home.filterFocus', {
                      name: focusLabel(t, query.focusKind, query.focusValue),
                    })}
                    onClick={() => onQueryChange({ ...query, focusKind: '', focusValue: '' })}
                  />
                )}
              </div>
              <button
                type="button"
                className="rounded-md px-2 py-1 text-meta font-medium text-[var(--accent-blue)] transition-colors hover:bg-[var(--accent-blue)]/10"
                onClick={() =>
                  onQueryChange({
                    ...query,
                    day: '',
                    project: '',
                    agent: '',
                    focusKind: '',
                    focusValue: '',
                  })
                }
              >
                {t('home.clearFilters')}
              </button>
            </div>
          )}

          {/* Loading Skeleton */}
          {loading && !report && <HomeLoadingSkeleton />}

          {/* Error Banner */}
          {error && (
            <div className="flex items-center justify-between gap-4 rounded-xl border border-[var(--error)]/30 bg-[var(--bg-surface)] px-4 py-3.5 shadow-[var(--elev-sm)]">
              <div className="flex items-center gap-2.5 text-body text-[var(--text-primary)]">
                <AlertTriangleIcon className="h-4 w-4 shrink-0 text-[var(--error)]" />
                <span>{t('home.loadFailed')}</span>
              </div>
              <button
                type="button"
                className="rounded-lg bg-[var(--accent-blue)] px-3 py-1.5 text-helper font-medium text-[var(--text-inverse)] transition-opacity hover:opacity-90"
                onClick={load}
              >
                {t('home.retry')}
              </button>
            </div>
          )}

          {/* Empty Index Notice */}
          {report
            && !filtersActive
            && report.summary.sessions === 0
            && report.live.length === 0
            && report.unfinished.length === 0
            && !loading && (
              <div className="rounded-xl border border-dashed border-[var(--border-default)] bg-[var(--bg-surface)] px-4 py-3 text-center text-helper text-[var(--text-muted)]">
                {t('home.empty')}
              </div>
            )}

          {report && (
            <>
              {/* Executive KPI Strip */}
              <section
                className="grid grid-cols-2 gap-3 lg:grid-cols-4"
                data-testid="home-summary"
              >
                <KpiCard
                  label={t('home.summarySessions')}
                  accentClass="bg-[var(--accent-blue)]/12 text-[var(--accent-blue)]"
                  icon={<SessionsIcon />}
                  value={formatNumber(locale, report.summary.sessions)}
                  meta={
                    <span>
                      {formatNumber(locale, report.summary.projects)} {t('home.summaryProjects')}
                      {' · '}
                      {formatNumber(locale, report.summary.agents)} {t('home.summaryAgents')}
                    </span>
                  }
                />

                <KpiCard
                  label={t('home.summaryTurns')}
                  accentClass="bg-[var(--accent-indigo)]/12 text-[var(--accent-indigo)]"
                  icon={<ActivityPulseIcon />}
                  value={formatNumber(locale, report.summary.turns)}
                  mark={
                    report.coverage.untimed_utterances > 0
                      ? t('home.coverage.untimedUtterances', {
                          count: report.coverage.untimed_utterances,
                        })
                      : ''
                  }
                  meta={
                    <span>
                      {formatNumber(locale, report.summary.messages)} {t('home.summaryMessages')}
                    </span>
                  }
                />

                <KpiCard
                  label={t('home.summaryTokens')}
                  accentClass="bg-[var(--accent-purple)]/12 text-[var(--accent-purple)]"
                  icon={<TokensSparkIcon />}
                  value={formatTokenCount(locale, report.summary.tokens, 'compact', tokenUnits)}
                  valueTitle={formatNumber(locale, report.summary.tokens)}
                  mark={combineMarks(tokenMark(t, report), costMark(t, report))}
                  meta={
                    <span>
                      {t('home.summaryCost')} {formatHomeCosts(report.summary.costs, locale)}
                    </span>
                  }
                />

                <KpiCard
                  label={t('home.summaryCode')}
                  accentClass="bg-[var(--accent-green)]/12 text-[var(--accent-green)]"
                  icon={<CodeDiffIcon />}
                  value={
                    <span className="font-mono text-[19px]">
                      <span className={report.summary.additions > 0 ? 'text-[var(--success)]' : 'text-[var(--text-muted)]'}>
                        +{formatNumber(locale, report.summary.additions)}
                      </span>
                      <span className="mx-1 text-[var(--text-muted)]">/</span>
                      <span className={report.summary.deletions > 0 ? 'text-[var(--error)]' : 'text-[var(--text-muted)]'}>
                        -{formatNumber(locale, report.summary.deletions)}
                      </span>
                    </span>
                  }
                  mark={codeMark(t, report)}
                  meta={
                    <InstantTooltip
                      placement="bottom"
                      maxWidth={320}
                      text={t('home.codeNote', {
                        files: formatNumber(locale, report.summary.code_files),
                        additions: formatNumber(locale, report.summary.additions),
                        deletions: formatNumber(locale, report.summary.deletions),
                        sessions: formatNumber(locale, report.coverage.code_sessions),
                      })}
                    >
                      <span className="cursor-help border-b border-dotted border-[var(--border-default)]">
                        {t('home.codeMeta', {
                          files: formatNumber(locale, report.summary.code_files),
                          sessions: formatNumber(locale, report.coverage.code_sessions),
                        })}
                      </span>
                    </InstantTooltip>
                  }
                />
              </section>

              {/* Main 12-Column Bento Workspace */}
              <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
                <div className="space-y-4 xl:col-span-8">
                  <HomeActivityCard
                    days={report.days}
                    selectedDay={query.day}
                    onSelectDay={day => onQueryChange({ ...query, day })}
                  />
                  <HomeSessionHub
                    live={report.live}
                    unfinished={report.unfinished}
                    recent={report.recent}
                    starred={report.starred}
                    now={now}
                    onOpen={openSession}
                  />
                </div>

                <div className="xl:col-span-4">
                  <HomeTelemetryRail
                    quotas={quotas}
                    quotasLoading={quotasLoading}
                    health={report.health}
                    projects={report.projects}
                    agents={report.agents}
                    query={query}
                    onSelectProject={name =>
                      onQueryChange({ ...query, project: query.project === name ? '' : name })
                    }
                    onSelectAgent={name =>
                      onQueryChange({ ...query, agent: query.agent === name ? '' : name })
                    }
                    onToggleHealthFocus={value => toggleFocus('health', value)}
                    onOpenCodingQuotas={onOpenCodingQuotas}
                  />
                </div>
              </div>

              {/* Capabilities Row: Tools & Skills */}
              <HomeCapabilitiesRow
                tools={report.tools}
                skills={report.skills}
                selectedKind={query.focusKind}
                selectedValue={query.focusValue}
                skillCoverageMark={
                  report.coverage.skill_uncovered_agents?.length
                    ? t('home.coverage.skills', {
                        agents: report.coverage.skill_uncovered_agents.join(', '),
                      })
                    : ''
                }
                onToggleFocus={(kind, name) => toggleFocus(kind, name)}
              />
            </>
          )}
        </div>
      </div>
    </main>
  )
}

function WindowButton({
  active,
  label,
  onClick,
}: {
  active: boolean
  label: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`h-7 rounded-md px-3 text-helper font-medium transition-colors ${
        active
          ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
      }`}
    >
      {label}
    </button>
  )
}

function FilterChip({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex h-6 items-center gap-1.5 rounded-md border border-[var(--accent-blue)]/30 bg-[var(--bg-surface)] px-2 text-meta font-medium text-[var(--accent-blue)] transition-colors hover:bg-[var(--accent-blue)]/10"
    >
      <span className="max-w-[200px] truncate">{label}</span>
      <span aria-hidden="true" className="text-[var(--accent-blue)]/70">
        ×
      </span>
    </button>
  )
}

function SessionsIcon() {
  return (
    <svg className="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="2.5" width="12" height="11" rx="2" />
      <path d="M5 6.5 7 8l-2 1.5" />
      <path d="M8.5 9.5H11" />
    </svg>
  )
}

function ActivityPulseIcon() {
  return (
    <svg className="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M1.5 8.5h3l1.7-4.5 3.1 8 1.7-3.5h3.5" />
    </svg>
  )
}

function TokensSparkIcon() {
  return (
    <svg className="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 1.5 9.8 6.2 14.5 8 9.8 9.8 8 14.5 6.2 9.8 1.5 8l4.7-1.8Z" />
    </svg>
  )
}

function CodeDiffIcon() {
  return (
    <svg className="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5.5 4.5 2 8l3.5 3.5" />
      <path d="M10.5 4.5 14 8l-3.5 3.5" />
      <path d="M9 3 7 13" />
    </svg>
  )
}

function combineMarks(...parts: string[]): string {
  return parts.filter(Boolean).join(' ')
}

function coverageNotesList(
  t: (key: string, vars?: Record<string, string | number>) => string,
  report: HomeReport,
): string[] {
  return [
    report.coverage.detail_missing_sessions > 0
      ? t('home.coverage.detail', { count: report.coverage.detail_missing_sessions })
      : '',
    report.coverage.unattributed_child_sessions > 0
      ? t('home.coverage.child', { count: report.coverage.unattributed_child_sessions })
      : '',
    report.coverage.untimed_skills > 0
      ? t('home.coverage.untimedTokens', { count: report.coverage.untimed_skills })
      : '',
  ].filter(Boolean)
}

function tokenMark(
  t: (key: string, vars?: Record<string, string | number>) => string,
  report: HomeReport,
): string {
  const parts = []
  if (
    report.coverage.missing_cache_read_sessions > 0
    || report.coverage.missing_cache_write_sessions > 0
  ) {
    parts.push(
      t('home.coverage.cache', {
        read: report.coverage.missing_cache_read_sessions,
        write: report.coverage.missing_cache_write_sessions,
      }),
    )
  }
  if (report.coverage.untimed_token_sessions > 0) {
    parts.push(
      t('home.coverage.untimedTokens', { count: report.coverage.untimed_token_sessions }),
    )
  }
  return parts.join(' ')
}

function costMark(
  t: (key: string, vars?: Record<string, string | number>) => string,
  report: HomeReport,
): string {
  const parts = []
  if (report.coverage.cost_omitted_sessions > 0) {
    parts.push(t('home.coverage.costOmitted', { count: report.coverage.cost_omitted_sessions }))
  }
  if (report.coverage.spanning_cost_sessions > 0) {
    parts.push(t('home.coverage.spanningCost', { count: report.coverage.spanning_cost_sessions }))
  }
  if ((report.summary.costs ?? []).some(cost => cost.precision === 'estimated')) {
    parts.push(t('home.estimated'))
  }
  return parts.join(' ')
}

function focusLabel(
  t: (key: string, vars?: Record<string, string | number>) => string,
  kind: string,
  value: string,
): string {
  if (kind === 'health') return t(`home.health.${value}`)
  return value
}

function codeMark(
  t: (key: string, vars?: Record<string, string | number>) => string,
  report: HomeReport,
): string {
  const coverageExplanations = []
  if (report.coverage.untimed_code_changes > 0) {
    coverageExplanations.push(
      t('home.coverage.untimedCode', { count: report.coverage.untimed_code_changes }),
    )
  }
  if (report.coverage.missing_code_line_changes > 0) {
    coverageExplanations.push(
      t('home.coverage.missingCodeLines', { count: report.coverage.missing_code_line_changes }),
    )
  }
  return coverageExplanations.join(' ')
}
