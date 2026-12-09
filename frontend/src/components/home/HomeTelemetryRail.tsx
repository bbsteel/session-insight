import { useState } from 'react'
import type { CodingQuotaResponse, HomeCount, HomeQuery, HomeReport } from '../../api'
import { formatDate, formatNumber, useI18n } from '../../i18n'
import { getAgentLabel } from '../../sidebarRows'
import {
  safeAgentBarColor,
  totalHealthEvents,
  visibleQuotaProviders,
} from '../../homeDashboardModel'
import AgentIcon from '../AgentIcon'
import {
  remainingToneClass,
  remainingValue,
  resetValue,
  windowLabel,
} from '../quotaPresentation'
import { BentoCard, CardHeader, CoverageMark } from './HomePrimitives'

interface HomeTelemetryRailProps {
  quotas: CodingQuotaResponse | null
  quotasLoading: boolean
  health: HomeReport['health']
  projects: HomeCount[]
  agents: HomeCount[]
  query: HomeQuery
  onSelectProject: (name: string) => void
  onSelectAgent: (name: string) => void
  onToggleHealthFocus: (value: string) => void
  onOpenCodingQuotas?: () => void
}

const HEALTH = [
  ['tool_failure', 'tool_failures'],
  ['duration_spike', 'duration_spikes'],
  ['continuation_nudge', 'continuation_nudges'],
  ['missing_shutdown', 'missing_shutdowns'],
] as const

type DistributionTab = 'projects' | 'agents'

const DEFAULT_VISIBLE_PROJECTS = 7

function quotaBarColor(percent: number): string {
  if (percent <= 10) return 'bg-[var(--error)]'
  if (percent <= 25) return 'bg-[var(--warning)]'
  return 'bg-[var(--success)]'
}

