import { useState, type MouseEvent } from 'react'
import type { HomeSessionCard, HomeUnfinishedCard } from '../../api'
import { formatNumber, useI18n } from '../../i18n'
import { formatRelativeTime, getAgentLabel } from '../../sidebarRows'
import AgentIcon from '../AgentIcon'
import StarIcon from '../StarIcon'
import { BentoCard, CardHeader } from './HomePrimitives'

interface HomeSessionHubProps {
  live: HomeSessionCard[]
  unfinished: HomeUnfinishedCard[]
  recent: HomeSessionCard[]
  starred: HomeSessionCard[]
  now: number
  onOpen: (event: MouseEvent, session: HomeSessionCard) => void
}

type SessionTab = 'recent' | 'starred'

const DEFAULT_VISIBLE_SESSIONS = 8
const DEFAULT_VISIBLE_ATTENTION = 3
const WIDE_VISIBLE_ATTENTION = 6

export default function HomeSessionHub({
  live,
  unfinished,
  recent,
  starred,
  now,
  onOpen,
}: HomeSessionHubProps) {
  const { t, locale } = useI18n()
  const [tab, setTab] = useState<SessionTab>('recent')
  const [sessionsExpanded, setSessionsExpanded] = useState(false)
  const [unfinishedExpanded, setUnfinishedExpanded] = useState(false)

  const hasAttention = live.length > 0 || unfinished.length > 0
  const activeList = tab === 'recent' ? recent : starred
  const visibleSessions = sessionsExpanded ? activeList : activeList.slice(0, DEFAULT_VISIBLE_SESSIONS)
  const visibleUnfinished = unfinishedExpanded ? unfinished : unfinished.slice(0, WIDE_VISIBLE_ATTENTION)

  return (
    <div className={hasAttention ? 'grid grid-cols-1 items-start gap-4 2xl:grid-cols-2' : 'space-y-4'}>
      {hasAttention && (
        <BentoCard testId="home-attention" className="overflow-hidden">
          <CardHeader
            title={t('home.attention')}
            action={
              <div className="flex items-center gap-1.5">
                {live.length > 0 && (
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--success)]/12 px-2 py-0.5 text-meta font-medium text-[var(--success)] tabular-nums">
                    <span className="relative flex h-1.5 w-1.5">
                      <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[var(--success)] opacity-75" />
                      <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-[var(--success)]" />
                    </span>
                    {t('home.live')} {formatNumber(locale, live.length)}
                  </span>
                )}
                {unfinished.length > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-[var(--warning)]/12 px-2 py-0.5 text-meta font-medium text-[var(--warning)] tabular-nums">
                    {t('home.unfinished')} {formatNumber(locale, unfinished.length)}
                  </span>
                )}
              </div>
            }
          />

          <div className="divide-y divide-[var(--border-muted)]">
            {live.length > 0 && (
              <div className="p-2">
                {unfinished.length > 0 && (
                  <div className="px-2 pb-1 pt-0.5 text-section uppercase text-[var(--text-muted)]">
                    {t('home.live')}
                  </div>
                )}
                <ul className="space-y-0.5">
                  {live.map(session => (
                    <li key={`live:${session.agent_type}:${session.id}`}>
                      <button
                        type="button"
                        onClick={event => onOpen(event, session)}
                        className="group flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-surface-hover)]/65 focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-[var(--accent-blue)]"
                      >
                        <span className="relative flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[var(--border-muted)] bg-[var(--bg-inset)]/70">
                          <AgentIcon agentType={session.agent_type} size={15} />
                          <span className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-[var(--success)] ring-2 ring-[var(--bg-surface)]" />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-body font-medium text-[var(--text-primary)] group-hover:text-[var(--accent-blue)]">
                            {session.name || session.id}
                          </span>
                          <span className="block truncate text-meta text-[var(--text-muted)]">
                            {session.project || getAgentLabel(session.agent_type)}
                            {session.project ? ` · ${getAgentLabel(session.agent_type)}` : ''}
                          </span>
                        </span>
                        <span className="shrink-0 font-mono text-meta text-[var(--success)] tabular-nums">
                          {formatRelativeTime(session.updated_at, now, locale)}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {unfinished.length > 0 && (
              <div className="p-2">
                {live.length > 0 && (
                  <div className="px-2 pb-1 pt-0.5 text-section uppercase text-[var(--text-muted)]">
                    {t('home.unfinished')}
                  </div>
                )}
                <ul className="space-y-0.5">
                  {visibleUnfinished.map((session, idx) => (
                    <li
                      key={`unfinished:${session.agent_type}:${session.id}`}
                      className={!unfinishedExpanded && idx >= DEFAULT_VISIBLE_ATTENTION ? 'hidden 2xl:block' : ''}
                    >
                      <button
                        type="button"
                        onClick={event => onOpen(event, session)}
                        className="group flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-[var(--bg-surface-hover)]/65 focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-[var(--accent-blue)]"
                      >
                        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[var(--warning)]/25 bg-[var(--warning)]/8">
                          <AgentIcon agentType={session.agent_type} size={15} />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-body font-medium text-[var(--text-primary)] group-hover:text-[var(--accent-blue)]">
                            {session.name || session.id}
                          </span>
                          <span className="mt-0.5 flex flex-wrap items-center gap-1 text-meta text-[var(--text-muted)]">
                            {session.reasons.map(reason => (
                              <span
                                key={reason}
                                className="inline-flex items-center rounded bg-[var(--warning)]/12 px-1.5 py-0.5 text-[10px] font-medium leading-none text-[var(--warning)]"
                              >
                                {t(`home.reason.${reason}`)}
                              </span>
                            ))}
                            <span className="truncate">
                              {session.project || getAgentLabel(session.agent_type)}
                            </span>
                          </span>
                        </span>
                        <span className="shrink-0 font-mono text-meta text-[var(--text-muted)] tabular-nums">
                          {formatRelativeTime(session.updated_at, now, locale)}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
                {unfinished.length > DEFAULT_VISIBLE_ATTENTION && (
                  <div
                    className={`px-2 pt-1.5 ${
                      unfinished.length <= WIDE_VISIBLE_ATTENTION ? '2xl:hidden' : ''
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setUnfinishedExpanded(value => !value)}
                      className="text-meta font-medium text-[var(--accent-blue)] hover:underline"
                    >
                      {unfinishedExpanded
                        ? t('home.showLess')
                        : t('home.showAll', { count: unfinished.length })}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </BentoCard>
      )}

      <BentoCard testId="home-sessions" className="overflow-hidden">
        <CardHeader
          title={t('home.sessions')}
          badge={
            !hasAttention ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-[var(--success)]/12 px-2 py-0.5 text-meta font-medium text-[var(--success)]">
                <span className="h-1.5 w-1.5 rounded-full bg-[var(--success)]" />
                {t('home.allClear')}
              </span>
            ) : undefined
          }
          action={
            <div
              className="inline-flex rounded-lg border border-[var(--border-muted)] bg-[var(--bg-inset)] p-0.5"
              role="tablist"
              aria-label={t('home.sessions')}
            >
              <SessionTabButton
                active={tab === 'recent'}
                label={t('home.recent')}
                count={formatNumber(locale, recent.length)}
                onClick={() => {
                  setTab('recent')
                  setSessionsExpanded(false)
                }}
              />
              <SessionTabButton
                active={tab === 'starred'}
                label={t('home.starred')}
                count={formatNumber(locale, starred.length)}
                onClick={() => {
                  setTab('starred')
                  setSessionsExpanded(false)
                }}
              />
            </div>
          }
        />

        {activeList.length === 0 ? (
          <div className="px-4 py-8 text-center text-helper text-[var(--text-muted)]">
            {tab === 'recent' ? t('home.noRecent') : t('home.noStarred')}
          </div>
        ) : (
          <>
            <ul className="divide-y divide-[var(--border-muted)]/70">
              {visibleSessions.map(session => (
                <li key={`${tab}:${session.agent_type}:${session.id}`}>
                  <button
                    type="button"
                    onClick={event => onOpen(event, session)}
                    className="group flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-[var(--bg-surface-hover)]/55 focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--accent-blue)]"
                  >
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[var(--border-muted)] bg-[var(--bg-inset)]/60">
                      <AgentIcon agentType={session.agent_type} size={15} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate text-body font-medium text-[var(--text-primary)] group-hover:text-[var(--accent-blue)]">
                          {session.name || session.id}
                        </span>
                        {session.bookmarked && (
                          <StarIcon size={12} filled className="shrink-0 text-[var(--accent-amber)]" />
                        )}
                      </span>
                      <span className="mt-0.5 flex items-center gap-1.5 text-meta text-[var(--text-muted)]">
                        {session.project && (
                          <span className="truncate text-[var(--text-secondary)]">{session.project}</span>
                        )}
                        {session.project && <span aria-hidden="true">·</span>}
                        <span className="shrink-0">{getAgentLabel(session.agent_type)}</span>
                      </span>
                    </span>
                    <span className="shrink-0 font-mono text-meta text-[var(--text-muted)] tabular-nums">
                      {formatRelativeTime(session.updated_at, now, locale)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>

            {activeList.length > DEFAULT_VISIBLE_SESSIONS && (
              <div className="border-t border-[var(--border-muted)] bg-[var(--bg-inset)]/35 px-4 py-2">
                <button
                  type="button"
                  onClick={() => setSessionsExpanded(value => !value)}
                  className="text-meta font-medium text-[var(--accent-blue)] hover:underline"
                >
                  {sessionsExpanded
                    ? t('home.showLess')
                    : t('home.showAll', { count: activeList.length })}
                </button>
              </div>
            )}
          </>
        )}
      </BentoCard>
    </div>
  )
}

function SessionTabButton({
  active,
  label,
  count,
  onClick,
}: {
  active: boolean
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
      className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-meta font-medium transition-colors ${
        active
          ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
      }`}
    >
      <span>{label}</span>
      <span
        className={`rounded px-1 py-0.25 font-mono text-[10px] tabular-nums ${
          active
            ? 'bg-[var(--bg-inset)] text-[var(--text-secondary)]'
            : 'text-[var(--text-muted)]'
        }`}
      >
        {count}
      </span>
    </button>
  )
}
