import { useEffect, useMemo, useRef, useState } from 'react'
import { fetchIndexStatus, fetchUnifiedSearch, type IndexStatus } from '../api'
import type { ChangedFileChangeRequestMatch, ChangeRequestSearchHit, SearchResult, UnifiedSearchResponse } from '../types'
import { emptyUnifiedSearchResponse, flattenUnifiedResults, unifiedGroups, type UnifiedRow } from '../unifiedSearch'
import AgentIcon from './AgentIcon'
import AISettingsModal from './AISettingsModal'
import ChangeRequestLookupDialog from './ChangeRequestLookupDialog'
import SettingsDialog from './SettingsDialog'
import CodingQuotaPreview from './CodingQuotaPreview'
import { LanguageSwitch } from './LanguageSwitch'
import { ThemeSwitch } from './ThemeToggle'
import { formatRelativeTime, useI18n, type Locale } from '../i18n'
import { openOnModifiedClick, openSessionInNewTab } from '../sessionLink'

// Backend enumerations that have translated labels. Unknown values fall back
// to the raw stored value instead of rendering a missing translation key.
const KNOWN_FILE_STATUSES = new Set(['added', 'modified', 'deleted', 'renamed', 'copied'])
const KNOWN_PROVIDERS = new Set([
  'github', 'gitlab', 'gitea', 'forgejo', 'bitbucket_cloud', 'bitbucket_data_center', 'azure_devops', 'gerrit',
])
const KNOWN_LIFECYCLE_STATES = new Set(['open', 'merged', 'closed', 'abandoned', 'unknown'])
const KNOWN_EVIDENCE_STATES = new Set(['exact', 'estimated', 'missing', 'unavailable'])
const KNOWN_CACHE_STATES = new Set(['stale', 'unavailable', 'offline'])
const KNOWN_TOOL_OPERATIONS = new Set(['create', 'modify', 'delete', 'rename', 'read'])

const HISTORY_KEY = 'search-history'
const HISTORY_LIMIT_KEY = 'search-history-limit'
const DEFAULT_HISTORY_LIMIT = 10

interface HistoryEntry {
  query: string
  pinned: boolean
  ts: number
}

function readHistory(): HistoryEntry[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (e): e is HistoryEntry => typeof e?.query === 'string' && typeof e?.ts === 'number',
    )
  } catch {
    return []
  }
}

function writeHistory(entries: HistoryEntry[]): void {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(entries))
  } catch {
    // Storage is optional; keep the in-memory UI state working.
  }
}

function readHistoryLimit(): number {
  try {
    const n = parseInt(localStorage.getItem(HISTORY_LIMIT_KEY) ?? '', 10)
    if (Number.isFinite(n) && n >= 1 && n <= 50) return n
  } catch {
    // fall through to default
  }
  return DEFAULT_HISTORY_LIMIT
}

// 钉住的不占 x 条配额；未钉住的按时间保留最近 limit 条
function sortAndTrim(entries: HistoryEntry[], limit: number): HistoryEntry[] {
  const pinned = entries.filter(e => e.pinned).sort((a, b) => b.ts - a.ts)
  const unpinned = entries
    .filter(e => !e.pinned)
    .sort((a, b) => b.ts - a.ts)
    .slice(0, limit)
  return [...pinned, ...unpinned]
}

function relTime(iso: string, locale: Locale): string {
  if (!iso) return ''
  const diff = Date.now() - new Date(iso).getTime()
  if (!Number.isFinite(diff) || diff < 0) return ''
  const minutes = Math.floor(diff / 60000)
  if (minutes < 1) return formatRelativeTime(locale, 0)
  if (minutes < 60) return formatRelativeTime(locale, -minutes, 'minute')
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return formatRelativeTime(locale, -hours, 'hour')
  const days = Math.floor(hours / 24)
  if (days < 30) return formatRelativeTime(locale, -days, 'day')
  return new Date(iso).toLocaleDateString(locale)
}