export default function HomeTelemetryRail({
  quotas,
  quotasLoading,
  health,
  projects,
  agents,
  query,
  onSelectProject,
  onSelectAgent,
  onToggleHealthFocus,
  onOpenCodingQuotas,
}: HomeTelemetryRailProps) {
  const { t, locale } = useI18n()
  const [distTab, setDistTab] = useState<DistributionTab>('projects')
  const [projectsExpanded, setProjectsExpanded] = useState(false)

  const providers = visibleQuotaProviders(quotas?.providers)
  const activeProviders = providers.filter(
    provider => provider.snapshot.status === 'available' || provider.snapshot.status === 'stale',
  )
  const unavailableProviders = providers.filter(
    provider => provider.snapshot.status !== 'available' && provider.snapshot.status !== 'stale',
  )
  const healthTotal = totalHealthEvents(health)

  const maxProjectCount = Math.max(1, ...projects.map(row => row.count))
  const maxAgentCount = Math.max(1, ...agents.map(row => row.count))
  const visibleProjects = projectsExpanded ? projects : projects.slice(0, DEFAULT_VISIBLE_PROJECTS)

  return (
    <div className="space-y-4">
      {/* Coding Plan Quotas */}
      <BentoCard testId="home-quota" className="overflow-hidden">
        <CardHeader
          title={t('home.quota')}
          action={
            onOpenCodingQuotas ? (
              <button
                type="button"
                onClick={onOpenCodingQuotas}
                className="rounded-md px-2 py-1 text-meta font-medium text-[var(--accent-blue)] transition-colors hover:bg-[var(--accent-blue)]/10"
              >
                {t('home.quotaDetails')}
              </button>
            ) : undefined
          }
        />

        <div className="p-3.5">
          {quotasLoading && !quotas ? (
            <div className="space-y-2 py-1" aria-busy="true">
              <div className="h-14 animate-pulse rounded-lg bg-[var(--bg-inset)]" />
              <div className="h-7 animate-pulse rounded-lg bg-[var(--bg-inset)]" />
            </div>
          ) : !quotas ? (
            <p className="py-2 text-center text-helper text-[var(--text-muted)]">
              {t('home.quotaUnavailable')}
            </p>
          ) : providers.length === 0 ? (
            <div className="py-3 text-center">
              <p className="text-helper text-[var(--text-muted)]">{t('home.quotaEmpty')}</p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {activeProviders.map(provider => {
                const windows = provider.snapshot.windows ?? []
                return (
                  <div
                    key={provider.id}
                    className="rounded-lg border border-[var(--border-muted)] bg-[var(--bg-inset)]/45 p-2.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-helper font-semibold text-[var(--text-primary)]">
                        {t(provider.display_name_key)}
                      </span>
                      {provider.snapshot.observed_at && (
                        <span className="shrink-0 text-[10px] text-[var(--text-muted)] tabular-nums">
                          {t('home.quotaObserved', {
                            time: formatDate(locale, provider.snapshot.observed_at, {
                              month: 'short',
                              day: 'numeric',
                              hour: '2-digit',
                              minute: '2-digit',
                            }),
                          })}
                        </span>
                      )}
                    </div>

                    {windows.length === 0 ? (
                      <div className="mt-1.5 text-meta text-[var(--text-muted)]">—</div>
                    ) : (
                      <div className="mt-2 space-y-2">
                        {windows.map(window => {
                          const hasPercent = typeof window.remaining_percent === 'number'
                          const pct = hasPercent
                            ? Math.max(0, Math.min(100, window.remaining_percent!))
                            : null
                          return (
                            <div key={window.id}>
                              <div className="flex items-baseline justify-between gap-2 text-meta tabular-nums">
                                <span className="truncate text-[var(--text-secondary)]">
                                  {windowLabel(window, t)}
                                </span>
                                <span className={`shrink-0 font-mono font-semibold ${remainingToneClass(window)}`}>
                                  {remainingValue(window, locale, t)}
                                </span>
                              </div>
                              {pct !== null && (
                                <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-[var(--border-muted)]">
                                  <div
                                    className={`h-full rounded-full transition-all duration-200 ${quotaBarColor(pct)}`}
                                    style={{ width: `${pct}%` }}
                                  />
                                </div>
                              )}
                              {window.reset_at && (
                                <div className="mt-1 text-[10px] text-[var(--text-muted)]">
                                  {resetValue(window, t)}
                                </div>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )
              })}

              {unavailableProviders.length > 0 && (
                <div className="divide-y divide-[var(--border-muted)]/70 rounded-lg border border-[var(--border-muted)] bg-[var(--bg-inset)]/25">
                  {unavailableProviders.map(provider => (
                    <div
                      key={provider.id}
                      className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-meta"
                    >
                      <span className="truncate font-medium text-[var(--text-secondary)]">
                        {t(provider.display_name_key)}
                      </span>
                      <span className="shrink-0 text-[var(--text-muted)]">
                        {t('home.quotaUnavailable')}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </BentoCard>

      {/* Health Evidence 2x2 Diagnostic Grid */}
      <BentoCard testId="home-health" className="overflow-hidden">
        <CardHeader
          title={t('home.health')}
          badge={
            healthTotal === 0 ? (
              <span className="inline-flex items-center rounded-full bg-[var(--success)]/12 px-2 py-0.5 text-meta font-medium text-[var(--success)]">
                {t('home.allClear')}
              </span>
            ) : (
              <span className="inline-flex items-center rounded-full bg-[var(--warning)]/14 px-2 py-0.5 font-mono text-meta font-medium text-[var(--warning)] tabular-nums">
                {formatNumber(locale, healthTotal)}
              </span>
            )
          }
        />

        <div className="grid grid-cols-2 gap-2 p-3">
          {HEALTH.map(([value, field]) => {
            const count = health[field]
            const active = query.focusKind === 'health' && query.focusValue === value
            const hasIssues = count > 0
            return (
              <button
                key={value}
                type="button"
                aria-pressed={active}
                onClick={() => onToggleHealthFocus(value)}
                className={`flex flex-col justify-between rounded-lg border p-2.5 text-left transition-all focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-[var(--accent-blue)] ${
                  active
                    ? 'border-[var(--accent-blue)] bg-[var(--accent-blue)]/10 ring-1 ring-[var(--accent-blue)]/25'
                    : hasIssues
                      ? 'border-[var(--warning)]/30 bg-[var(--warning)]/5 hover:border-[var(--warning)]/60'
                      : 'border-[var(--border-muted)] bg-[var(--bg-inset)]/35 hover:border-[var(--border-default)]'
                }`}
              >
                <div className="flex items-start justify-between gap-1">
                  <span
                    className={`font-mono text-[18px] font-semibold leading-none tabular-nums ${
                      active
                        ? 'text-[var(--accent-blue)]'
                        : hasIssues
                          ? 'text-[var(--warning)]'
                          : 'text-[var(--text-muted)]'
                    }`}
                  >
                    {formatNumber(locale, count)}
                  </span>
                  {value === 'missing_shutdown' && (
                    <CoverageMark text={t('home.coverage.shutdown')} />
                  )}
                </div>
                <span
                  className={`mt-2 block truncate text-meta font-medium ${
                    active ? 'text-[var(--accent-blue)]' : 'text-[var(--text-secondary)]'
                  }`}
                >
                  {t(`home.health.${value}`)}
                </span>
              </button>
            )
          })}
        </div>
      </BentoCard>

      {/* Distribution: Projects & Agents */}
      <BentoCard testId="home-distribution" className="overflow-hidden">
        <CardHeader
          title={t('home.distribution')}
          action={
            <div
              className="inline-flex rounded-lg border border-[var(--border-muted)] bg-[var(--bg-inset)] p-0.5"
              role="tablist"
              aria-label={t('home.distribution')}
            >
              <DistTabButton
                active={distTab === 'projects'}
                hasFilter={Boolean(query.project)}
                label={t('home.projects')}
                count={formatNumber(locale, projects.length)}
                onClick={() => setDistTab('projects')}
              />
              <DistTabButton
                active={distTab === 'agents'}
                hasFilter={Boolean(query.agent)}
                label={t('home.agents')}
                count={formatNumber(locale, agents.length)}
                onClick={() => setDistTab('agents')}
              />
            </div>
          }
        />

        <div className="p-2.5">
          {distTab === 'projects' ? (
            projects.length === 0 ? (
              <p className="py-5 text-center text-helper text-[var(--text-muted)]">
                {t('home.noProjects')}
              </p>
            ) : (
              <>
                <ul className="space-y-1">
                  {visibleProjects.map(row => {
                    const selected = query.project === row.name
                    const pct = Math.max(4, Math.round((row.count / maxProjectCount) * 100))
                    return (
                      <li key={row.name || '(empty)'}>
                        <button
                          type="button"
                          aria-pressed={selected}
                          onClick={() => onSelectProject(row.name)}
                          className={`group relative flex w-full items-center justify-between gap-2 overflow-hidden rounded-md px-2.5 py-1.5 text-left text-helper transition-colors focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-[var(--accent-blue)] ${
                            selected
                              ? 'bg-[var(--accent-blue)]/14 text-[var(--accent-blue)] font-medium'
                              : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)]/60'
                          }`}
                        >
                          <span
                            aria-hidden="true"
                            className={`pointer-events-none absolute inset-y-0 left-0 rounded-md transition-all ${
                              selected
                                ? 'bg-[var(--accent-blue)]/16'
                                : 'bg-[var(--accent-blue)]/8 group-hover:bg-[var(--accent-blue)]/12'
                            }`}
                            style={{ width: `${pct}%` }}
                          />
                          <span className="relative truncate text-[var(--text-primary)]">
                            {row.name || '—'}
                          </span>
                          <span className="relative shrink-0 font-mono text-meta text-[var(--text-secondary)] tabular-nums">
                            {formatNumber(locale, row.count)}
                          </span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
                {projects.length > DEFAULT_VISIBLE_PROJECTS && (
                  <div className="px-2 pt-2">
                    <button
                      type="button"
                      onClick={() => setProjectsExpanded(value => !value)}
                      className="text-meta font-medium text-[var(--accent-blue)] hover:underline"
                    >
                      {projectsExpanded
                        ? t('home.showLess')
                        : t('home.showAll', { count: projects.length })}
                    </button>
                  </div>
                )}
              </>
            )
          ) : agents.length === 0 ? (
            <p className="py-5 text-center text-helper text-[var(--text-muted)]">
              {t('home.noAgents')}
            </p>
          ) : (
            <ul className="space-y-1">
              {agents.map(row => {
                const selected = query.agent === row.name
                const pct = Math.max(6, Math.round((row.count / maxAgentCount) * 100))
                const barColor = safeAgentBarColor(row.name)
                return (
                  <li key={row.name || '(empty)'}>
                    <button
                      type="button"
                      aria-pressed={selected}
                      onClick={() => onSelectAgent(row.name)}
                      className={`group relative flex w-full items-center justify-between gap-2 overflow-hidden rounded-md px-2.5 py-1.5 text-left text-helper transition-colors focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-[var(--accent-blue)] ${
                        selected
                          ? 'ring-1 ring-[var(--accent-blue)] bg-[var(--accent-blue)]/10 font-medium'
                          : 'hover:bg-[var(--bg-surface-hover)]/60'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-y-0 left-0 rounded-md opacity-12 transition-all group-hover:opacity-18"
                        style={{ width: `${pct}%`, backgroundColor: barColor }}
                      />
                      <span className="relative flex min-w-0 items-center gap-2">
                        <AgentIcon agentType={row.name} size={14} />
                        <span className="truncate text-[var(--text-primary)]">
                          {getAgentLabel(row.name)}
                        </span>
                      </span>
                      <span className="relative shrink-0 font-mono text-meta text-[var(--text-secondary)] tabular-nums">
                        {formatNumber(locale, row.count)}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </BentoCard>
    </div>
  )
}

function DistTabButton({
  active,
  hasFilter,
  label,
  count,
  onClick,
}: {
  active: boolean
  hasFilter: boolean
  label: string
  count: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-meta font-medium transition-colors ${
        active
          ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
      }`}
    >
      {hasFilter && <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent-blue)]" />}
      <span>{label}</span>
      <span className="font-mono text-[10px] text-[var(--text-muted)] tabular-nums">{count}</span>
    </button>
  )
}
