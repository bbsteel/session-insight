import { createContext, useContext, useEffect, useRef, useState } from 'react'
import { fetchIndexStatus, fetchSearch, fetchSessionSearchMatches, type IndexStatus, type SessionSearchMatch, type SessionSearchPage } from '../api'
import type { SearchResult } from '../types'
import AgentIcon from './AgentIcon'
import AISettingsModal from './AISettingsModal'
import SettingsDialog from './SettingsDialog'
import CodingQuotaPreview from './CodingQuotaPreview'
import { LanguageSwitch } from './LanguageSwitch'
import { ThemeSwitch } from './ThemeToggle'
import { PanelLeftOpenIcon } from './icons'
import { formatRelativeTime, useI18n, type Locale } from '../i18n'
import { openOnModifiedClick, openSessionInNewTab } from '../sessionLink'
import { commandPaletteShortcut } from '../commandPaletteModel'
import { createHoverIntentController, HOVER_INTENT_DELAY_MS, type HoverIntentController } from '../toolbarState'

export interface SidebarControlContextValue {
  sidebarHidden: boolean
  onShowSidebar?: () => void
  sessionListShortcut?: string
}

export const SidebarControlContext = createContext<SidebarControlContextValue>({
  sidebarHidden: false,
})

function SessionSearchMatches({ result, query, onSelect, onMouseEnter }: {
  result: SearchResult
  query: string
  onSelect: (match: SessionSearchMatch) => void
  onMouseEnter?: () => void
}) {
  const { t } = useI18n()
  const [page, setPage] = useState<SessionSearchPage | null>(null)
  const [pageOffsets, setPageOffsets] = useState([0])
  const pageOffset = pageOffsets[pageOffsets.length - 1] ?? 0
  const matches = page?.matches ?? null
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      fetchSessionSearchMatches(query, result, pageOffset, controller.signal)
        .then(setPage)
        .catch(() => { if (!controller.signal.aborted) setFailed(true) })
    }, 120)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [query, result, pageOffset])

  const movePage = (offsets: number[]) => {
    setPage(null)
    setFailed(false)
    setPageOffsets(offsets)
  }

  return (
    <aside
      aria-label={t('search.sessionMatches')}
      data-testid="search-session-matches"
      onMouseEnter={onMouseEnter}
      className="absolute left-full top-full z-[var(--z-dropdown)] mt-1 flex max-h-[400px] w-[min(420px,calc(100cqw-100%-12px))] min-w-0 flex-col overflow-hidden rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-lg"
    >
      <div className="border-b border-[var(--border-muted)] px-3 py-2 text-helper font-medium">
        {t('search.sessionMatches')}
        {matches !== null && matches.length > 0 && <span className="ml-2 text-meta text-[var(--text-muted)]">{pageOffset + 1}–{pageOffset + matches.length}</span>}
      </div>
      <div className="min-h-0 overflow-y-auto text-helper text-[var(--text-secondary)]">
        {failed || matches === null || matches.length === 0 ? (
          <div role="status" className="px-3 py-2">
            {t(failed ? 'common.error' : matches === null ? 'search.searching' : 'search.noMatches')}
          </div>
        ) : (
          <ol>
            {matches.map((match, matchIndex) => (
              <li key={matchIndex} className="border-b border-[var(--border-muted)] last:border-b-0">
                <button type="button" onClick={() => onSelect(match)} className="block w-full break-words whitespace-pre-wrap px-3 py-2 text-left hover:bg-[var(--bg-surface-hover)] focus-visible:bg-[var(--bg-surface-hover)]">
                  {match.before}<mark className="rounded-sm bg-[var(--accent-blue)]/20 text-[var(--text-primary)]">{match.match}</mark>{match.after}
                </button>
              </li>
            ))}
          </ol>
        )}
      </div>
      {(pageOffsets.length > 1 || page?.next_offset != null) && (
        <div className="flex justify-between gap-2 border-t border-[var(--border-muted)] px-3 py-2 text-helper">
          <button type="button" disabled={pageOffsets.length === 1} onClick={() => movePage(pageOffsets.slice(0, -1))}>
            {t('common.previous')}
          </button>
          <button type="button" disabled={page?.next_offset == null} onClick={() => {
            if (page?.next_offset != null) movePage([...pageOffsets, page.next_offset])
          }}>
            {t('common.next')}
          </button>
        </div>
      )}
    </aside>
  )
}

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