function HighlightedSnippet({ text, query }: { text: string; query: string }) {
  const q = query.trim().toLowerCase()
  if (!q) return <>{text}</>
  const lower = text.toLowerCase()
  const parts: React.ReactNode[] = []
  let i = 0
  for (;;) {
    const idx = lower.indexOf(q, i)
    if (idx < 0) break
    if (idx > i) parts.push(text.slice(i, idx))
    parts.push(
      <mark
        key={idx}
        className="rounded-[3px] bg-[var(--accent-blue)]/15 px-0.5 font-medium text-[var(--accent-blue)]"
      >
        {text.slice(idx, idx + q.length)}
      </mark>,
    )
    i = idx + q.length
  }
  parts.push(text.slice(i))
  return <>{parts}</>
}

function PinIcon({ filled }: { filled?: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 17v5" />
      <path d="M9 3h6l-1 7 3 2v2H7v-2l3-2-1-7z" />
    </svg>
  )
}

function ClockIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  )
}

function QuotaIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 19V5" />
      <path d="M4 19h16" />
      <rect x="7" y="12" width="2.5" height="5" rx="0.5" />
      <rect x="11" y="9" width="2.5" height="8" rx="0.5" />
      <rect x="15" y="6" width="2.5" height="11" rx="0.5" />
    </svg>
  )
}

