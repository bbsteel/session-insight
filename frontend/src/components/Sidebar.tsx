import { useEffect, useLayoutEffect, useMemo, useState, useRef, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { clampContextMenuPosition, type OverlayPosition } from '../overlayPosition'
import { addBookmark, deleteSession, fetchAgents, fetchResumePlan, fetchSearch, fetchSessions, fetchVersion, removeBookmark, updateBookmarkNote, watchSessionsChanged } from '../api'
import type { AgentInfo, ResumePlan, SessionSummary } from '../types'
import { applyBookmarkChange, type BookmarkChange } from '../bookmarkState'
import AgentFilter from './AgentFilter'
import ProjectFilter, { type ProjectEntry } from './ProjectFilter'
import ModelFilter, { type ModelEntry } from './ModelFilter'
import AgentIcon from './AgentIcon'
import BookmarkNoteEditor, { type BookmarkNoteAnchor, type BookmarkNoteTarget } from './BookmarkNoteEditor'
import ChangeRequestLookupDialog from './ChangeRequestLookupDialog'
import { useConfirm } from './ConfirmDialog'
import DeleteSessionDialog from './DeleteSessionDialog'
import ExportImportModal from './ExportImportModal'
import InstantTooltip from './InstantTooltip'
import StarIcon from './StarIcon'
import { InfoIcon, PanelLeftCloseIcon } from './icons'
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso'
import { formatRelativeTime, getAgentLabel, isSessionLive } from '../sidebarRows'
import { importedBadgeText } from '../importPresentation'
import { modelMeta } from '../modelMeta'
import { formatDate, formatNumber, useI18n } from '../i18n'
import { openOnModifiedClick, openSessionInNewTab } from '../sessionLink'
import { copySessionIdToClipboard, sessionCopyId } from '../copySessionId'
import { preloadedResumePlanForCopy, presentSidebarResume } from '../resumePresentation'
import {
  clampSidebarWidth,
  getSessionDisplayName,
  parseStoredSidebarWidth,
  relaxFiltersForFocusTarget,
  restoreFiltersFromSnapshot,
  sessionMatchesSidebarFilters,
  sessionModelKey,
  sessionModelProviderKey,
  type RestorableSidebarFilters,
  type SidebarFilterState,
} from '../sidebarFilterState'
import {
  SIDEBAR_SORT_KEY,
  buildSidebarVirtualRows,
  findNextSessionRowIndex,
  findSessionRowIndex,
  getOrderedVisibleSessionKeys,
  parseSidebarSortMode,
  pruneBatchSelection,
  selectAllBatchKeys,
  sessionItemKey,
  sidebarVirtualRowKey,
  toggleBatchSelection,
  type SidebarSortMode,
  type SidebarVirtualRow,
} from '../sidebarOrganization'

const SIDEBAR_WIDTH_KEY = 'sidebar-width'
const VIRTUOSO_COMPONENTS = { Footer: () => <div className="h-4" /> }

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    // Storage is optional; keep the in-memory UI state working.
  }
}

interface ContextMenuState {
  x: number
  y: number
  session: SessionSummary
}

interface SidebarProps {
  selectedId: string | null
  selectedAgentType?: string | null
  focusTarget?: { id: string; agentType: string } | null
  onSelect: (id: string, agentType?: string, focusSidebar?: boolean, searchQuery?: string) => void
  onHome?: () => void
  onHide?: () => void
  sessionListShortcut?: string
  bookmarkChange?: BookmarkChange | null
  onBookmarkChange?: (change: BookmarkChange) => void
  onSessionDeleted?: (session: SessionSummary) => void
}