export default function GlobalSearch({
  query,
  onQueryChange,
  onSelect,
  onOpenCodingQuotas,
  onOpenCommandPalette,
  sidebarHidden: sidebarHiddenProp,
  onShowSidebar: onShowSidebarProp,
  sessionListShortcut: sessionListShortcutProp,
  onHome,
}: {
  query: string
  onQueryChange: (query: string) => void
  onSelect?: (id: string, agentType?: string, focusSidebar?: boolean, searchQuery?: string, rootRef?: { id: string; agentType: string; name: string }, match?: SessionSearchMatch) => void
  onOpenCodingQuotas?: () => void
  onOpenCommandPalette?: () => void
  sidebarHidden?: boolean
  onShowSidebar?: () => void
  sessionListShortcut?: string
  onHome?: () => void
}) {
  const { locale, t } = useI18n()
  const sidebarCtx = useContext(SidebarControlContext)
  const [results, setResults] = useState<SearchResult[]>([])
  const [loading, setLoading] = useState(false)
  const [indexStatus, setIndexStatus] = useState<IndexStatus | null>(null)
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const activeIndexRef = useRef(activeIndex)
  activeIndexRef.current = activeIndex
  const hoverIntentRef = useRef<HoverIntentController | null>(null)
  if (!hoverIntentRef.current) {
    hoverIntentRef.current = createHoverIntentController(index => setActiveIndex(index), HOVER_INTENT_DELAY_MS)
  }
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
  const paletteShortcut = commandPaletteShortcut(isMac)
  const sidebarHidden = sidebarHiddenProp ?? sidebarCtx.sidebarHidden
  const onShowSidebar = onShowSidebarProp ?? sidebarCtx.onShowSidebar
  const sessionListShortcut = sessionListShortcutProp ?? sidebarCtx.sessionListShortcut ?? (isMac ? '⌘B' : 'Ctrl+B')
  const isHistoryMode = !query.trim()
  const visibleHistory = sortAndTrim(history, historyLimit)
  const listLength = isHistoryMode ? visibleHistory.length : results.length

  useEffect(() => () => hoverIntentRef.current?.cancel(), [])
  useEffect(() => {
    if (!open || isHistoryMode) hoverIntentRef.current?.cancel()
  }, [open, isHistoryMode])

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
      setResults([])
      setLoading(false)
      return
    }
    const controller = new AbortController()
    hoverIntentRef.current?.cancel()
    setActiveIndex(-1)
    setLoading(true)
    debounceRef.current = setTimeout(() => {
      fetchSearch(query.trim(), controller.signal)
        .then(data => {
          if (controller.signal.aborted) return
          setResults(data)
          if (document.activeElement === inputRef.current) setOpen(true)
          setActiveIndex(-1)
        })
        .catch(() => { if (!controller.signal.aborted) setResults([]) })
        .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    }, 250)
    return () => {
      clearTimeout(debounceRef.current)
      controller.abort()
    }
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
    } else if (results.length > 0) {
      setOpen(true)
    }
  }

  const selectResult = (result: SearchResult, match?: SessionSearchMatch) => {
    recordQuery(query)
    // Include the agent because session IDs are only unique within an agent.
    // It also lets the sidebar reveal and focus the exact result.
    // Subagent hits carry their root ancestor: the sidebar lists roots only,
    // so its landing target is the root while the main view opens the child.
    const rootRef = result.is_subagent && result.root_session_id && result.root_agent_type
      ? { id: result.root_session_id, agentType: result.root_agent_type, name: result.root_session_name ?? '' }
      : undefined
    onSelect?.(result.session_id, result.agent_type, true, query.trim(), rootRef, match)
    setOpen(false)
    setActiveIndex(-1)
  }

  const selectHistory = (q: string) => {
    onQueryChange(q)
    inputRef.current?.focus()
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      hoverIntentRef.current?.cancel()
      setOpen(false)
      inputRef.current?.blur()
      return
    }
    if (!open || listLength === 0) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      hoverIntentRef.current?.selectImmediate(Math.min(activeIndexRef.current + 1, listLength - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      hoverIntentRef.current?.selectImmediate(Math.max(activeIndexRef.current - 1, 0))
    } else if (e.key === 'Enter' && activeIndex >= 0) {
      e.preventDefault()
      if (isHistoryMode) {
        selectHistory(visibleHistory[activeIndex].query)
      } else if (e.metaKey || e.ctrlKey) {
        const r = results[activeIndex]
        openSessionInNewTab(r.agent_type, r.session_id)
      } else {
        selectResult(results[activeIndex])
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

  const previewResult = !isHistoryMode && !loading ? results[activeIndex] : undefined

  return (
    <>
    {/* relative + sticky+1: z-index needs a position, and the session toolbar
        is a later sibling at --z-sticky, so the same token covers this overflow. */}
    <header
      className="relative [container-type:inline-size] flex-shrink-0 border-b border-[var(--border-default)] bg-[var(--bg-surface)] flex items-center gap-2 px-3"
      style={{ height: '40px', zIndex: 'calc(var(--z-sticky) + 1)' }}
    >
      {sidebarHidden && onShowSidebar && (
        <div className="flex flex-shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={onShowSidebar}
            className="h-7 w-7 flex items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
            aria-label={t('app.openSessions')}
            title={t('app.openSessionsTitle', { shortcut: sessionListShortcut })}
            aria-controls="session-sidebar"
            aria-expanded={false}
            data-testid="sidebar-show"
          >
            <PanelLeftOpenIcon />
          </button>
          {onHome && (
            <button
              type="button"
              onClick={onHome}
              className="h-7 rounded-md border border-[var(--border-default)] px-2 text-nav font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
              title={t('home.overview')}
              data-testid="overview-button"
            >
              {t('home.overview')}
            </button>
          )}
        </div>
      )}
      <div
        ref={containerRef}
        className="relative w-full max-w-[min(420px,55cqw)]"
        onMouseLeave={() => {
          hoverIntentRef.current?.cancel()
          if (!isHistoryMode) setActiveIndex(-1)
        }}
      >
        <input
          ref={inputRef}
          type="search"
          placeholder={searchPlaceholder}
          value={query}
          onChange={e => onQueryChange(e.target.value)}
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
                {loading && results.length === 0 && <div className="px-3 py-2 text-helper text-[var(--text-muted)]">{t('search.searching')}</div>}
                {!loading && results.length === 0 && <div className="px-3 py-2 text-helper text-[var(--text-muted)]">{t('search.noMatches')}</div>}
                {results.length > 0 && (
                  <div className="sticky top-0 bg-[var(--bg-surface)] px-3 pt-2 pb-1 text-meta font-medium uppercase tracking-wide text-[var(--text-muted)]">
                    {t('search.results')}
                  </div>
                )}
                {results.map((r, i) => (
                  <div key={`${r.agent_type}-${r.session_id}`} className="group relative">
                    <button
                      onClick={(e) => {
                        if (openOnModifiedClick(e, r.agent_type, r.session_id)) return
                        selectResult(r)
                      }}
                      onAuxClick={(e) => { openOnModifiedClick(e, r.agent_type, r.session_id) }}
                      onMouseEnter={() => hoverIntentRef.current?.hoverRow(i, activeIndexRef.current)}
                      className={`w-full border-b border-[var(--border-muted)] px-3 py-2 pr-8 text-left transition-colors duration-fast last:border-b-0 ${
                        i === activeIndex ? 'bg-[var(--accent-blue)]/10' : 'hover:bg-[var(--bg-surface-hover)]'
                      }`}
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
                      <div className="mt-0.5 truncate pl-[20px] text-helper text-[var(--text-secondary)]">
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
                ))}
              </>
            )}
          </div>
        )}
        {open && previewResult && (
          <SessionSearchMatches
            key={JSON.stringify([query.trim(), previewResult.agent_type, previewResult.session_id])}
            result={previewResult}
            query={query.trim()}
            onSelect={match => selectResult(previewResult, match)}
            onMouseEnter={() => hoverIntentRef.current?.cancel()}
          />
        )}
      </div>
      <div className="flex flex-shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={() => {
            if (onOpenCommandPalette) onOpenCommandPalette()
            else window.dispatchEvent(new Event('si-open-command-palette'))
          }}
          className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-inset)] px-2 text-meta font-medium text-[var(--text-secondary)] hover:border-[var(--accent-blue)]/50 hover:bg-[var(--accent-blue)]/10 hover:text-[var(--accent-blue)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
          title={t('command.openTitle', { shortcut: paletteShortcut })}
          aria-label={t('command.openTitle', { shortcut: paletteShortcut })}
          data-testid="global-command-palette"
        >
          <span>{t('command.openButton')}</span>
          <kbd className="rounded-xs border border-[var(--border-muted)] bg-[var(--bg-surface)] px-1 font-mono text-[10px] text-[var(--text-muted)]">
            {paletteShortcut}
          </kbd>
        </button>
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
          onClick={() => window.dispatchEvent(new Event('si-open-change-request-lookup'))}
          className="h-7 rounded-md border border-[var(--border-default)] px-1.5 text-meta font-medium text-[var(--text-secondary)] hover:border-[var(--accent-blue)]/50 hover:bg-[var(--accent-blue)]/10 hover:text-[var(--accent-blue)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
          title={t('git.lookup.open')}
          data-testid="global-change-request-lookup"
        >
          {t('git.lookup.short')}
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
    </>
  )
}