export default function GlobalSearch({ onSelect, onOpenCodingQuotas }: {
  onSelect?: (id: string, agentType?: string, focusSidebar?: boolean, searchQuery?: string, rootRef?: { id: string; agentType: string; name: string }) => void
  onOpenCodingQuotas?: () => void
}) {
  const { locale, t } = useI18n()
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<UnifiedSearchResponse>(emptyUnifiedSearchResponse())
  // Change-request hits open the existing PR/MR lookup dialog on their URL.
  const [lookupReference, setLookupReference] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [indexStatus, setIndexStatus] = useState<IndexStatus | null>(null)
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const [history, setHistory] = useState<HistoryEntry[]>([])
  const [historyLimit, setHistoryLimit] = useState(readHistoryLimit)
  const [showSettings, setShowSettings] = useState(false)
  const [showAISettings, setShowAISettings] = useState(false)
  const [returnToSettingsAfterAISettings, setReturnToSettingsAfterAISettings] = useState(false)
  // 侧边栏版本号点击 ⓘ 时经 si-open-settings 事件要求定位到「关于」Tab；
  // 关闭后复位，避免下次从齿轮按钮打开还停在「关于」。
  const [settingsInitialTab, setSettingsInitialTab] = useState<'about' | undefined>(undefined)
  const inputRef = useRef<HTMLInputElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const debounceRef = useRef<ReturnType<typeof setTimeout>>()

  // Other views (e.g. the session analysis panel's provider guidance) open
  // the AI provider modal through this event. Closing it must return to the
  // view that launched it, not to the general settings dialog.
  useEffect(() => {
    const open = () => {
      setReturnToSettingsAfterAISettings(false)
      setShowAISettings(true)
    }
    window.addEventListener('si-open-ai-settings', open)
    return () => window.removeEventListener('si-open-ai-settings', open)
  }, [])

  // 侧边栏 footer 的版本号/ⓘ 通过该事件打开设置弹窗（可指定定位 Tab）。
  useEffect(() => {
    const open = (e: Event) => {
      const tab = (e as CustomEvent<{ tab?: string }>).detail?.tab
      setSettingsInitialTab(tab === 'about' ? 'about' : undefined)
      setShowSettings(true)
    }
    window.addEventListener('si-open-settings', open)
    return () => window.removeEventListener('si-open-settings', open)
  }, [])

  const isMac = typeof navigator !== 'undefined' && /Mac|iPod|iPhone|iPad/.test(navigator.platform)
  const isHistoryMode = !query.trim()
  const visibleHistory = sortAndTrim(history, historyLimit)
  const rows = useMemo(() => flattenUnifiedResults(results), [results])
  const rowIndexByKey = useMemo(() => new Map(rows.map((row, index) => [row.key, index])), [rows])
  const listLength = isHistoryMode ? visibleHistory.length : rows.length

  // Poll indexer progress: fast while running, slow when idle (to catch the next cycle).
  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = () => {
      fetchIndexStatus()
        .then(s => {
          if (cancelled) return
          setIndexStatus(s)
          const ms = s.state === 'running' ? 400 : 4000
          timer = setTimeout(tick, ms)
        })
        .catch(() => {
          if (cancelled) return
          timer = setTimeout(tick, 8000)
        })
    }
    tick()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [])

  useEffect(() => {
    if (!query.trim()) {
      setResults(emptyUnifiedSearchResponse())
      setLoading(false)
      return
    }
    setLoading(true)
    debounceRef.current = setTimeout(() => {
      fetchUnifiedSearch(query.trim())
        .then(data => { setResults(data); setOpen(true); setActiveIndex(-1) })
        .catch(() => setResults(emptyUnifiedSearchResponse()))
        .finally(() => setLoading(false))
    }, 250)
    return () => clearTimeout(debounceRef.current)
  }, [query])

  const indexing = indexStatus?.state === 'running'
  const indexLabel = indexing
    ? t('search.indexing', { percent: Math.min(100, Math.max(0, indexStatus?.percent ?? 0)) }) +
      (indexStatus && indexStatus.total > 0 ? ` (${indexStatus.done}/${indexStatus.total})` : '')
    : indexStatus?.message === 'completed_with_errors'
      ? t('search.indexCompleteWithErrors')
      : null
  const searchPlaceholder = indexing
    ? indexLabel!
    : t('search.placeholder', { shortcut: isMac ? '⌘K' : 'Ctrl+K' })
  // Polite live region: announce progress even when the dropdown is closed.
  const indexAriaLive = indexing
    ? indexLabel
    : indexStatus?.message === 'completed_with_errors'
      ? t('search.indexCompleteWithErrors')
      : indexStatus?.message === 'ready' && (indexStatus.total ?? 0) > 0
        ? t('search.indexReady')
        : ''

  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', handleClick)
    return () => document.removeEventListener('mousedown', handleClick)
  }, [])

  const persistHistory = (entries: HistoryEntry[]) => {
    const trimmed = sortAndTrim(entries, historyLimit)
    setHistory(trimmed)
    writeHistory(trimmed)
  }

  const recordQuery = (q: string) => {
    const trimmed = q.trim()
    if (!trimmed) return
    const existing = history.find(e => e.query === trimmed)
    const rest = history.filter(e => e.query !== trimmed)
    persistHistory([{ query: trimmed, pinned: existing?.pinned ?? false, ts: Date.now() }, ...rest])
  }

  const togglePin = (q: string) => {
    persistHistory(history.map(e => (e.query === q ? { ...e, pinned: !e.pinned } : e)))
  }

  const removeEntry = (q: string) => {
    persistHistory(history.filter(e => e.query !== q))
  }

  const clearHistory = () => {
    setHistory([])
    writeHistory([])
  }

  const updateLimit = (n: number) => {
    const clamped = Math.min(50, Math.max(1, Math.round(n) || DEFAULT_HISTORY_LIMIT))
    setHistoryLimit(clamped)
    try {
      localStorage.setItem(HISTORY_LIMIT_KEY, String(clamped))
    } catch {
      // Storage is optional
    }
    const trimmed = sortAndTrim(history, clamped)
    setHistory(trimmed)
    writeHistory(trimmed)
  }

  const openDropdown = () => {
    if (isHistoryMode) {
      const entries = readHistory()
      setHistory(entries)
      setActiveIndex(-1)
      if (entries.length > 0) setOpen(true)
    } else if (rows.length > 0) {
      setOpen(true)
    }
  }

  const closeDropdown = () => {
    setOpen(false)
    setQuery('')
  }

  const openSessionRow = (result: SearchResult) => {
    // Include the agent because session IDs are only unique within an agent.
    // It also lets the sidebar reveal and focus the exact result.
    // Subagent hits carry their root ancestor: the sidebar lists roots only,
    // so its landing target is the root while the main view opens the child.
    const rootRef = result.is_subagent && result.root_session_id && result.root_agent_type
      ? { id: result.root_session_id, agentType: result.root_agent_type, name: result.root_session_name ?? '' }
      : undefined
    onSelect?.(result.session_id, result.agent_type, true, query.trim(), rootRef)
  }

  const selectRow = (row: UnifiedRow) => {
    recordQuery(query)
    switch (row.kind) {
      case 'session':
        openSessionRow(row.session)
        break
      case 'file-session':
      case 'tool-path':
        // The sidebar filter cannot express a path query, so it is left alone.
        onSelect?.(row.session.session_id, row.session.agent_type, true)
        break
      case 'file-change':
      case 'change':
        setLookupReference(row.change.web_url)
        break
      case 'resolve-change':
        setLookupReference(row.reference)
        break
    }
    closeDropdown()
  }

  const selectHistory = (q: string) => {
    setQuery(q)
    inputRef.current?.focus()
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      setOpen(false)
      inputRef.current?.blur()
      return
    }
    if (!open || listLength === 0) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIndex(i => Math.min(i + 1, listLength - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIndex(i => Math.max(i - 1, 0))
    } else if (e.key === 'Enter' && activeIndex >= 0) {
      e.preventDefault()
      if (isHistoryMode) {
        selectHistory(visibleHistory[activeIndex].query)
      } else if (e.metaKey || e.ctrlKey) {
        const row = rows[activeIndex]
        if (row.kind === 'session' || row.kind === 'file-session' || row.kind === 'tool-path') {
          openSessionInNewTab(row.session.agent_type, row.session.session_id)
        }
      } else {
        selectRow(rows[activeIndex])
      }
    }
  }

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((isMac ? e.metaKey : e.ctrlKey) && e.key === 'k') { e.preventDefault(); inputRef.current?.focus() }
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [isMac])

  const groups = useMemo(() => unifiedGroups(results), [results])
  const resolveRow = useMemo(
    () => rows.find((row): row is Extract<UnifiedRow, { kind: 'resolve-change' }> => row.kind === 'resolve-change') ?? null,
    [rows],
  )

  const rowClassName = (index: number) =>
    `w-full border-b border-[var(--border-muted)] px-3 py-2 text-left transition-colors duration-fast last:border-b-0 ${
      index === activeIndex ? 'bg-[var(--accent-blue)]/10' : 'hover:bg-[var(--bg-surface-hover)]'
    }`

  const fileStatusLabel = (status: string) =>
    KNOWN_FILE_STATUSES.has(status) ? t(`search.file.status.${status}`) : status

  const providerLabel = (provider: string) =>
    KNOWN_PROVIDERS.has(provider) ? t(`git.provider.${provider}`) : provider

  const lifecycleLabel = (state: string) =>
    KNOWN_LIFECYCLE_STATES.has(state) ? t(`git.lifecycle.${state}`) : state

  const evidenceStateLabel = (state: string) =>
    KNOWN_EVIDENCE_STATES.has(state) ? t(`git.state.${state}`) : state

  const cacheStateLabel = (state: string) =>
    KNOWN_CACHE_STATES.has(state) ? t(`search.change.cache.${state}`) : ''

  const renderSessionRow = (row: Extract<UnifiedRow, { kind: 'session' }>) => {
    const { key, session: r } = row
    const index = rowIndexByKey.get(key) ?? -1
    return (
      <div key={key} className="group relative">
        <button
          onClick={(e) => {
            if (openOnModifiedClick(e, r.agent_type, r.session_id)) return
            selectRow(row)
          }}
          onAuxClick={(e) => { openOnModifiedClick(e, r.agent_type, r.session_id) }}
          onMouseEnter={() => setActiveIndex(index)}
          className={`${rowClassName(index)} pr-8`}
          data-testid="search-session-hit"
        >
          <div className="flex items-center gap-1.5">
            <AgentIcon agentType={r.agent_type} size={14} />
            <span className="min-w-0 flex-1 truncate text-helper text-[var(--text-primary)]">
              {r.name || r.session_id}
            </span>
            {r.is_subagent && (
              <span
                className="flex-shrink-0 rounded border border-[var(--accent-blue)]/40 bg-[var(--accent-blue)]/10 px-1.5 text-meta text-[var(--accent-blue)]"
                data-testid="search-hit-subagent"
                title={r.root_session_name ? t('search.subagentOf', { name: r.root_session_name }) : t('search.subagent')}
              >
                {t('search.subagent')}
              </span>
            )}
            {(r.source_missing || r.stale) && (
              <span
                className="flex-shrink-0 rounded border border-[var(--error)]/40 bg-[var(--error)]/10 px-1.5 text-meta text-[var(--error)]"
                data-testid="search-hit-historical"
                title={t('record.search.historical')}
              >
                {t('record.search.historical')}
              </span>
            )}
            {r.project && (
              <span className="max-w-[120px] flex-shrink-0 truncate rounded border border-[var(--border-muted)] bg-[var(--bg-inset)] px-1.5 text-meta text-[var(--text-secondary)]">
                {r.project}
              </span>
            )}
            {r.updated_at && (
              <span className="flex-shrink-0 text-meta text-[var(--text-muted)]">{relTime(r.updated_at, locale)}</span>
            )}
          </div>
          <div className="mt-0.5 line-clamp-2 pl-[20px] text-helper break-words text-[var(--text-secondary)]">
            <HighlightedSnippet text={r.match} query={query} />
          </div>
        </button>
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); openSessionInNewTab(r.agent_type, r.session_id) }}
          tabIndex={-1}
          className="absolute right-1.5 top-1.5 flex h-5 w-5 items-center justify-center rounded-sm text-[var(--text-muted)] opacity-0 transition-opacity duration-fast hover:bg-[var(--bg-inset)] hover:text-[var(--text-primary)] group-hover:opacity-100 group-focus-within:opacity-100"
          aria-label={t('session.openInNewTab')}
          title={t('session.openInNewTab')}
          data-testid="search-open-new-tab"
        >
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
            <polyline points="15 3 21 3 21 9" />
            <line x1="10" y1="14" x2="21" y2="3" />
          </svg>
        </button>
      </div>
    )
  }

  const renderFileSessionRow = (row: Extract<UnifiedRow, { kind: 'file-session' }>) => {
    const index = rowIndexByKey.get(row.key) ?? -1
    const session = row.session
    return (
      <div key={row.key} className="group relative">
        <button
          onClick={() => selectRow(row)}
          onMouseEnter={() => setActiveIndex(index)}
          className={rowClassName(index)}
          data-testid="search-file-session-hit"
        >
          <div
            className="truncate font-mono text-meta text-[var(--text-secondary)]"
            title={row.path}
            data-testid="search-file-path"
          >
            {row.path}
          </div>
          <div className="mt-0.5 flex items-center gap-1.5">
            <AgentIcon agentType={session.agent_type} size={14} />
            <span className="min-w-0 flex-1 truncate text-helper text-[var(--text-primary)]">
              {session.session_name || session.session_id}
            </span>
            <span
              className="flex-shrink-0 rounded border border-[var(--border-muted)] bg-[var(--bg-inset)] px-1.5 text-meta text-[var(--text-secondary)]"
              data-testid="search-file-status"
            >
              {fileStatusLabel(session.status)}
            </span>
            <span
              className={`flex-shrink-0 rounded border px-1.5 text-meta ${
                session.evidence_state === 'exact'
                  ? 'border-[var(--accent-green)]/30 text-[var(--accent-green)]'
                  : 'border-[var(--warning)]/30 text-[var(--warning)]'
              }`}
              data-testid="search-file-evidence-state"
            >
              {evidenceStateLabel(session.evidence_state)}
            </span>
            {session.updated_at && (
              <span className="flex-shrink-0 text-meta text-[var(--text-muted)]">{relTime(session.updated_at, locale)}</span>
            )}
          </div>
          {session.old_path && (
            <div className="mt-0.5 truncate pl-[20px] text-helper text-[var(--text-secondary)]">
              {t('search.file.renamedFrom', { path: session.old_path })}
            </div>
          )}
        </button>
      </div>
    )
  }

  const toolOperationLabel = (operation: string) =>
    KNOWN_TOOL_OPERATIONS.has(operation) ? t(`search.toolPath.operation.${operation}`) : operation

  const renderToolPathRow = (row: Extract<UnifiedRow, { kind: 'tool-path' }>) => {
    const index = rowIndexByKey.get(row.key) ?? -1
    const session = row.session
    return (
      <div key={row.key} className="group relative">
        <button
          onClick={() => selectRow(row)}
          onMouseEnter={() => setActiveIndex(index)}
          className={rowClassName(index)}
          data-testid="search-tool-path-hit"
        >
          <div
            className="truncate font-mono text-meta text-[var(--text-secondary)]"
            title={row.path}
            data-testid="search-tool-path-path"
          >
            {row.path}
          </div>
          <div className="mt-0.5 flex items-center gap-1.5">
            <AgentIcon agentType={session.agent_type} size={14} />
            <span className="min-w-0 flex-1 truncate text-helper text-[var(--text-primary)]">
              {session.session_name || session.session_id}
            </span>
            {session.operations.map(operation => (
              <span
                key={operation}
                className="flex-shrink-0 rounded border border-[var(--border-muted)] bg-[var(--bg-inset)] px-1.5 text-meta text-[var(--text-secondary)]"
                data-testid="search-tool-path-operation"
              >
                {toolOperationLabel(operation)}
              </span>
            ))}
            {session.updated_at && (
              <span className="flex-shrink-0 text-meta text-[var(--text-muted)]">{relTime(session.updated_at, locale)}</span>
            )}
          </div>
          <div className="mt-0.5 truncate pl-[20px] text-meta text-[var(--text-secondary)]">
            {session.tools.length > 0 ? t('search.toolPath.tools', { tools: session.tools.join(', ') }) : ''}
            {session.previous_path ? ` · ${t('search.file.renamedFrom', { path: session.previous_path })}` : ''}
          </div>
        </button>
      </div>
    )
  }

  const renderChangeRowBody = (
    change: ChangeRequestSearchHit | ChangedFileChangeRequestMatch,
    counts?: { linked: number; created: number; provider: string },
  ) => (
    <>
      <div className="flex items-center gap-1.5">
        <span className="flex-shrink-0 font-mono text-meta text-[var(--text-secondary)]">#{change.display_number}</span>
        <span className="min-w-0 flex-1 truncate text-helper text-[var(--text-primary)]">
          {change.title || change.web_url}
        </span>
        {change.lifecycle_state && (
          <span className="flex-shrink-0 rounded border border-[var(--border-muted)] bg-[var(--bg-inset)] px-1.5 text-meta text-[var(--text-secondary)]">
            {lifecycleLabel(change.lifecycle_state)}
          </span>
        )}
        {cacheStateLabel(change.cache_state) && (
          <span
            className="flex-shrink-0 rounded border border-[var(--warning)]/30 px-1.5 text-meta text-[var(--warning)]"
            data-testid="search-change-cache-state"
          >
            {cacheStateLabel(change.cache_state)}
          </span>
        )}
      </div>
      {counts && (
        <div className="mt-0.5 flex items-center gap-2 pl-[20px] text-meta text-[var(--text-secondary)]">
          <span>{providerLabel(counts.provider)}</span>
          {counts.linked > 0 && <span>{t('search.change.linked', { count: counts.linked })}</span>}
          {counts.created > 0 && <span>{t('search.change.created', { count: counts.created })}</span>}
        </div>
      )}
    </>
  )

  const renderResolveChangeRow = (row: Extract<UnifiedRow, { kind: 'resolve-change' }>) => {
    const index = rowIndexByKey.get(row.key) ?? -1
    return (
      <div key={row.key} className="group relative">
        <button
          onClick={() => selectRow(row)}
          onMouseEnter={() => setActiveIndex(index)}
          className={rowClassName(index)}
          data-testid="search-resolve-change"
        >
          <div className="flex items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate text-helper text-[var(--accent-blue)]">
              {t('search.change.resolve', { reference: row.reference })}
            </span>
          </div>
          <div className="mt-0.5 truncate pl-[20px] text-meta text-[var(--text-secondary)]">
            {t('search.change.resolveHelp')}
          </div>
        </button>
      </div>
    )
  }

  const renderFileChangeRow = (row: Extract<UnifiedRow, { kind: 'file-change' }>) => {
    const index = rowIndexByKey.get(row.key) ?? -1
    return (
      <div key={row.key} className="group relative">
        <button
          onClick={() => selectRow(row)}
          onMouseEnter={() => setActiveIndex(index)}
          className={rowClassName(index)}
          title={t('search.change.open')}
          data-testid="search-file-change-hit"
        >
          <div
            className="truncate font-mono text-meta text-[var(--text-secondary)]"
            title={row.path}
            data-testid="search-file-path"
          >
            {row.path}
          </div>
          <div className="mt-0.5">{renderChangeRowBody(row.change)}</div>
        </button>
      </div>
    )
  }

  const renderChangeRow = (row: Extract<UnifiedRow, { kind: 'change' }>) => {
    const { key, change } = row
    const index = rowIndexByKey.get(key) ?? -1
    return (
      <div key={key} className="group relative">
        <button
          onClick={() => selectRow(row)}
          onMouseEnter={() => setActiveIndex(index)}
          className={rowClassName(index)}
          title={t('search.change.open')}
          data-testid="search-change-hit"
        >
          {renderChangeRowBody(change, {
            linked: change.linked_sessions,
            created: change.creation_sessions,
            provider: change.provider,
          })}
        </button>
      </div>
    )
  }

  return (
    <>
    {/* relative + sticky+1: z-index needs a position, and the session toolbar
        is a later sibling at --z-sticky, so the same token covers this overflow. */}
    <header
      className="relative flex-shrink-0 border-b border-[var(--border-default)] bg-[var(--bg-surface)] flex items-center gap-2 px-3"
      style={{ height: '40px', zIndex: 'calc(var(--z-sticky) + 1)' }}
    >
      <div ref={containerRef} className="relative w-full max-w-[420px]">
        <input
          ref={inputRef}
          type="search"
          placeholder={searchPlaceholder}
          value={query}
          onChange={e => setQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          onFocus={openDropdown}
          onClick={openDropdown}
          className="h-[34px] w-full rounded-md border border-[var(--border-default)] bg-[var(--bg-inset)] px-3 text-body text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-blue)] focus:outline-hidden focus:ring-2 focus:ring-[var(--accent-blue)]/20 focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--bg-primary)]"
          aria-label={t('common.search')}
          data-testid="global-search-input"
        />
        {indexing && (
          <div
            className="pointer-events-none absolute bottom-0 left-0 h-0.5 rounded-b-md bg-[var(--accent-blue)] transition-[width] duration-300"
            style={{ width: `${Math.min(100, Math.max(2, indexStatus?.percent ?? 0))}%` }}
            aria-hidden="true"
          />
        )}
        {/* Always mounted so screen readers hear index progress without opening the dropdown. */}
        <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {indexAriaLive}
        </div>
        {open && (
          <div
            className="absolute top-full left-0 right-0 mt-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-lg z-[var(--z-dropdown)] max-h-[400px] overflow-y-auto"
            data-testid="global-search-dropdown"
          >
            {indexLabel && (
              <div className="border-b border-[var(--border-muted)] px-3 py-1.5 text-meta text-[var(--text-muted)]">
                {indexLabel}
                {indexing && <span className="ml-1 text-[var(--text-muted)]">· {t('search.partialAvailable')}</span>}
              </div>
            )}
            {isHistoryMode ? (
              <>
                <div
                  className="sticky top-0 bg-[var(--bg-surface)] px-3 pt-2 pb-1 text-meta font-medium uppercase tracking-wide text-[var(--text-muted)]"
                  data-testid="global-search-recent-label"
                >
                  {t('search.recent')}
                </div>
                {visibleHistory.map((entry, i) => (
                  <div
                    key={entry.query}
                    onMouseEnter={() => setActiveIndex(i)}
                    className={`group flex w-full items-center gap-2 px-3 py-1.5 transition-colors duration-fast ${
                      i === activeIndex ? 'bg-[var(--accent-blue)]/10' : ''
                    }`}
                  >
                    <span className={`flex-shrink-0 ${entry.pinned ? 'text-[var(--accent-blue)]' : 'text-[var(--text-muted)]'}`}>
                      {entry.pinned ? <PinIcon filled /> : <ClockIcon />}
                    </span>
                    <button
                      onClick={() => selectHistory(entry.query)}
                      className="min-w-0 flex-1 truncate text-left text-helper text-[var(--text-primary)]"
                    >
                      {entry.query}
                    </button>
                    <span className="flex flex-shrink-0 items-center gap-0.5 opacity-0 transition-opacity duration-fast group-hover:opacity-100">
                      <button
                        onClick={e => { e.stopPropagation(); togglePin(entry.query) }}
                        title={entry.pinned ? t('search.unpin') : t('search.pin')}
                        aria-label={entry.pinned ? t('search.unpin') : t('search.pin')}
                        className={`flex h-5 w-5 items-center justify-center rounded hover:bg-[var(--bg-surface-hover)] ${
                          entry.pinned ? 'text-[var(--accent-blue)]' : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        <PinIcon filled={entry.pinned} />
                      </button>
                      <button
                        onClick={e => { e.stopPropagation(); removeEntry(entry.query) }}
                        title={t('search.delete')}
                        aria-label={t('search.delete')}
                        className="flex h-5 w-5 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]"
                      >
                        ✕
                      </button>
                    </span>
                  </div>
                ))}
              </>
            ) : (
              <>
                {loading && rows.length === 0 && <div className="px-3 py-2 text-helper text-[var(--text-muted)]">{t('search.searching')}</div>}
                {!loading && rows.length === 0 && <div className="px-3 py-2 text-helper text-[var(--text-muted)]">{t('search.noMatches')}</div>}
                {groups.map(group => (
                  <div key={group.id} data-testid={`search-group-${group.id}`}>
                    <div
                      className="sticky top-0 bg-[var(--bg-surface)] px-3 pt-2 pb-1 text-meta font-medium uppercase tracking-wide text-[var(--text-muted)]"
                      data-testid={`search-group-header-${group.id}`}
                    >
                      {t(`search.group.${group.id}`)} · {group.rows.length}
                    </div>
                    {group.rows.map(row => {
                      switch (row.kind) {
                        case 'session': return renderSessionRow(row)
                        case 'file-session': return renderFileSessionRow(row)
                        case 'tool-path': return renderToolPathRow(row)
                        case 'file-change': return renderFileChangeRow(row)
                        case 'change': return renderChangeRow(row)
                        default: return null
                      }
                    })}
                  </div>
                ))}
                {resolveRow && renderResolveChangeRow(resolveRow)}
              </>
            )}
          </div>
        )}
      </div>
      <div className="flex flex-shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={() => { window.location.hash = '/snippets' }}
          className="h-7 rounded-md border border-[var(--border-default)] px-1.5 text-meta font-medium text-[var(--text-secondary)] hover:border-[var(--accent-blue)]/50 hover:bg-[var(--accent-blue)]/10 hover:text-[var(--accent-blue)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
          title={t('snippets.open')}
          data-testid="global-snippets"
        >
          {t('snippets.open')}
        </button>
        <button
          type="button"
          onClick={() => window.dispatchEvent(new Event('si-open-export-import'))}
          aria-label={t('sidebar.exportImport')}
          title={t('sidebar.exportImport')}
          className="w-7 h-7 flex flex-shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] transition-colors duration-fast focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
          data-testid="global-export-import"
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 3v12" />
            <polyline points="7 10 12 15 17 10" />
            <path d="M4 21h16" />
          </svg>
        </button>
      </div>
      <div className="ml-auto flex items-center gap-1.5">
        {onOpenCodingQuotas && (
          <CodingQuotaPreview icon={<QuotaIcon />} onOpen={onOpenCodingQuotas} />
        )}
        <LanguageSwitch />
        <ThemeSwitch />
        <div className="relative">
          <button
            onClick={() => setShowSettings(true)}
            className={`inline-flex h-7 w-auto items-center gap-1 rounded-md px-1.5 text-nav focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)] ${
              showSettings
                ? 'bg-[var(--bg-surface-hover)] text-[var(--text-primary)]'
                : 'text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
            }`}
            title={t('settings.title')}
            aria-label={t('settings.title')}
          >
            <span aria-hidden="true">⚙</span>
            <span>{t('settings.title')}</span>
          </button>
        </div>
      </div>
    </header>
    {showSettings && (
      <SettingsDialog
        open={showSettings}
        onClose={() => {
          setShowSettings(false)
          setSettingsInitialTab(undefined)
        }}
        historyLimit={historyLimit}
        onHistoryLimitChange={updateLimit}
        onClearHistory={clearHistory}
        onOpenAISettings={() => {
          setReturnToSettingsAfterAISettings(true)
          setShowAISettings(true)
        }}
        initialTab={settingsInitialTab}
      />
    )}
    {showAISettings && (
      <AISettingsModal onClose={() => {
        setShowAISettings(false)
        if (returnToSettingsAfterAISettings) setShowSettings(true)
        setReturnToSettingsAfterAISettings(false)
      }} />
    )}
    {lookupReference && (
      <ChangeRequestLookupDialog
        initialReference={lookupReference}
        onClose={() => setLookupReference(null)}
        onSelectSession={(id, agentType, focusSidebar) => { onSelect?.(id, agentType, focusSidebar) }}
      />
    )}
    </>
  )
}