export default function Sidebar({ selectedId, selectedAgentType, focusTarget, onSelect, onHome, onHide, sessionListShortcut, bookmarkChange, onBookmarkChange, onSessionDeleted }: SidebarProps) {
  const { locale, t } = useI18n()
  const { confirm, confirmDialog } = useConfirm()
  const [now, setNow] = useState(Date.now())
  const [sessions, setSessions] = useState<SessionSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [disconnected, setDisconnected] = useState(false)
  const [query, setQuery] = useState('')
  const [sortMode, setSortMode] = useState<SidebarSortMode>(() => parseSidebarSortMode(readStorage(SIDEBAR_SORT_KEY)))
  const [batchMode, setBatchMode] = useState(false)
  const [batchSelectedKeys, setBatchSelectedKeys] = useState<Set<string>>(() => new Set())
  const [batchAnchorKey, setBatchAnchorKey] = useState<string | null>(null)
  const [batchBusy, setBatchBusy] = useState(false)
  // 消息内容命中的会话集合（服务端 FTS）。列表 payload 不再携带 preview
  // 文本，内容匹配交给已有的 /api/search；null 表示无内容搜索结果可用，
  // 过滤时只按本地元数据字段匹配。
  const [contentHits, setContentHits] = useState<Set<string> | null>(null)
  const [showExportImport, setShowExportImport] = useState(false)
  const [exportSessionsOverride, setExportSessionsOverride] = useState<SessionSummary[] | null>(null)
  const [showChangeRequestLookup, setShowChangeRequestLookup] = useState(false)
  const [version, setVersion] = useState('')

  // 版本号只取一次（进程生命周期内不变），失败时 footer 留空不打扰。
  useEffect(() => {
    let cancelled = false
    void fetchVersion().then(info => {
      if (!cancelled) setVersion(info.version)
    })
    return () => {
      cancelled = true
    }
  }, [])

  // 输入防抖 250ms 后调 FTS，把内容命中并进过滤结果；失败静默降级为
  // 仅本地字段匹配（搜索框不该因后台接口抖动而报错）。
  useEffect(() => {
    const q = query.trim()
    if (!q) {
      setContentHits(null)
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      fetchSearch(q)
        .then(results => {
          if (cancelled) return
          setContentHits(new Set(results.map(r => `${r.agent_type}\x00${r.session_id}`)))
        })
        .catch(() => {
          if (!cancelled) setContentHits(null)
        })
    }, 250)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [query])

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [])
  const [width, setWidth] = useState(() => parseStoredSidebarWidth(readStorage(SIDEBAR_WIDTH_KEY)))
  const [toast, setToast] = useState<string | null>(null)
  const toastTimer = useRef<ReturnType<typeof setTimeout>>()
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)
  const [contextResumePlan, setContextResumePlan] = useState<ResumePlan | null>(null)
  const [noteEditorSession, setNoteEditorSession] = useState<SessionSummary | null>(null)
  const [notePopover, setNotePopover] = useState<{ session: BookmarkNoteTarget; anchor: BookmarkNoteAnchor } | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<SessionSummary | null>(null)
  // 活跃会话点「复制恢复命令」不直接复制，先弹窗确认——对同一会话开第二个
  // CLI 实例可能与正在写入的进程双写冲突。
  const [resumeConfirm, setResumeConfirm] = useState<{ session: SessionSummary; unsafe: boolean; plan: ResumePlan | null } | null>(null)
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches
  )
  const [agents, setAgents] = useState<AgentInfo[] | null>(null)
  const [agentsReady, setAgentsReady] = useState(false)
  const [agentFilter, setAgentFilter] = useState<string>('')
  const [projectFilter, setProjectFilter] = useState<string>('')
  const [modelFilter, setModelFilter] = useState<string>('')
  const [bookmarksOnly, setBookmarksOnly] = useState(false)
  const [restorableFilters, setRestorableFilters] = useState<RestorableSidebarFilters | null>(null)

  const appliedFocusTargetRef = useRef<{ id: string; agentType: string } | null>(null)
  const filterStateRef = useRef<SidebarFilterState>({
    agentFilter,
    projectFilter,
    modelFilter,
    bookmarksOnly,
    query,
  })
  filterStateRef.current = {
    agentFilter,
    projectFilter,
    modelFilter,
    bookmarksOnly,
    query,
  }
  const restorableFiltersRef = useRef<RestorableSidebarFilters | null>(restorableFilters)
  restorableFiltersRef.current = restorableFilters
  const contentHitsRef = useRef<Set<string> | null>(contentHits)
  contentHitsRef.current = contentHits

  const searchRef = useRef<HTMLInputElement>(null)
  const asideRef = useRef<HTMLElement>(null)
  const listRef = useRef<VirtuosoHandle>(null)
  const contextMenuRef = useRef<HTMLDivElement>(null)
  const [contextMenuPos, setContextMenuPos] = useState<OverlayPosition | null>(null)

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)')
    const handler = (e: MediaQueryListEvent) => setIsMobile(e.matches)
    mq.addEventListener('change', handler)
    return () => mq.removeEventListener('change', handler)
  }, [])

  useEffect(() => {
    const openChangeRequestLookup = () => setShowChangeRequestLookup(true)
    const openExportImport = () => {
      setExportSessionsOverride(null)
      setShowExportImport(true)
    }
    window.addEventListener('si-open-change-request-lookup', openChangeRequestLookup)
    window.addEventListener('si-open-export-import', openExportImport)
    return () => {
      window.removeEventListener('si-open-change-request-lookup', openChangeRequestLookup)
      window.removeEventListener('si-open-export-import', openExportImport)
    }
  }, [])

  useLayoutEffect(() => {
    if (!contextMenu) {
      setContextMenuPos(null)
      return
    }
    const el = contextMenuRef.current
    if (!el) return
    const updateMenuPosition = () => {
      const rect = el.getBoundingClientRect()
      const next = clampContextMenuPosition(
        { x: contextMenu.x, y: contextMenu.y },
        { width: rect.width, height: rect.height },
        { innerWidth: window.innerWidth, innerHeight: window.innerHeight },
      )
      setContextMenuPos(prev => (
        prev && Math.abs(prev.left - next.left) < 0.5 && Math.abs(prev.top - next.top) < 0.5
          ? prev
          : next
      ))
    }
    updateMenuPosition()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => updateMenuPosition())
    observer.observe(el)
    return () => observer.disconnect()
  }, [contextMenu, contextResumePlan])

  useEffect(() => {
    if (!contextMenu) return
    const onMouseDown = (e: MouseEvent) => {
      if (contextMenuRef.current && !contextMenuRef.current.contains(e.target as Node)) {
        setContextMenu(null)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setContextMenu(null)
    }
    const close = () => setContextMenu(null)
    document.addEventListener('mousedown', onMouseDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('wheel', close, { capture: true, passive: true })
    window.addEventListener('resize', close)
    window.addEventListener('blur', close)
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('wheel', close, true)
      window.removeEventListener('resize', close)
      window.removeEventListener('blur', close)
    }
  }, [contextMenu])

  useEffect(() => {
    const session = contextMenu?.session
    if (!session) {
      setContextResumePlan(null)
      return
    }
    let cancelled = false
    setContextResumePlan(null)
    void fetchResumePlan(session.id, session.agent_type)
      .then(plan => {
        if (!cancelled) setContextResumePlan(plan)
      })
      .catch(() => {
        if (!cancelled) setContextResumePlan(null)
      })
    return () => { cancelled = true }
  }, [contextMenu])

  // Load all sessions once on mount — agent/search filters are client-side
  useEffect(() => {
    fetchSessions()
      .then(data => { setSessions(data); setError(null) })
      .catch(err => setError(err instanceof Error ? err.message : t('sidebar.loadFailed')))
      .finally(() => setLoading(false))
  }, [t])

  // Live refresh: the backend pings over SSE after an index round lands;
  // refetch the list, throttled to one request per 2s. In-flight guard: a
  // slow response must never overlap with the next refetch, or requests pile
  // up server-side and amplify the slowness — pings that arrive mid-request
  // coalesce into one catch-up refetch after it settles. Failed background
  // refetches keep the current list (no error banner: the user didn't ask
  // for this fetch).
  useEffect(() => {
    let disposed = false
    let inFlight = false
    let pendingPing = false
    let lastFetch = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const refetch = () => {
      lastFetch = Date.now()
      inFlight = true
      fetchSessions()
        .then(data => {
          if (disposed) return
          setSessions(data)
          setError(null)
        })
        .catch(() => {})
        .finally(() => {
          inFlight = false
          if (disposed) return
          if (pendingPing) {
            pendingPing = false
            schedule()
          }
        })
    }
    const schedule = () => {
      if (timer) return
      const wait = Math.max(0, lastFetch + 2000 - Date.now())
      timer = setTimeout(() => {
        timer = undefined
        if (inFlight) {
          pendingPing = true
          return
        }
        refetch()
      }, wait)
    }
    // 断连期间后端的 ping 会整段丢失，重连成功后必须补拉一次，否则
    // 断线窗口里的所有变化（包括活跃徽标该熄灭）都不会反映到列表。
    let everDisconnected = false
    const dispose = watchSessionsChanged(() => {
      if (inFlight) {
        pendingPing = true
        return
      }
      schedule()
    }, connected => {
      if (disposed) return
      setDisconnected(!connected)
      if (!connected) {
        everDisconnected = true
        return
      }
      if (everDisconnected) {
        everDisconnected = false
        if (inFlight) {
          pendingPing = true
        } else {
          schedule()
        }
      }
    })
    return () => {
      disposed = true
      if (timer) clearTimeout(timer)
      dispose()
    }
  }, [])

  // Instant rename when the AI panel applies a title override: patch local
  // state directly instead of waiting for the SSE ping + throttled refetch.
  // Restoring (title=null) needs the original name we no longer have, so
  // that path refetches immediately.
  useEffect(() => {
    const handler = (e: Event) => {
      const { agentType, sessionId, title } =
        (e as CustomEvent).detail as { agentType: string; sessionId: string; title: string | null }
      if (title) {
        setSessions(list =>
          list.map(s => (s.agent_type === agentType && s.id === sessionId ? { ...s, name: title } : s)),
        )
      } else {
        fetchSessions().then(setSessions).catch(() => {})
      }
    }
    window.addEventListener('si-title-override', handler)
    return () => window.removeEventListener('si-title-override', handler)
  }, [])

  // Fetch agents on mount
  useEffect(() => {
    fetchAgents()
      .then(data => {
        setAgents(data)
        setAgentsReady(true)
      })
      .catch(() => setAgents([]))
  }, [])

  useEffect(() => {
    if (!bookmarkChange) return
    setSessions(prev => applyBookmarkChange(prev, bookmarkChange))
    setNoteEditorSession(prev => {
      if (!prev) return prev
      if (prev.id !== bookmarkChange.sessionId || prev.agent_type !== bookmarkChange.agentType) return prev
      const [next] = applyBookmarkChange([prev], bookmarkChange)
      return next.bookmarked ? next : null
    })
  }, [bookmarkChange])

  const showToast = useCallback((msg: string) => {
    setToast(msg)
    if (toastTimer.current) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(null), 2000)
  }, [])

  const beginResize = (e: React.PointerEvent) => {
    if (isMobile) return
    const startX = e.clientX
    const startWidth = width
    ;(e.target as HTMLElement).setPointerCapture(e.pointerId)

    const move = (event: PointerEvent) => {
      const next = clampSidebarWidth(startWidth + event.clientX - startX)
      setWidth(next)
      writeStorage(SIDEBAR_WIDTH_KEY, String(Math.round(next)))
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  const copyId = useCallback(async (session: SessionSummary) => {
    const ok = await copySessionIdToClipboard(session)
    showToast(t(ok ? 'sidebar.copiedSessionId' : 'sidebar.copyFailed'))
  }, [showToast, t])

  const copyAgentAndId = useCallback(async (session: SessionSummary) => {
    try {
      await navigator.clipboard.writeText(`agent: ${getAgentLabel(session.agent_type)}, id: ${sessionCopyId(session)}`)
      showToast(t('sidebar.copiedAgentAndId'))
    } catch {
      showToast(t('sidebar.copyFailed'))
    }
  }, [showToast, t])

  const copyResumeCmd = useCallback(async (session: SessionSummary, unsafe: boolean, preloadedPlan: ResumePlan | null = null) => {
    try {
      const plan = preloadedResumePlanForCopy(preloadedPlan, unsafe)
        ?? await fetchResumePlan(session.id, session.agent_type, unsafe)
      if (!plan.command) {
        showToast(t('sidebar.resumeUnsupported'))
        return
      }
      await navigator.clipboard.writeText(plan.command)
      showToast(t('sidebar.copiedResume'))
    } catch {
      showToast(t('sidebar.copyFailed'))
    }
  }, [showToast, t])

  const openContextMenu = useCallback((e: React.MouseEvent, session: SessionSummary) => {
    e.preventDefault()
    e.stopPropagation()
    if (e.clientX === 0 && e.clientY === 0 && e.currentTarget instanceof HTMLElement) {
      const rect = e.currentTarget.getBoundingClientRect()
      setContextMenu({ x: rect.left + Math.min(24, rect.width / 2), y: rect.bottom, session })
      return
    }
    setContextMenu({ x: e.clientX, y: e.clientY, session })
  }, [])

  const toggleSessionBookmark = useCallback(async (session: SessionSummary): Promise<boolean> => {
    const bookmarked = !session.bookmarked
    try {
      if (bookmarked) await addBookmark(session)
      else await removeBookmark(session)
      const change: BookmarkChange = {
        agentType: session.agent_type,
        sessionId: session.id,
        bookmarked,
        bookmarkNote: bookmarked ? (session.bookmark_note ?? '') : undefined,
      }
      setSessions(prev => applyBookmarkChange(prev, change))
      onBookmarkChange?.(change)
      showToast(bookmarked ? t('replay.bookmarked') : t('replay.bookmarkRemoved'))
      return true
    } catch {
      showToast(bookmarked ? t('replay.addBookmarkFailed') : t('replay.removeBookmarkFailed'))
      return false
    }
  }, [onBookmarkChange, showToast, t])

  const bookmarkFromRow = useCallback(async (event: React.MouseEvent<HTMLButtonElement>, session: SessionSummary) => {
    event.preventDefault()
    event.stopPropagation()
    const changed = await toggleSessionBookmark(session)
    if (!changed || session.bookmarked) return

    setNoteEditorSession(null)
    setNotePopover({
      session: { id: session.id, agent_type: session.agent_type },
      anchor: {
        x: event.clientX,
        y: event.clientY,
        placement: event.clientY > window.innerHeight - 240 ? 'above' : 'below',
      },
    })
  }, [toggleSessionBookmark])

  const saveBookmarkNote = useCallback(async (session: BookmarkNoteTarget, note: string) => {
    try {
      await updateBookmarkNote(session, note)
      const change: BookmarkChange = {
        agentType: session.agent_type,
        sessionId: session.id,
        bookmarked: true,
        bookmarkNote: note,
      }
      setSessions(prev => applyBookmarkChange(prev, change))
      onBookmarkChange?.(change)
      showToast(note ? t('bookmark.noteSaved') : t('bookmark.noteCleared'))
    } catch {
      const message = t('bookmark.noteSaveFailed')
      showToast(message)
      throw new Error(message)
    }
  }, [onBookmarkChange, showToast, t])

  const handleManualQueryChange = useCallback((next: string) => {
    setQuery(next)
    setRestorableFilters(null)
  }, [])

  const handleManualBookmarksOnlyToggle = useCallback(() => {
    setBookmarksOnly(value => !value)
    setRestorableFilters(null)
  }, [])

  const handleManualAgentFilter = useCallback((next: string) => {
    setAgentFilter(next)
    setRestorableFilters(null)
  }, [])

  const handleManualProjectFilter = useCallback((next: string) => {
    setProjectFilter(next)
    setRestorableFilters(null)
  }, [])

  const handleManualModelFilter = useCallback((next: string) => {
    setModelFilter(next)
    setRestorableFilters(null)
  }, [])

  const handleClearAllFilters = useCallback(() => {
    setQuery('')
    setAgentFilter('')
    setProjectFilter('')
    setModelFilter('')
    setBookmarksOnly(false)
    setRestorableFilters(null)
  }, [])

  const restorePreviousFilters = useCallback(() => {
    if (!restorableFilters) return
    const restored = restoreFiltersFromSnapshot(restorableFilters)
    setAgentFilter(restored.agentFilter)
    setProjectFilter(restored.projectFilter)
    setModelFilter(restored.modelFilter)
    setBookmarksOnly(restored.bookmarksOnly)
    setQuery(restored.query)
    setRestorableFilters(null)
  }, [restorableFilters])

  const handleSortChange = useCallback((next: SidebarSortMode) => {
    setSortMode(next)
    writeStorage(SIDEBAR_SORT_KEY, next)
  }, [])

  const toggleBatchMode = useCallback(() => {
    setBatchMode(prev => {
      if (prev) {
        setBatchSelectedKeys(new Set())
        setBatchAnchorKey(null)
      }
      return !prev
    })
  }, [])

  const filtered = useMemo(() => {
    const activeFilters: SidebarFilterState = {
      agentFilter,
      projectFilter,
      modelFilter,
      bookmarksOnly,
      query,
    }
    return sessions.filter(s => sessionMatchesSidebarFilters(s, activeFilters, contentHits))
  }, [sessions, query, agentFilter, projectFilter, modelFilter, bookmarksOnly, contentHits])

  const virtualRows = useMemo(
    () => buildSidebarVirtualRows(filtered, sortMode, now, isSessionLive),
    [filtered, sortMode, now],
  )

  const orderedVisibleSessions = useMemo(
    () => virtualRows
      .filter((row): row is Extract<SidebarVirtualRow<SessionSummary>, { kind: 'session' }> => row.kind === 'session')
      .map(row => row.session),
    [virtualRows],
  )

  const orderedVisibleKeys = useMemo(
    () => getOrderedVisibleSessionKeys(virtualRows),
    [virtualRows],
  )

  const effectiveBatchSelectedKeys = useMemo(
    () => pruneBatchSelection(batchSelectedKeys, orderedVisibleKeys),
    [batchSelectedKeys, orderedVisibleKeys],
  )

  const batchSelectedSessions = useMemo(
    () => orderedVisibleSessions.filter(s => effectiveBatchSelectedKeys.has(sessionItemKey(s))),
    [orderedVisibleSessions, effectiveBatchSelectedKeys],
  )

  const bookmarkCount = useMemo(
    () => sessions.reduce((count, session) => count + Number(session.bookmarked), 0),
    [sessions],
  )

  const hasActiveFilters = Boolean(query || agentFilter || projectFilter || modelFilter || bookmarksOnly)

  // Prefer the focused sidebar session for export pre-check (only if still in the filtered list).
  const exportPreferred = useMemo(() => {
    if (!selectedId) return null
    const match = orderedVisibleSessions.find(
      s => s.id === selectedId && (!selectedAgentType || s.agent_type === selectedAgentType),
    )
    return match ? { id: match.id, agent_type: match.agent_type } : null
  }, [orderedVisibleSessions, selectedId, selectedAgentType])

  // A global-search result can be hidden by the sidebar's current filters and
  // by virtual scrolling. Relax ONLY the filter(s) that hide it, snapshot the
  // user's previous filter workspace for one-click restore, then scroll/focus.
  useEffect(() => {
    if (!focusTarget) {
      appliedFocusTargetRef.current = null
      return
    }
    if (appliedFocusTargetRef.current === focusTarget) return

    const targetSession = sessions.find(
      s => s.id === focusTarget.id && s.agent_type === focusTarget.agentType,
    )
    if (!targetSession && loading) return

    appliedFocusTargetRef.current = focusTarget
    const result = relaxFiltersForFocusTarget(
      filterStateRef.current,
      focusTarget,
      targetSession,
      contentHitsRef.current,
      restorableFiltersRef.current,
    )
    if (result.relaxedFields.length > 0) {
      setAgentFilter(result.nextFilters.agentFilter)
      setProjectFilter(result.nextFilters.projectFilter)
      setModelFilter(result.nextFilters.modelFilter)
      setBookmarksOnly(result.nextFilters.bookmarksOnly)
      setQuery(result.nextFilters.query)
      setRestorableFilters(result.restorable)
    }
  }, [focusTarget, sessions, loading])

  const focusSessionButton = useCallback((session: Pick<SessionSummary, 'id' | 'agent_type'>) => {
    let frame = 0
    const focusRow = () => {
      const buttons = asideRef.current?.querySelectorAll<HTMLButtonElement>('button[data-session-id]')
      const button = [...(buttons ?? [])].find(
        item => item.dataset.sessionId === session.id && item.dataset.agentType === session.agent_type,
      )
      if (button) {
        button.focus({ preventScroll: true })
      } else if (frame++ < 6) {
        requestAnimationFrame(focusRow)
      }
    }
    requestAnimationFrame(focusRow)
  }, [])

  useEffect(() => {
    if (!focusTarget) return
    const index = findSessionRowIndex(virtualRows, focusTarget)
    if (index < 0) return

    listRef.current?.scrollIntoView({ index, align: 'center', behavior: 'auto' })
    focusSessionButton({ id: focusTarget.id, agent_type: focusTarget.agentType })
  }, [virtualRows, focusTarget, focusSessionButton])

  // 只有后端 reader 声明了删除能力（can_delete）的 agent 才显示删除入口。
  const deletableAgents = useMemo(
    () => new Set((agents ?? []).filter(a => a.can_delete).map(a => a.type)),
    [agents],
  )

  const deletableBatchSelected = useMemo(
    () => batchSelectedSessions.filter(s => deletableAgents.has(s.agent_type)),
    [batchSelectedSessions, deletableAgents],
  )

  const openSessionBySummary = useCallback((session: SessionSummary) => {
    const trimmedQuery = query.trim()
    if (trimmedQuery) {
      onSelect(session.id, session.agent_type, false, trimmedQuery)
    } else {
      onSelect(session.id, session.agent_type)
    }
  }, [onSelect, query])

  const handleSessionRowKeyDown = useCallback((
    e: React.KeyboardEvent,
    rowIndex: number,
    session: SessionSummary,
    allowEnterOpen: boolean,
  ) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const nextIndex = findNextSessionRowIndex(virtualRows, rowIndex, e.key === 'ArrowDown' ? 1 : -1)
      if (nextIndex >= 0 && nextIndex !== rowIndex) {
        const nextRow = virtualRows[nextIndex]
        if (nextRow?.kind === 'session') {
          listRef.current?.scrollIntoView({ index: nextIndex, behavior: 'auto' })
          focusSessionButton(nextRow.session)
        }
      }
      return
    }
    if (allowEnterOpen && e.key === 'Enter') {
      e.preventDefault()
      openSessionBySummary(session)
    }
  }, [virtualRows, focusSessionButton, openSessionBySummary])

  const handleBatchRowToggle = useCallback((session: SessionSummary, shiftKey: boolean) => {
    const key = sessionItemKey(session)
    const result = toggleBatchSelection(
      effectiveBatchSelectedKeys,
      orderedVisibleKeys,
      key,
      batchAnchorKey,
      shiftKey,
    )
    setBatchSelectedKeys(result.selectedKeys)
    setBatchAnchorKey(result.anchorKey)
  }, [effectiveBatchSelectedKeys, orderedVisibleKeys, batchAnchorKey])

  const handleBatchSelectAll = useCallback(() => {
    setBatchSelectedKeys(selectAllBatchKeys(orderedVisibleKeys))
  }, [orderedVisibleKeys])

  const handleBatchClear = useCallback(() => {
    setBatchSelectedKeys(new Set())
    setBatchAnchorKey(null)
  }, [])

  const handleBatchExport = useCallback(() => {
    if (batchSelectedSessions.length === 0) return
    setExportSessionsOverride(batchSelectedSessions)
    setShowExportImport(true)
  }, [batchSelectedSessions])

  const handleBatchBookmark = useCallback(async () => {
    if (batchSelectedSessions.length === 0 || batchBusy) return
    const toBookmark = batchSelectedSessions.filter(s => !s.bookmarked)
    if (toBookmark.length === 0) {
      showToast(t('sidebar.batchBookmarkAlready'))
      return
    }
    setBatchBusy(true)
    let succeeded = 0
    let failed = 0
    try {
      for (const session of toBookmark) {
        try {
          await addBookmark(session)
          const change: BookmarkChange = {
            agentType: session.agent_type,
            sessionId: session.id,
            bookmarked: true,
            bookmarkNote: session.bookmark_note ?? '',
          }
          setSessions(prev => applyBookmarkChange(prev, change))
          onBookmarkChange?.(change)
          succeeded += 1
        } catch {
          failed += 1
        }
      }
      if (succeeded > 0 && failed === 0) {
        showToast(t('sidebar.batchBookmarked', { count: succeeded }))
      } else if (succeeded > 0) {
        showToast(t('sidebar.batchBookmarkPartial', { succeeded, failed }))
      } else {
        showToast(t('sidebar.batchBookmarkFailed'))
      }
    } finally {
      setBatchBusy(false)
    }
  }, [batchSelectedSessions, batchBusy, onBookmarkChange, showToast, t])

  const handleBatchDelete = useCallback(async () => {
    if (deletableBatchSelected.length === 0 || batchBusy) return
    const skipped = batchSelectedSessions.length - deletableBatchSelected.length
    const message = skipped > 0
      ? t('sidebar.batchDeleteConfirmPartial', { count: deletableBatchSelected.length, skipped })
      : t('sidebar.batchDeleteConfirm', { count: deletableBatchSelected.length })
    const ok = await confirm({ message, danger: true })
    if (!ok) return

    setBatchBusy(true)
    const deleted: SessionSummary[] = []
    let failed = 0
    try {
      for (const session of deletableBatchSelected) {
        try {
          await deleteSession(session.id)
          deleted.push(session)
        } catch {
          failed += 1
        }
      }
      if (deleted.length > 0) {
        const deletedKeySet = new Set(deleted.map(sessionItemKey))
        setSessions(prev => prev.filter(s => !deletedKeySet.has(sessionItemKey(s))))
        setBatchSelectedKeys(prev => {
          const next = new Set(prev)
          for (const key of deletedKeySet) next.delete(key)
          return next
        })
        for (const session of deleted) {
          onSessionDeleted?.(session)
        }
      }
      if (deleted.length > 0 && failed === 0) {
        showToast(t('sidebar.batchDeleted', { count: deleted.length }))
      } else if (deleted.length > 0) {
        showToast(t('sidebar.batchDeletePartial', { deleted: deleted.length, failed }))
      } else {
        showToast(t('sidebar.batchDeleteFailed'))
      }
    } finally {
      setBatchBusy(false)
    }
  }, [deletableBatchSelected, batchSelectedSessions.length, batchBusy, confirm, onSessionDeleted, showToast, t])

  const handleSessionDeleted = useCallback((session: SessionSummary) => {
    setDeleteTarget(null)
    setSessions(list =>
      list.filter(s => !(s.id === session.id && s.agent_type === session.agent_type)),
    )
    onSessionDeleted?.(session)
    showToast(t('sidebar.deleted'))
  }, [onSessionDeleted, showToast, t])

  const liveCount = useMemo(() => sessions.filter(s => isSessionLive(s, now)).length, [sessions, now])

  const liveCountByAgent = useMemo(() => {
    const map = new Map<string, number>()
    for (const s of sessions) {
      if (isSessionLive(s, now) && s.agent_type) map.set(s.agent_type, (map.get(s.agent_type) ?? 0) + 1)
    }
    return map
  }, [sessions, now])

  const effectiveAgents = useMemo<AgentInfo[]>(() => {
    if (agents && agents.length > 0) {
      return agents.map(a => ({ ...a, live_count: liveCountByAgent.get(a.type) ?? 0 }))
    }

    const counts = new Map<string, number>()
    for (const session of sessions) {
      if (!session.agent_type) continue
      counts.set(session.agent_type, (counts.get(session.agent_type) ?? 0) + 1)
    }
    return [...counts.entries()].map(([type, session_count]) => ({
      type,
      display_name: getAgentLabel(type),
      session_count,
      live_count: liveCountByAgent.get(type) ?? 0,
    }))
  }, [agents, sessions, liveCountByAgent])

  useEffect(() => {
    if (!agentsReady || !agentFilter) return
    if (!effectiveAgents.some(agent => agent.type === agentFilter)) {
      setAgentFilter('')
    }
  }, [agentFilter, agentsReady, effectiveAgents])

  const projectEntries = useMemo<ProjectEntry[]>(() => {
    // Aggregate count + most recent activity; list order is applied in ProjectFilter.
    const projectsByName = new Map<string, {
      session_count: number
      last_active: string
      lastUpdatedMs: number
    }>()
    for (const s of sessions) {
      if (!s.project) continue
      // When agent filter is active, only count sessions of that agent.
      if (agentFilter && s.agent_type !== agentFilter) continue
      const parsedUpdatedMs = Date.parse(s.updated_at)
      const updatedMs = Number.isFinite(parsedUpdatedMs) ? parsedUpdatedMs : 0
      const prev = projectsByName.get(s.project)
      if (!prev) {
        projectsByName.set(s.project, {
          session_count: 1,
          last_active: updatedMs > 0 ? s.updated_at : '',
          lastUpdatedMs: updatedMs,
        })
      } else {
        prev.session_count += 1
        if (updatedMs > prev.lastUpdatedMs) {
          prev.lastUpdatedMs = updatedMs
          prev.last_active = s.updated_at
        }
      }
    }
    return [...projectsByName.entries()].map(([name, entry]) => ({
      name,
      session_count: entry.session_count,
      last_active: entry.last_active,
    }))
  }, [sessions, agentFilter])

  const modelEntries = useMemo<ModelEntry[]>(() => {
    const counts = new Map<string, {
      meta: ReturnType<typeof modelMeta>
      modelName: string
      sessionCount: number
      last_active: string
      lastUpdatedMs: number
      providers: Map<string, { provider: string; providerKey: string; sessionCount: number }>
    }>()
    for (const s of sessions) {
      if (!s.model_name) continue
      if (agentFilter && s.agent_type !== agentFilter) continue
      if (projectFilter && s.project !== projectFilter) continue
      const meta = modelMeta(s.model_name, s.model_provider)
      const key = sessionModelKey(s)
      const entry = counts.get(key)
      const providerKey = sessionModelProviderKey(s)
      const parsedUpdatedMs = Date.parse(s.updated_at)
      const updatedMs = Number.isFinite(parsedUpdatedMs) ? parsedUpdatedMs : 0
      if (entry) {
        entry.sessionCount++
        if (updatedMs > entry.lastUpdatedMs) {
          entry.lastUpdatedMs = updatedMs
          entry.last_active = s.updated_at
        }
        const provider = entry.providers.get(providerKey)
        if (provider) provider.sessionCount++
        else entry.providers.set(providerKey, { provider: meta.provider, providerKey: meta.providerKey, sessionCount: 1 })
      } else {
        counts.set(key, {
          meta,
          modelName: s.model_name,
          sessionCount: 1,
          last_active: updatedMs > 0 ? s.updated_at : '',
          lastUpdatedMs: updatedMs,
          providers: new Map([[providerKey, { provider: meta.provider, providerKey: meta.providerKey, sessionCount: 1 }]]),
        })
      }
    }
    return [...counts.entries()]
      .map(([key, entry]) => {
        const providers = [...entry.providers.entries()]
          .map(([providerKey, provider]) => ({
            key: providerKey,
            provider: provider.provider,
            providerKey: provider.providerKey,
            session_count: provider.sessionCount,
          }))
          .sort((a, b) => b.session_count - a.session_count || a.provider.localeCompare(b.provider))
        return {
          key,
          name: entry.modelName,
          session_count: entry.sessionCount,
          last_active: entry.last_active,
          ...entry.meta,
          providers,
        }
      })
      .sort((a, b) => b.session_count - a.session_count || a.label.localeCompare(b.label))
  }, [sessions, agentFilter, projectFilter])

  // Reset project filter when the selected project disappears from the list
  // (e.g. after switching agent filter).
  useEffect(() => {
    if (projectFilter && !projectEntries.some(p => p.name === projectFilter)) {
      setProjectFilter('')
    }
  }, [projectFilter, projectEntries])

  useEffect(() => {
    if (modelFilter && !modelEntries.some(m => m.key === modelFilter || m.providers.some(p => p.key === modelFilter))) {
      setModelFilter('')
    }
  }, [modelFilter, modelEntries])

  // Render helper (not an inline component) so Sidebar re-renders — e.g.
  // dismissing the context menu on capture-phase mousedown — reconcile row
  // DOM nodes in place and preserve the pending click/contextmenu event.
  const renderSessionRow = (session: SessionSummary, rowIndex: number) => {
    const selected = session.id === selectedId && (!selectedAgentType || session.agent_type === selectedAgentType)
    const itemKey = sessionItemKey(session)
    const batchChecked = batchMode && effectiveBatchSelectedKeys.has(itemKey)
    const repo = session.repository || ''
    const branch = session.branch || ''

    const parts: string[] = []
    if (session.imported) parts.push(importedBadgeText(t, session.origin_host))
    if (repo) {
      const shortRepo = repo.split('/').slice(-2).join('/')
      parts.push(shortRepo)
    }
    if (branch) parts.push(branch)
    if ((session.rolled_back_turn_count ?? 0) > 0) {
      parts.push(`${formatNumber(locale, session.turn_count)} ${t('sidebar.turns')} · +${formatNumber(locale, session.rolled_back_turn_count ?? 0)} ${t('replay.rolledBack')}`)
    } else {
      parts.push(`${formatNumber(locale, session.message_count || session.turn_count)} ${t('sidebar.messages')}`)
    }
    const live = isSessionLive(session, now)
    if (live) parts.push(t('sidebar.live'))
    if (session.imported && session.case_label) parts.push(session.case_label)
    const metadata = parts.join(' · ')
    const relativeTime = formatRelativeTime(session.updated_at, now, locale)

    const openSession = (e: React.MouseEvent) => {
      if (batchMode) {
        e.preventDefault()
        handleBatchRowToggle(session, e.shiftKey)
        return
      }
      if (!openOnModifiedClick(e, session.agent_type, session.id)) {
        openSessionBySummary(session)
      }
    }

    const overlayBg = selected ? 'var(--bg-surface-selected)' : 'var(--bg-surface-hover)'

    return (
      <div
        onKeyDown={e => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            handleSessionRowKeyDown(e, rowIndex, session, false)
          }
        }}
        className={`group relative rounded-md transition-colors duration-fast ${
          batchChecked
            ? 'bg-[var(--accent-blue)]/10 ring-1 ring-inset ring-[var(--accent-blue)]/30'
            : selected
              ? 'bg-[var(--bg-surface-selected)]'
              : 'hover:bg-[var(--bg-surface-hover)] focus-within:bg-[var(--bg-surface-hover)]'
        }`}
        style={{ paddingTop: '0.375rem', paddingBottom: '0.375rem' }}
      >
        {selected && <span className="absolute left-0 top-1.5 bottom-1.5 w-0.5 rounded-full bg-[var(--accent-blue)]" />}
        <div className="flex items-start gap-1.5 pl-2.5 pr-2">
          {batchMode && (
            <input
              type="checkbox"
              tabIndex={-1}
              checked={batchChecked}
              aria-label={t('sidebar.batchSelectRow', { name: getSessionDisplayName(session) })}
              data-testid="sidebar-batch-checkbox"
              onChange={() => {}}
              onClick={e => {
                e.stopPropagation()
                handleBatchRowToggle(session, e.shiftKey)
              }}
              className="mt-1 h-3.5 w-3.5 flex-shrink-0 cursor-pointer accent-[var(--accent-blue)]"
            />
          )}
          <AgentIcon agentType={session.agent_type} size={20} className="mt-0.5 flex-shrink-0" />
          <div className="min-w-0 flex-1">
            {/* Title row: full remaining width for long names. */}
            <button
              type="button"
              data-session-id={session.id}
              data-agent-type={session.agent_type}
              onClick={openSession}
              onKeyDown={e => handleSessionRowKeyDown(e, rowIndex, session, true)}
              onAuxClick={(e) => { if (!batchMode) openOnModifiedClick(e, session.agent_type, session.id) }}
              onContextMenu={(e) => openContextMenu(e, session)}
              className="w-full text-left cursor-pointer focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--bg-surface)] rounded-sm"
            >
              <div className="text-body text-[var(--text-primary)] truncate flex items-center gap-1.5">
                {live && <span className="w-1.5 h-1.5 rounded-full bg-[var(--success)] flex-shrink-0 animate-pulse" title={t('sidebar.live')} aria-label={t('sidebar.live')} />}
                <span className="truncate" title={getSessionDisplayName(session)}>{getSessionDisplayName(session)}</span>
              </div>
            </button>
            {/* Metadata line gets full width at rest; hover-only actions overlay cleanly on the right without shifting layout. */}
            <div className="mt-0.5 flex min-w-0 items-center gap-0.5">
              <div className="relative flex min-w-0 flex-1 items-center">
                <button
                  type="button"
                  onClick={openSession}
                  onKeyDown={e => handleSessionRowKeyDown(e, rowIndex, session, true)}
                  onAuxClick={(e) => { if (!batchMode) openOnModifiedClick(e, session.agent_type, session.id) }}
                  onContextMenu={(e) => openContextMenu(e, session)}
                  className="min-w-0 flex-1 text-left text-helper text-[var(--text-secondary)] flex items-center gap-1.5 cursor-pointer focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--bg-surface)] rounded-sm"
                >
                  <span className="truncate min-w-0" title={metadata}>{metadata}</span>
                  {/* min-w-0 + truncate: at ~160px sidebar, time yields space instead of colliding with actions */}
                  <time className="ml-auto min-w-0 shrink truncate tabular-nums" dateTime={session.updated_at} title={formatDate(locale, session.updated_at, { dateStyle: 'medium', timeStyle: 'short' })}>
                    {relativeTime}
                  </time>
                </button>
                {/*
                  Hover-only controls sit in an absolute right overlay so resting metadata never
                  truncates prematurely and hovering/focusing never causes a layout shift.
                */}
                <div
                  className="absolute right-0 top-1/2 -translate-y-1/2 flex items-center opacity-0 pointer-events-none transition-opacity duration-fast group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto max-md:static max-md:translate-y-0 max-md:opacity-100 max-md:pointer-events-auto"
                  data-testid="session-row-actions"
                >
                  <span
                    aria-hidden="true"
                    className="pointer-events-none h-5 w-4 flex-shrink-0 max-md:hidden"
                    style={{ background: `linear-gradient(to right, transparent, ${overlayBg})` }}
                  />
                  <div
                    className={`flex items-center gap-0.5 rounded-sm ${
                      selected ? 'bg-[var(--bg-surface-selected)]' : 'bg-[var(--bg-surface-hover)]'
                    } max-md:bg-transparent`}
                  >
                    {!session.bookmarked && (
                      <InstantTooltip text={t('replay.bookmark')} placement="top">
                        <button
                          type="button"
                          onClick={event => { void bookmarkFromRow(event, session) }}
                          className="flex h-5 w-5 items-center justify-center rounded-sm text-[var(--text-muted)] hover:bg-[var(--bg-inset)] hover:text-[var(--warning)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
                          aria-label={t('replay.bookmark')}
                        >
                          <StarIcon size={14} filled={false} strokeWidth={1.75} />
                        </button>
                      </InstantTooltip>
                    )}
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); openSessionInNewTab(session.agent_type, session.id) }}
                      tabIndex={-1}
                      className="w-5 h-5 flex items-center justify-center rounded-sm text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-inset)]"
                      aria-hidden="true"
                      title={t('session.openInNewTab')}
                      data-testid="session-open-new-tab"
                    >
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                        <polyline points="15 3 21 3 21 9" />
                        <line x1="10" y1="14" x2="21" y2="3" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); copyId(session) }}
                      tabIndex={-1}
                      className="w-5 h-5 flex items-center justify-center rounded-sm text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-inset)]"
                      aria-hidden="true"
                      title={t('sidebar.copySessionId')}
                    >
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                      </svg>
                    </button>
                  </div>
                </div>
              </div>
              {session.bookmarked && (
                <div className="flex flex-shrink-0 items-center gap-0.5" data-testid="session-row-bookmark-inline">
                  {session.bookmark_note?.trim() && (
                    <InstantTooltip
                      text={t('bookmark.noteWithValue', { note: session.bookmark_note.trim() })}
                      placement="top"
                      className="flex h-5 w-5 items-center justify-center text-[var(--text-secondary)]"
                    >
                      <button
                        type="button"
                        onClick={event => { event.stopPropagation(); setNoteEditorSession(session) }}
                        className="flex h-5 w-5 items-center justify-center rounded-sm hover:bg-[var(--bg-inset)] hover:text-[var(--text-primary)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
                        aria-label={t('replay.editBookmarkNote')}
                      >
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M5 3.75h10.5L20 8.25v12H5z" />
                          <path d="M15.5 3.75v4.5H20" />
                          <path d="M8.5 13h7M8.5 16.5h5" />
                        </svg>
                      </button>
                    </InstantTooltip>
                  )}
                  <InstantTooltip
                    text={t('replay.removeBookmark')}
                    placement="top"
                  >
                    <button
                      type="button"
                      onClick={event => { void bookmarkFromRow(event, session) }}
                      className="flex h-5 w-5 items-center justify-center rounded-sm text-[var(--accent-blue)] hover:bg-[var(--bg-inset)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
                      aria-label={t('replay.removeBookmark')}
                    >
                      <StarIcon size={14} filled={true} strokeWidth={1.75} />
                    </button>
                  </InstantTooltip>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    )
  }

  const effectiveWidth = isMobile ? 'min(86vw, 340px)' : `${width}px`

  if (loading) {
    return (
      <aside
        id="session-sidebar"
        data-testid="session-sidebar"
        className="h-full flex-shrink-0 border-r border-[var(--border-default)] bg-[var(--bg-surface)]"
        style={{ width: effectiveWidth }}
      >
        <div className="p-4">
          <h2 className="text-nav font-semibold text-[var(--text-primary)]">{t('sidebar.sessions')}</h2>
          <div className="mt-3 space-y-2">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="h-7 bg-[var(--bg-surface-hover)] rounded-sm animate-pulse" />
            ))}
          </div>
        </div>
      </aside>
    )
  }

  return (
    <aside
      ref={asideRef}
      id="session-sidebar"
      data-testid="session-sidebar"
      className="h-full flex-shrink-0 border-r border-[var(--border-default)] bg-[var(--bg-surface)] relative flex flex-col"
      style={{ width: effectiveWidth }}
      aria-label={t('sidebar.sessions')}
    >
      {/* Header */}
      <div className="p-4 flex items-center justify-between flex-shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <button type="button" onClick={onHome} aria-label={t('home.overview')} title={t('home.overview')} data-testid="sidebar-home" className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[var(--accent-blue)]/10 text-helper font-bold text-[var(--accent-blue)] hover:bg-[var(--accent-blue)]/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]">SI</button>
          <h2 className="text-nav font-semibold text-[var(--text-primary)] truncate">{t('sidebar.sessions')}</h2>
          {(isMobile || width >= 220) && (
            <span className="text-helper text-[var(--text-muted)] flex-shrink-0">{formatNumber(locale, sessions.length)} {t('sidebar.total')}</span>
          )}
          {liveCount > 0 && (isMobile || width >= 300) && (
            <span className="text-helper text-[var(--success)] flex-shrink-0 flex items-center gap-1">
              <span className="w-1.5 h-1.5 rounded-full bg-[var(--success)] animate-pulse" />
              {formatNumber(locale, liveCount)} {t('sidebar.live')}
            </span>
          )}
          {disconnected && (
            <span className="text-helper text-[var(--warning)] flex-shrink-0" title={t('sidebar.disconnectedHelp')}>
              {t('sidebar.disconnected')}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1 flex-shrink-0">
          {onHide && (
          <button
            type="button"
            onClick={onHide}
            aria-label={t('sidebar.hide')}
            title={t('sidebar.hideTitle', { shortcut: sessionListShortcut ?? 'Ctrl+B' })}
            aria-controls="session-sidebar"
            aria-expanded={true}
            data-testid="sidebar-hide"
            className="ml-1 w-6 h-6 flex items-center justify-center rounded-md text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] transition-colors duration-fast focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
          >
            <PanelLeftCloseIcon />
          </button>
          )}
        </div>
      </div>

      {/* Filter Bar */}
      <div className="px-4 pb-2 flex flex-shrink-0 items-center gap-1.5">
        <div className="relative min-w-0 flex-1">
          <svg className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-[var(--text-muted)] pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="11" cy="11" r="8" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
          </svg>
          <input
            ref={searchRef}
            type="text"
            placeholder={t('sidebar.filter')}
            value={query}
            onChange={e => handleManualQueryChange(e.target.value)}
            className="w-full h-[34px] rounded-md border border-[var(--border-default)] bg-[var(--bg-inset)] pl-8 pr-7 text-body text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-blue)] focus:outline-hidden focus:ring-2 focus:ring-[var(--accent-blue)]/20 focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--bg-surface)]"
          />
          {query && (
            <button
              onClick={() => handleManualQueryChange('')}
              className="absolute right-1 top-1/2 -translate-y-1/2 w-5 h-5 flex items-center justify-center rounded-sm text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] transition-colors duration-fast"
              aria-label={t('sidebar.clearFilter')}
            >
              &times;
            </button>
          )}
        </div>
        <InstantTooltip
          text={bookmarksOnly ? t('sidebar.showAllSessions') : t('sidebar.bookmarksOnly', { count: bookmarkCount })}
          placement="bottom"
        >
          <button
            type="button"
            role="switch"
            aria-checked={bookmarksOnly}
            aria-label={bookmarksOnly ? t('sidebar.showAllSessions') : t('sidebar.bookmarksOnly', { count: bookmarkCount })}
            onClick={handleManualBookmarksOnlyToggle}
            className={`inline-flex h-[34px] w-[34px] flex-shrink-0 items-center justify-center rounded-md border transition-colors duration-fast focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)] ${
              bookmarksOnly
                ? 'border-[var(--accent-blue)]/40 bg-[var(--accent-blue)]/10 text-[var(--accent-blue)]'
                : 'border-[var(--border-default)] bg-[var(--bg-inset)] text-[var(--text-muted)] hover:border-[var(--border-muted)] hover:text-[var(--warning)]'
            }`}
          >
            <StarIcon size={16} filled={bookmarksOnly} />
          </button>
        </InstantTooltip>
      </div>

      {/* Agent Filter */}
      <AgentFilter
        agents={effectiveAgents}
        selected={agentFilter}
        onSelect={handleManualAgentFilter}
      />

      {/* Compact single-row Project + Model filter bar */}
      {(projectEntries.length > 0 || modelEntries.length > 0) && (
        <div
          className="px-3 pb-2 flex flex-shrink-0 items-center gap-1.5"
          data-testid="sidebar-compact-filters"
        >
          <ProjectFilter
            projects={projectEntries}
            selected={projectFilter}
            onSelect={handleManualProjectFilter}
            compact
          />
          <ModelFilter
            models={modelEntries}
            selected={modelFilter}
            onSelect={handleManualModelFilter}
            compact
          />
        </div>
      )}

      {/* Compact Sort + Batch Select bar */}
      <div className="px-3 pb-2 flex flex-shrink-0 items-center gap-1.5">
        <select
          data-testid="sidebar-sort"
          aria-label={t('sidebar.sortLabel')}
          value={sortMode}
          onChange={e => handleSortChange(parseSidebarSortMode(e.target.value))}
          className="h-7 min-w-0 flex-1 rounded-md border border-[var(--border-default)] bg-[var(--bg-inset)] px-2 text-helper text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] focus:border-[var(--accent-blue)] focus:outline-hidden focus:ring-2 focus:ring-[var(--accent-blue)]/20 transition-colors duration-fast"
        >
          <option value="recent">{t('sidebar.sort.recent')}</option>
          <option value="created">{t('sidebar.sort.created')}</option>
          <option value="turns">{t('sidebar.sort.turns')}</option>
          <option value="name">{t('sidebar.sort.name')}</option>
        </select>
        <button
          type="button"
          data-testid="sidebar-batch-toggle"
          aria-pressed={batchMode}
          title={t('sidebar.batchToggleTitle')}
          onClick={toggleBatchMode}
          className={`inline-flex h-7 flex-shrink-0 items-center gap-1 rounded-md border px-2 text-helper transition-colors duration-fast focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)] ${
            batchMode
              ? 'border-[var(--accent-blue)]/40 bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] font-medium'
              : 'border-[var(--border-default)] bg-[var(--bg-inset)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
          }`}
        >
          <svg className="h-3.5 w-3.5 flex-shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="3" y="5" width="6" height="6" rx="1" />
            <path d="m4.5 8 1 1 2-2" />
            <line x1="13" y1="8" x2="21" y2="8" />
            <rect x="3" y="13" width="6" height="6" rx="1" />
            <line x1="13" y1="16" x2="21" y2="16" />
          </svg>
          <span>{batchMode ? t('sidebar.batchDone') : t('sidebar.batchSelect')}</span>
        </button>
      </div>

      {/* Sticky Batch Action Bar */}
      {batchMode && (
        <div
          data-testid="sidebar-batch-bar"
          className="mx-3 mb-2 flex flex-shrink-0 flex-col gap-1.5 rounded-md border border-[var(--accent-blue)]/30 bg-[var(--accent-blue)]/5 px-2.5 py-1.5"
        >
          <div className="flex items-center justify-between gap-1.5">
            <span className="truncate text-meta font-medium text-[var(--text-primary)] tabular-nums" data-testid="sidebar-batch-count">
              {t('sidebar.batchSelected', { count: batchSelectedSessions.length })}
            </span>
            <div className="flex items-center gap-1 flex-shrink-0">
              <button
                type="button"
                data-testid="sidebar-batch-select-all"
                onClick={handleBatchSelectAll}
                disabled={orderedVisibleKeys.length === 0 || batchSelectedSessions.length === orderedVisibleKeys.length || batchBusy}
                title={t('sidebar.batchSelectAllTitle', { count: orderedVisibleKeys.length })}
                className="h-6 rounded-sm border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 text-meta text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 transition-colors duration-fast focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
              >
                {t('sidebar.batchSelectAll')}
              </button>
              <button
                type="button"
                data-testid="sidebar-batch-clear"
                onClick={handleBatchClear}
                disabled={batchSelectedSessions.length === 0 || batchBusy}
                className="h-6 rounded-sm border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 text-meta text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40 transition-colors duration-fast focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
              >
                {t('sidebar.batchClear')}
              </button>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              data-testid="sidebar-batch-export"
              onClick={handleBatchExport}
              disabled={batchSelectedSessions.length === 0 || batchBusy}
              className="h-6 flex-1 min-w-[54px] rounded-sm border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 text-meta text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] disabled:opacity-40 transition-colors duration-fast focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
            >
              {t('sidebar.batchExport')}
            </button>
            <button
              type="button"
              data-testid="sidebar-batch-bookmark"
              onClick={() => { void handleBatchBookmark() }}
              disabled={batchSelectedSessions.length === 0 || batchBusy}
              className="h-6 flex-1 min-w-[60px] rounded-sm border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 text-meta text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] disabled:opacity-40 transition-colors duration-fast focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
            >
              {t('sidebar.batchBookmark')}
            </button>
            <InstantTooltip
              text={
                batchSelectedSessions.length > 0 && deletableBatchSelected.length === 0
                  ? t('sidebar.batchDeleteNoneDeletable')
                  : undefined
              }
              placement="top"
              className="flex-1 min-w-[54px]"
            >
              <button
                type="button"
                data-testid="sidebar-batch-delete"
                onClick={() => { void handleBatchDelete() }}
                disabled={deletableBatchSelected.length === 0 || batchBusy}
                title={
                  batchSelectedSessions.length > 0 && deletableBatchSelected.length === 0
                    ? t('sidebar.batchDeleteNoneDeletable')
                    : undefined
                }
                className="h-6 w-full rounded-sm border border-[var(--error)]/40 bg-[var(--bg-surface)] px-1.5 text-meta text-[var(--error)] hover:bg-[var(--error)]/10 disabled:opacity-40 transition-colors duration-fast focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--error)]"
              >
                {t('sidebar.batchDelete')}
              </button>
            </InstantTooltip>
          </div>
        </div>
      )}

      {/* Restore previous filters banner after non-destructive Global Search landing */}
      {restorableFilters && (
        <div className="px-3 pb-2 flex-shrink-0">
          <div
            role="status"
            data-testid="sidebar-restore-filters"
            className="flex items-center gap-1 rounded-md border border-[var(--accent-blue)]/30 bg-[var(--accent-blue)]/10 px-2 py-1 text-helper"
          >
            <button
              type="button"
              onClick={restorePreviousFilters}
              data-testid="sidebar-restore-filters-action"
              title={t('sidebar.filtersRelaxedHelp', { count: restorableFilters.relaxedFields.length })}
              className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm text-left font-medium text-[var(--accent-blue)] hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
            >
              <svg className="h-3.5 w-3.5 flex-shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 7v6h6" />
                <path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13" />
              </svg>
              <span className="truncate">{t('sidebar.restoreFilters')}</span>
            </button>
            <button
              type="button"
              onClick={() => setRestorableFilters(null)}
              aria-label={t('sidebar.dismissRestoreFilters')}
              title={t('sidebar.dismissRestoreFilters')}
              data-testid="sidebar-restore-filters-dismiss"
              className="flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-sm text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] transition-colors duration-fast focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
            >
              &times;
            </button>
          </div>
        </div>
      )}

      {/* Session List */}
      <div className="px-2 flex-1 min-h-0">
        {error ? (
          <div className="px-3 py-8 text-center">
            <div className="mx-auto mb-2 flex h-7 w-7 items-center justify-center rounded-md bg-[var(--bg-inset)] text-helper text-[var(--warning)]">!</div>
            <div className="text-nav font-medium text-[var(--text-primary)]">{t('sidebar.backendUnavailable')}</div>
            <div className="mt-1 text-helper text-[var(--text-muted)]">{t('sidebar.backendUnavailableHelp')}</div>
          </div>
        ) : filtered.length === 0 ? (
          <div className="px-3 py-8 text-center">
            <div className="mx-auto mb-2 flex h-7 w-7 items-center justify-center rounded-md bg-[var(--bg-inset)] text-helper text-[var(--text-muted)]">⌕</div>
            <div className="text-nav font-medium text-[var(--text-primary)]">{t('sidebar.noMatches')}</div>
            <div className="mt-1 text-helper text-[var(--text-muted)]">{t('sidebar.tryAnother')}</div>
            {hasActiveFilters && (
              <button
                onClick={handleClearAllFilters}
                className="mt-3 h-7 px-3 rounded-md border border-[var(--border-default)] text-meta text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] transition-colors duration-fast focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
              >
                {t('sidebar.clearFilters')}
              </button>
            )}
          </div>
        ) : (
          <Virtuoso
            ref={listRef}
            className="h-full"
            data={virtualRows}
            computeItemKey={(_, item) => sidebarVirtualRowKey(item)}
            components={VIRTUOSO_COMPONENTS}
            itemContent={(index, item) => (
              item.kind === 'group' ? (
                <div
                  data-testid="sidebar-group-header"
                  data-group-id={item.id}
                  className="flex items-center justify-between px-2.5 pt-2.5 pb-1 text-[11px] font-semibold uppercase tracking-wide text-[var(--text-muted)] select-none"
                >
                  <span className="flex min-w-0 items-center gap-1.5 truncate">
                    {item.id === 'live' && (
                      <span className="h-1.5 w-1.5 flex-shrink-0 rounded-full bg-[var(--success)] animate-pulse" aria-hidden="true" />
                    )}
                    <span className="truncate">{t(item.labelKey)}</span>
                  </span>
                  <span className="ml-2 flex-shrink-0 tabular-nums text-[var(--text-muted)]">
                    {formatNumber(locale, item.count)}
                  </span>
                </div>
              ) : (
                <div className="py-0.5">
                  {renderSessionRow(item.session, index)}
                </div>
              )
            )}
          />
        )}
      </div>

      {/* Footer: 常驻版本号，点击 ⓘ 打开设置「关于」 */}
      <div className="flex flex-shrink-0 items-center justify-between border-t border-[var(--border-muted)] px-4 py-1.5">
        <span className="truncate text-meta text-[var(--text-muted)]" data-testid="sidebar-version">
          Session Insight{version ? ` ${version}` : ''}
        </span>
        <InstantTooltip text={t('sidebar.about')} placement="top">
          <button
            type="button"
            aria-label={t('sidebar.about')}
            onClick={() =>
              window.dispatchEvent(new CustomEvent('si-open-settings', { detail: { tab: 'about' } }))
            }
            className="ml-2 flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors duration-fast hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
          >
            <InfoIcon className="h-3.5 w-3.5" />
          </button>
        </InstantTooltip>
      </div>

      {/* Resize handle (desktop only) */}
      {!isMobile && (
        <div
          onPointerDown={beginResize}
          className="absolute right-0 top-0 h-full w-2 cursor-col-resize hover:bg-[var(--accent-blue)]/30 active:cursor-col-resize"
          title={t('sidebar.resize')}
        />
      )}

      {/* Context Menu — portaled to body without a click-swallowing backdrop so outside clicks pass through in one click */}
      {contextMenu && createPortal(
          <div
            ref={contextMenuRef}
            role="menu"
            data-testid="session-context-menu"
            onContextMenu={e => e.preventDefault()}
            className="fixed z-[var(--z-toast,50)] w-60 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-lg py-1 text-body"
            style={{
              left: contextMenuPos?.left ?? contextMenu.x,
              top: contextMenuPos?.top ?? contextMenu.y,
            }}
          >
            <button
              className="w-full text-left px-3 py-1.5 text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] transition-colors duration-fast"
              data-testid="session-context-open-new-tab"
              onClick={() => { openSessionInNewTab(contextMenu.session.agent_type, contextMenu.session.id); setContextMenu(null) }}
            >
              {t('session.openInNewTab')}
            </button>
            <button
              className="w-full text-left px-3 py-1.5 text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] transition-colors duration-fast"
              data-testid="session-context-open-split"
              onClick={() => {
                window.dispatchEvent(
                  new CustomEvent('si-open-split-session', {
                    detail: { id: contextMenu.session.id, agentType: contextMenu.session.agent_type },
                  }),
                )
                setContextMenu(null)
              }}
            >
              {t('sidebar.openInSplitView')}
            </button>
            <InstantTooltip
              text={
                contextMenu.session.bookmarked
                  ? (contextMenu.session.bookmark_note?.trim()
                    ? t('replay.bookmarkedWithNote', { note: contextMenu.session.bookmark_note.trim() })
                    : t('replay.bookmarkedWithoutNote'))
                  : t('replay.bookmarkHint')
              }
              placement="cursor"
              className="block w-full"
            >
              <button
                className="w-full text-left px-3 py-1.5 text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] transition-colors duration-fast"
                onClick={() => { void toggleSessionBookmark(contextMenu.session); setContextMenu(null) }}
              >
                {contextMenu.session.bookmarked ? t('replay.removeBookmark') : t('replay.bookmark')}
              </button>
            </InstantTooltip>
            {contextMenu.session.bookmarked && (
              <InstantTooltip
                text={contextMenu.session.bookmark_note?.trim() || t('replay.noBookmarkReason')}
                placement="cursor"
                className="block w-full"
              >
                <button
                  className="w-full text-left px-3 py-1.5 text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] transition-colors duration-fast"
                  onClick={() => {
                    setNotePopover(null)
                    setNoteEditorSession(contextMenu.session)
                    setContextMenu(null)
                  }}
                >
                  {contextMenu.session.bookmark_note?.trim() ? t('replay.editBookmarkNote') : t('replay.addBookmarkNote')}
                </button>
              </InstantTooltip>
            )}
            <button
              className="w-full text-left px-3 py-1.5 text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] transition-colors duration-fast"
              onClick={() => { copyId(contextMenu.session); setContextMenu(null) }}
            >
              {t('sidebar.copySessionId')}
            </button>
            <button
              className="w-full text-left px-3 py-1.5 text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] transition-colors duration-fast"
              onClick={() => { void copyAgentAndId(contextMenu.session); setContextMenu(null) }}
            >
              {t('sidebar.copyAgentAndId')}
            </button>
            {(() => {
              const session = contextMenu.session
              const plan = contextResumePlan
              const resume = presentSidebarResume(plan, isSessionLive(contextMenu.session, now))
              if (!plan || !resume.command) return <button className="w-full text-left px-3 py-1.5 text-[var(--text-muted)] cursor-not-allowed" disabled title={plan ? t('sidebar.resumeUnsupported') : undefined}>{t('sidebar.copyResume')}</button>
              const rollbackInfo = (session.rolled_back_turn_count ?? 0) > 0
                ? t('sidebar.rollbackInfo', { count: session.rolled_back_turn_count ?? 0, turn: session.turn_count })
                : ''
              return <>
                {rollbackInfo && (
                  <div className="px-3 py-1.5 text-meta text-[var(--warning)] border-y border-[var(--border-muted)]">
                    ↩ {rollbackInfo}
                  </div>
                )}
                <button
                  className="w-full text-left px-3 py-1.5 text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] transition-colors duration-fast"
                  title={rollbackInfo || undefined}
                  onClick={() => {
                    if (resume.isLive) setResumeConfirm({ session, unsafe: false, plan })
                    else void copyResumeCmd(session, false, plan)
                    setContextMenu(null)
                  }}
                >
                  {t('sidebar.copyResume')}
                </button>
                {resume.supportsUnsafe && (
                  <button
                    className="w-full text-left px-3 py-1.5 text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] transition-colors duration-fast"
                    title={t('sidebar.unsafeHint', { rollback: rollbackInfo ? `; ${rollbackInfo}` : '' })}
                    onClick={() => {
                      if (resume.isLive) setResumeConfirm({ session, unsafe: true, plan })
                      else void copyResumeCmd(session, true, plan)
                      setContextMenu(null)
                    }}
                  >
                    {t('sidebar.copyResumeUnsafe')} (<span className="text-[var(--error)]">{t('sidebar.unsafe')}</span>)
                  </button>
                )}
              </>
            })()}
            {deletableAgents.has(contextMenu.session.agent_type) && (
              <>
                <div className="my-1 border-t border-[var(--border-default)]" />
                <button
                  className="w-full text-left px-3 py-1.5 text-[var(--error)] hover:bg-[var(--bg-surface-hover)] transition-colors duration-fast"
                  onClick={() => { setDeleteTarget(contextMenu.session); setContextMenu(null) }}
                >
                  {t('sidebar.deleteSession')}
                </button>
              </>
            )}
          </div>,
        document.body
      )}

      {noteEditorSession && (
        <BookmarkNoteEditor
          session={noteEditorSession}
          onSave={saveBookmarkNote}
          onClose={() => setNoteEditorSession(null)}
        />
      )}

      {notePopover && (
        <BookmarkNoteEditor
          session={notePopover.session}
          anchor={notePopover.anchor}
          title={t('bookmark.addNoteTitle')}
          onSave={saveBookmarkNote}
          onClose={() => setNotePopover(null)}
        />
      )}

      {/* Delete confirmation dialog */}
      {deleteTarget && (
        <DeleteSessionDialog
          session={deleteTarget}
          onClose={() => setDeleteTarget(null)}
          onDeleted={handleSessionDeleted}
        />
      )}

      {/* Export/import bundle dialog — offers the currently filtered list, or batch-selected sessions.
          Prefer the focused row when it is in the filter; never pre-select all. */}
      {showExportImport && (
        <ExportImportModal
          sessions={exportSessionsOverride ?? orderedVisibleSessions}
          preferred={exportSessionsOverride ? (exportSessionsOverride[0] ?? null) : exportPreferred}
          onClose={() => {
            setShowExportImport(false)
            setExportSessionsOverride(null)
          }}
        />
      )}
      {confirmDialog}
      {showChangeRequestLookup && (
        <ChangeRequestLookupDialog
          onClose={() => setShowChangeRequestLookup(false)}
          onSelectSession={onSelect}
        />
      )}

      {/* 活跃会话复制恢复命令的再确认弹窗 */}
      {resumeConfirm && createPortal(
        <>
          <div
            className="fixed inset-0 z-[calc(var(--z-toast,50)+1)] bg-[rgba(0,0,0,var(--opacity-overlay,0.4))]"
            onClick={() => setResumeConfirm(null)}
          />
          <div
            role="dialog"
            aria-modal="true"
            aria-label={t('sidebar.resumeTitle')}
            className="fixed left-1/2 top-1/3 z-[calc(var(--z-toast,50)+2)] w-[420px] -translate-x-1/2 rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] p-4 shadow-lg"
          >
            <h3 className="text-nav font-semibold text-[var(--text-primary)]">{t('sidebar.resumeTitle')}</h3>
            <div className="mt-2 text-body text-[var(--text-secondary)] break-all">
              <span className="text-[var(--text-primary)]">{getSessionDisplayName(resumeConfirm.session)}</span>
              <span className="ml-1.5 text-meta text-[var(--text-muted)]">{getAgentLabel(resumeConfirm.session.agent_type)}</span>
            </div>
            <p className="mt-3 text-body text-[var(--text-secondary)]">
              {t('sidebar.resumeLiveWarning')}
            </p>
            {(resumeConfirm.session.rolled_back_turn_count ?? 0) > 0 && (
              <p className="mt-2 text-body text-[var(--warning)]">
                {t('sidebar.resumeRollback', { count: resumeConfirm.session.rolled_back_turn_count ?? 0, turn: resumeConfirm.session.turn_count })}
              </p>
            )}
            <div className="mt-4 flex items-center justify-end gap-2">
              <button
                onClick={() => setResumeConfirm(null)}
                className="h-7 px-3 rounded-md border border-[var(--border-default)] text-nav text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] transition-colors duration-fast focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
              >
                {t('common.cancel')}
              </button>
              <button
                onClick={() => {
                  const target = resumeConfirm
                  setResumeConfirm(null)
                  void copyResumeCmd(target.session, target.unsafe, target.plan)
                }}
                className="h-7 px-3 rounded-md bg-[var(--accent-blue)] text-nav text-white hover:opacity-90 transition-opacity duration-fast focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
              >
                {t('sidebar.copyAnyway')}
              </button>
            </div>
          </div>
        </>,
        document.body
      )}

      {/* Toast */}
      {toast && (
        <div className="absolute bottom-4 left-1/2 -translate-x-1/2 z-[var(--z-toast)] px-3 py-1.5 rounded-md bg-[var(--text-primary)] text-[var(--text-inverse)] text-meta shadow-lg animate-pulse">
          {toast}
        </div>
      )}
    </aside>
  )
}
