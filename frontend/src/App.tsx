import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import Sidebar from './components/Sidebar'
import HomeDashboard from './components/HomeDashboard'
import ReplayView, { type ReplayCommandActions } from './components/ReplayView'
import FileViewer from './components/FileViewer'
import CodingQuotaDialog from './components/CodingQuotaDialog'
import SnippetPage from './components/SnippetPage'
import CommandPalette from './components/CommandPalette'
import GlobalSearch, { SidebarControlContext } from './components/GlobalSearch'
import AgentIcon from './components/AgentIcon'
import { CloseIcon } from './components/icons'
import type { BookmarkChange } from './bookmarkState'
import { emptyHomeQuery, type HomeQuery, type SessionSearchMatch } from './api'
import { resolveSearchTarget } from './toolbarState'
import { useI18n } from './i18n'
import { resolveIsDark, setThemePreference } from './theme'
import {
  isCommandPaletteHotkey,
  type CommandPaletteItem,
} from './commandPaletteModel'
import {
  SPLIT_RATIO_DEFAULT,
  clampSplitRatio,
  computeSplitRatioFromPointer,
  readSplitRatio,
  writeSplitRatio,
} from './splitWorkspaceState'
import {
  buildUrlForHash,
  createInitialRouteState,
  isSnippetsHash,
  parseFileRoute,
  transitionBackfillSessionAgent,
  transitionCloseSnippetsBack,
  transitionCloseSplitSession,
  transitionLocationHashChange,
  transitionOpenSplitSession,
  transitionPromoteSplitSession,
  transitionSelectSession,
  transitionSessionDeleted,
  transitionShowHome,
  transitionSwapSplitSessions,
  type AppRouteState,
  type RouteTransition,
} from './sessionLink'

const SIDEBAR_HIDDEN_KEY = 'si-sidebar-hidden'

function readSidebarHidden(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_HIDDEN_KEY) === '1'
  } catch {
    return false
  }
}

function writeSidebarHidden(hidden: boolean): void {
  try {
    localStorage.setItem(SIDEBAR_HIDDEN_KEY, hidden ? '1' : '0')
  } catch {
    // Storage is optional; keep the in-memory UI state working.
  }
}

function detectMacPlatform(): boolean {
  const platform =
    typeof navigator !== 'undefined'
      ? ((navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform
        || navigator.userAgent
        || navigator.platform
        || '')
      : ''
  return /Mac|iPhone|iPad|iPod/i.test(platform)
}

function modifierShortcut(key: string): string {
  return detectMacPlatform() ? `⌘${key}` : `Ctrl+${key}`
}

export default function App() {
  const { locale, setPreference, t } = useI18n()
  const [routeState, setRouteState] = useState<AppRouteState>(() => createInitialRouteState(window.location.hash))
  const routeStateRef = useRef<AppRouteState>(routeState)
  const [sidebarHidden, setSidebarHidden] = useState(readSidebarHidden)
  const [showCodingQuotas, setShowCodingQuotas] = useState(false)
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false)
  const [splitRatio, setSplitRatio] = useState<number>(() => readSplitRatio())
  const splitRatioRef = useRef(splitRatio)
  splitRatioRef.current = splitRatio
  const [isDraggingSplit, setIsDraggingSplit] = useState(false)
  const splitContainerRef = useRef<HTMLDivElement | null>(null)
  const [splitSessionMeta, setSplitSessionMeta] = useState<{ id: string; agentType: string; title: string } | null>(null)
  const primaryReplayActionsRef = useRef<ReplayCommandActions | null>(null)
  const [homeQuery, setHomeQuery] = useState<HomeQuery>(emptyHomeQuery)
  const [bookmarkChange, setBookmarkChange] = useState<BookmarkChange | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchTarget, setSearchTarget] = useState<{ sessionId: string; agentType: string; query: string; match?: SessionSearchMatch } | null>(null)
  // Root ancestor of a subagent session opened from global search: ReplayView
  // shows the child transcript but offers a back-to-parent breadcrumb.
  const [searchRootRef, setSearchRootRef] = useState<{ sessionId: string; childAgentType: string; root: { id: string; agentType: string; name: string } } | null>(null)
  const sessionListShortcut = modifierShortcut('B')
  const findShortcut = modifierShortcut('F')

  const applyRouteTransition = useCallback((transition: RouteTransition) => {
    routeStateRef.current = transition.state
    if (transition.historyAction.kind === 'push') {
      const nextUrl = buildUrlForHash(window.location.pathname, window.location.search, transition.historyAction.hash)
      window.history.pushState(null, '', nextUrl)
    } else if (transition.historyAction.kind === 'replace') {
      const nextUrl = buildUrlForHash(window.location.pathname, window.location.search, transition.historyAction.hash)
      window.history.replaceState(null, '', nextUrl)
    }
    setRouteState(transition.state)
  }, [])

  useEffect(() => {
    const syncFromLocation = () => {
      const nextHash = window.location.hash
      const prev = routeStateRef.current
      const next = transitionLocationHashChange(prev, nextHash)
      if (next === prev) return
      routeStateRef.current = next
      setRouteState(next)
      if (!isSnippetsHash(next.hash)) {
        setSearchTarget(null)
        setSearchRootRef(null)
      }
    }
    window.addEventListener('popstate', syncFromLocation)
    window.addEventListener('hashchange', syncFromLocation)
    return () => {
      window.removeEventListener('popstate', syncFromLocation)
      window.removeEventListener('hashchange', syncFromLocation)
    }
  }, [])

  const fileRoute = parseFileRoute(routeState.hash)
  const snippetsRoute = isSnippetsHash(routeState.hash)
  const { selectedId, selectedAgentType, splitSession, sidebarFocusTarget } = routeState
  const isSplitActive = Boolean(selectedId && splitSession)

  useEffect(() => {
    if (!splitSession) setSplitSessionMeta(null)
  }, [splitSession])

  const persistSidebarHidden = useCallback((hidden: boolean) => {
    writeSidebarHidden(hidden)
    setSidebarHidden(hidden)
  }, [])

  const showSidebar = useCallback(() => {
    persistSidebarHidden(false)
  }, [persistSidebarHidden])

  const sidebarControlValue = useMemo(
    () => ({
      sidebarHidden,
      onShowSidebar: showSidebar,
      sessionListShortcut,
    }),
    [sidebarHidden, showSidebar, sessionListShortcut],
  )

  const toggleSessionList = useCallback(() => {
    setSidebarHidden(hidden => {
      const nextHidden = !hidden
      writeSidebarHidden(nextHidden)
      return nextHidden
    })
  }, [])

  // Global Ctrl+B / ⌘B (toggle sidebar) and Ctrl+Shift+P / ⌘⇧P (Command Palette).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (isCommandPaletteHotkey(event)) {
        event.preventDefault()
        event.stopPropagation()
        setCommandPaletteOpen(open => !open)
        return
      }
      if (event.isComposing || event.repeat || event.altKey || event.shiftKey) return
      if (!(event.ctrlKey || event.metaKey)) return
      if (event.key !== 'b' && event.key !== 'B') return
      event.preventDefault()
      toggleSessionList()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [toggleSessionList])

  useEffect(() => {
    const openPalette = () => setCommandPaletteOpen(true)
    window.addEventListener('si-open-command-palette', openPalette)
    return () => window.removeEventListener('si-open-command-palette', openPalette)
  }, [])

  const showHome = useCallback(() => {
    setSearchTarget(null)
    setSearchRootRef(null)
    applyRouteTransition(transitionShowHome(routeStateRef.current, window.location.hash))
  }, [applyRouteTransition])

  const selectSession = useCallback((
    id: string,
    agentType?: string,
    focusSidebar = false,
    nextSearchQuery?: string,
    rootRef?: { id: string; agentType: string; name: string },
    match?: SessionSearchMatch,
  ) => {
    const transition = transitionSelectSession(routeStateRef.current, window.location.hash, {
      id,
      agentType,
      focusSidebar,
      rootRef,
    })
    const resolvedAgent = transition.state.selectedAgentType
    const resolvedId = transition.state.selectedId
    if (!resolvedId) {
      setSearchTarget(null)
      setSearchRootRef(null)
      applyRouteTransition(transition)
      return
    }
    setSearchTarget(resolveSearchTarget({
      sessionId: resolvedId,
      agentType: resolvedAgent,
      searchQuery: nextSearchQuery,
      match,
    }))
    setSearchRootRef(focusSidebar && rootRef && resolvedAgent
      ? { sessionId: resolvedId, childAgentType: resolvedAgent, root: rootRef }
      : null)
    applyRouteTransition(transition)
    if (focusSidebar) persistSidebarHidden(false)
  }, [applyRouteTransition, persistSidebarHidden])

  const openSplitSession = useCallback((id: string, agentType?: string) => {
    const resolvedAgent = agentType?.trim() || routeStateRef.current.selectedAgentType || ''
    if (!id.trim() || !resolvedAgent) return
    const transition = transitionOpenSplitSession(routeStateRef.current, window.location.hash, {
      id: id.trim(),
      agentType: resolvedAgent,
    })
    if (transition.state !== routeStateRef.current || transition.historyAction.kind !== 'none') {
      applyRouteTransition(transition)
    }
  }, [applyRouteTransition])

  const closeSplitSession = useCallback(() => {
    const transition = transitionCloseSplitSession(routeStateRef.current, window.location.hash)
    if (transition.state !== routeStateRef.current || transition.historyAction.kind !== 'none') {
      applyRouteTransition(transition)
    }
  }, [applyRouteTransition])

  const swapSplitSessions = useCallback(() => {
    const transition = transitionSwapSplitSessions(routeStateRef.current, window.location.hash)
    if (transition.state !== routeStateRef.current || transition.historyAction.kind !== 'none') {
      setSearchTarget(null)
      setSearchRootRef(null)
      applyRouteTransition(transition)
    }
  }, [applyRouteTransition])

  const promoteSplitSession = useCallback(() => {
    const transition = transitionPromoteSplitSession(routeStateRef.current, window.location.hash)
    if (transition.state !== routeStateRef.current || transition.historyAction.kind !== 'none') {
      setSearchTarget(null)
      setSearchRootRef(null)
      applyRouteTransition(transition)
    }
  }, [applyRouteTransition])

  // Listen for split-view requests from Sidebar context menu or ReplayView child-context bar.
  useEffect(() => {
    const onOpenSplit = (event: Event) => {
      const detail = (event as CustomEvent<{ id?: string; agentType?: string }>).detail
      if (!detail?.id) return
      openSplitSession(detail.id, detail.agentType)
    }
    window.addEventListener('si-open-split-session', onOpenSplit)
    return () => window.removeEventListener('si-open-split-session', onOpenSplit)
  }, [openSplitSession])

  const handleSessionAgentResolved = useCallback((id: string, agentType: string) => {
    const transition = transitionBackfillSessionAgent(routeStateRef.current, window.location.hash, id, agentType)
    if (transition.state !== routeStateRef.current || transition.historyAction.kind !== 'none') {
      applyRouteTransition(transition)
    }
  }, [applyRouteTransition])

  const handleSplitDividerPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    const container = splitContainerRef.current
    if (!container) return
    setIsDraggingSplit(true)
    const prevCursor = document.body.style.cursor
    const prevUserSelect = document.body.style.userSelect
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'

    const onMove = (moveEvent: PointerEvent) => {
      const rect = container.getBoundingClientRect()
      const next = computeSplitRatioFromPointer(moveEvent.clientX, rect.left, rect.width)
      splitRatioRef.current = next
      setSplitRatio(next)
    }

    const onEnd = () => {
      setIsDraggingSplit(false)
      document.body.style.cursor = prevCursor
      document.body.style.userSelect = prevUserSelect
      writeSplitRatio(splitRatioRef.current)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onEnd)
      window.removeEventListener('pointercancel', onEnd)
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onEnd)
    window.addEventListener('pointercancel', onEnd)
  }, [])

  const handleSplitDividerKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    let next: number | null = null
    if (event.key === 'ArrowLeft') next = clampSplitRatio(splitRatioRef.current - 0.05)
    else if (event.key === 'ArrowRight') next = clampSplitRatio(splitRatioRef.current + 0.05)
    else if (event.key === 'Home') next = 0.25
    else if (event.key === 'End') next = 0.75
    if (next === null) return
    event.preventDefault()
    splitRatioRef.current = next
    setSplitRatio(next)
    writeSplitRatio(next)
  }, [])

  const handleSplitDividerDoubleClick = useCallback(() => {
    splitRatioRef.current = SPLIT_RATIO_DEFAULT
    setSplitRatio(SPLIT_RATIO_DEFAULT)
    writeSplitRatio(SPLIT_RATIO_DEFAULT)
  }, [])

  const toggleTheme = useCallback(() => {
    const isDark = resolveIsDark()
    setThemePreference(isDark ? 'light' : 'dark')
  }, [])

  const toggleLanguage = useCallback(() => {
    setPreference(locale === 'zh-CN' ? 'en' : 'zh-CN')
  }, [locale, setPreference])

  const commandItems = useMemo<CommandPaletteItem[]>(() => {
    const items: CommandPaletteItem[] = []

    if (selectedId) {
      items.push(
        {
          id: 'session:view-terminal',
          group: 'session',
          label: t('command.viewTerminal'),
          keywords: ['terminal', 'replay', 'view'],
          onSelect: () => primaryReplayActionsRef.current?.switchToTerminal(),
        },
        {
          id: 'session:view-analytics',
          group: 'session',
          label: t('command.viewAnalytics'),
          keywords: ['analytics', 'charts', 'tokens', 'stats'],
          onSelect: () => primaryReplayActionsRef.current?.switchToAnalytics(),
        },
        {
          id: 'session:find',
          group: 'session',
          label: t('command.findInSession'),
          keywords: ['find', 'search', 'terminal'],
          shortcut: findShortcut,
          onSelect: () => primaryReplayActionsRef.current?.findInSession(),
        },
        {
          id: 'session:toggle-messages',
          group: 'session',
          label: t('command.toggleMessages'),
          keywords: ['messages', 'user', 'panel', 'nav'],
          onSelect: () => primaryReplayActionsRef.current?.toggleMessagesPanel(),
        },
        {
          id: 'session:toggle-tools',
          group: 'session',
          label: t('command.toggleTools'),
          keywords: ['tools', 'calls', 'panel', 'nav'],
          onSelect: () => primaryReplayActionsRef.current?.toggleToolsPanel(),
        },
        {
          id: 'session:toggle-outline',
          group: 'session',
          label: t('command.toggleOutline'),
          keywords: ['outline', 'events', 'panel', 'nav'],
          onSelect: () => primaryReplayActionsRef.current?.toggleOutlinePanel(),
        },
        {
          id: 'session:toggle-pin-panel',
          group: 'session',
          label: t('command.togglePinPanel'),
          keywords: ['pin', 'dock', 'split', 'panel'],
          onSelect: () => primaryReplayActionsRef.current?.togglePinRightPanel(),
        },
        {
          id: 'session:toggle-ai',
          group: 'session',
          label: t('command.toggleAI'),
          keywords: ['ai', 'assistant', 'summary', 'handoff'],
          onSelect: () => primaryReplayActionsRef.current?.toggleAIPanel(),
        },
        {
          id: 'session:git-evidence',
          group: 'session',
          label: t('command.openGitEvidence'),
          keywords: ['git', 'commits', 'pr', 'evidence'],
          onSelect: () => primaryReplayActionsRef.current?.openGitEvidence(),
        },
        {
          id: 'session:record-status',
          group: 'session',
          label: t('command.openRecordStatus'),
          keywords: ['record', 'status', 'health', 'source'],
          onSelect: () => primaryReplayActionsRef.current?.openRecordStatus(),
        },
        {
          id: 'session:collapse-folds',
          group: 'session',
          label: t('command.collapseAllFolds'),
          keywords: ['collapse', 'fold', 'folds', 'hide'],
          onSelect: () => primaryReplayActionsRef.current?.collapseAllFolds(),
        },
        {
          id: 'session:expand-folds',
          group: 'session',
          label: t('command.expandAllFolds'),
          keywords: ['expand', 'unfold', 'folds', 'show'],
          onSelect: () => primaryReplayActionsRef.current?.expandAllFolds(),
        },
        {
          id: 'session:toggle-bookmark',
          group: 'session',
          label: t('command.toggleBookmark'),
          keywords: ['bookmark', 'star', 'favorite'],
          onSelect: () => primaryReplayActionsRef.current?.toggleBookmark(),
        },
        {
          id: 'session:jump-top',
          group: 'session',
          label: t('command.jumpToTop'),
          keywords: ['top', 'start', 'scroll'],
          onSelect: () => primaryReplayActionsRef.current?.jumpToTop(),
        },
        {
          id: 'session:jump-bottom',
          group: 'session',
          label: t('command.jumpToBottom'),
          keywords: ['bottom', 'end', 'scroll'],
          onSelect: () => primaryReplayActionsRef.current?.jumpToBottom(),
        },
        {
          id: 'session:next-turn',
          group: 'session',
          label: t('command.nextTurn'),
          keywords: ['next', 'turn', 'jump'],
          shortcut: 'j',
          onSelect: () => primaryReplayActionsRef.current?.nextTurn(),
        },
        {
          id: 'session:previous-turn',
          group: 'session',
          label: t('command.previousTurn'),
          keywords: ['previous', 'prev', 'turn', 'jump'],
          shortcut: 'k',
          onSelect: () => primaryReplayActionsRef.current?.previousTurn(),
        },
        {
          id: 'session:copy-id',
          group: 'session',
          label: t('command.copySessionId'),
          keywords: ['copy', 'session', 'id', 'resume'],
          onSelect: () => primaryReplayActionsRef.current?.copySessionId(),
        },
        {
          id: 'session:copy-link',
          group: 'session',
          label: t('command.copySessionLink'),
          keywords: ['copy', 'link', 'url', 'share'],
          onSelect: () => primaryReplayActionsRef.current?.copySessionLink(),
        },
        {
          id: 'session:export',
          group: 'session',
          label: t('command.exportSession'),
          keywords: ['export', 'download', 'session'],
          onSelect: () => primaryReplayActionsRef.current?.exportSession(),
        },
      )
    }

    if (isSplitActive) {
      items.push(
        {
          id: 'split:swap',
          group: 'split',
          label: t('command.swapSplit'),
          keywords: ['split', 'swap', 'left', 'right', 'compare'],
          onSelect: swapSplitSessions,
        },
        {
          id: 'split:promote',
          group: 'split',
          label: t('command.promoteSplit'),
          keywords: ['split', 'promote', 'main', 'primary'],
          onSelect: promoteSplitSession,
        },
        {
          id: 'split:close',
          group: 'split',
          label: t('command.closeSplit'),
          keywords: ['split', 'close', 'exit', 'single'],
          onSelect: closeSplitSession,
        },
      )
    }

    items.push(
      {
        id: 'workspace:toggle-sidebar',
        group: 'workspace',
        label: t('command.toggleSidebar'),
        keywords: ['sidebar', 'sessions', 'list', 'toggle'],
        shortcut: sessionListShortcut,
        onSelect: toggleSessionList,
      },
      {
        id: 'workspace:overview',
        group: 'workspace',
        label: t('command.overview'),
        keywords: ['overview', 'home', 'dashboard'],
        onSelect: showHome,
      },
      {
        id: 'workspace:snippets',
        group: 'workspace',
        label: t('command.snippets'),
        keywords: ['snippets', 'saved', 'library'],
        onSelect: () => { window.location.hash = '/snippets' },
      },
      {
        id: 'workspace:change-request-lookup',
        group: 'workspace',
        label: t('command.changeRequestLookup'),
        keywords: ['change', 'request', 'pr', 'mr', 'lookup', 'git'],
        onSelect: () => window.dispatchEvent(new Event('si-open-change-request-lookup')),
      },
      {
        id: 'workspace:export-import',
        group: 'workspace',
        label: t('command.exportImport'),
        keywords: ['export', 'import', 'backup', 'archive'],
        onSelect: () => window.dispatchEvent(new Event('si-open-export-import')),
      },
      {
        id: 'workspace:coding-quotas',
        group: 'workspace',
        label: t('command.codingQuotas'),
        keywords: ['quota', 'quotas', 'usage', 'limits'],
        onSelect: () => setShowCodingQuotas(true),
      },
      {
        id: 'workspace:settings',
        group: 'workspace',
        label: t('command.settings'),
        keywords: ['settings', 'preferences', 'config'],
        onSelect: () => window.dispatchEvent(new CustomEvent('si-open-settings')),
      },
      {
        id: 'workspace:toggle-theme',
        group: 'workspace',
        label: t('command.toggleTheme'),
        keywords: ['theme', 'dark', 'light', 'appearance'],
        onSelect: toggleTheme,
      },
      {
        id: 'workspace:toggle-language',
        group: 'workspace',
        label: t('command.toggleLanguage'),
        keywords: ['language', 'locale', 'english', 'chinese', 'i18n'],
        onSelect: toggleLanguage,
      },
    )

    return items
  }, [
    closeSplitSession,
    findShortcut,
    isSplitActive,
    promoteSplitSession,
    selectedId,
    sessionListShortcut,
    showHome,
    swapSplitSessions,
    t,
    toggleLanguage,
    toggleSessionList,
    toggleTheme,
  ])

  if (fileRoute) {
    return <FileViewer path={fileRoute.path} cwd={fileRoute.cwd} line={fileRoute.line} />
  }

  const secondaryLabel = splitSessionMeta && splitSession && splitSessionMeta.id === splitSession.id
    ? splitSessionMeta.title
    : (splitSession ? splitSession.id.slice(0, 8) : '')

  return (
    <div className="h-screen flex flex-row overflow-hidden bg-[var(--bg-primary)]">
      <div className={sidebarHidden ? 'hidden' : 'h-full'}>
        <Sidebar
          selectedId={selectedId}
          selectedAgentType={selectedAgentType}
          focusTarget={sidebarFocusTarget}
          onSelect={selectSession}
          onHome={showHome}
          onHide={() => persistSidebarHidden(true)}
          sessionListShortcut={sessionListShortcut}
          bookmarkChange={bookmarkChange}
          onBookmarkChange={setBookmarkChange}
          onSessionDeleted={(session) => {
            const prevSelected = routeStateRef.current.selectedId
            const transition = transitionSessionDeleted(routeStateRef.current, window.location.hash, {
              id: session.id,
              agentType: session.agent_type,
            })
            if (transition.state !== routeStateRef.current || transition.historyAction.kind !== 'none') {
              if (prevSelected !== transition.state.selectedId) {
                setSearchTarget(null)
                setSearchRootRef(null)
              }
              applyRouteTransition(transition)
            }
          }}
        />
      </div>
      <SidebarControlContext.Provider value={sidebarControlValue}>
        <div className="relative isolate flex min-h-0 min-w-0 flex-1 overflow-hidden">
          {selectedId ? (
            isSplitActive && splitSession ? (
              <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                <GlobalSearch
                  query={searchQuery}
                  onQueryChange={setSearchQuery}
                  onSelect={selectSession}
                  onOpenCodingQuotas={() => setShowCodingQuotas(true)}
                  onOpenCommandPalette={() => setCommandPaletteOpen(true)}
                  sidebarHidden={sidebarHidden}
                  onShowSidebar={showSidebar}
                  sessionListShortcut={sessionListShortcut}
                  onHome={showHome}
                />
                <div
                  ref={splitContainerRef}
                  className="flex min-h-0 min-w-0 flex-1 flex-row overflow-hidden"
                  data-testid="split-workspace"
                >
                  <div
                    className="flex min-h-0 min-w-0 flex-col overflow-hidden"
                    style={{ flex: `${splitRatio} 1 0%` }}
                    data-testid="split-primary-pane"
                  >
                    <ReplayView
                      sessionId={selectedId}
                      searchTarget={searchTarget}
                      searchRootRef={searchRootRef}
                      onSelect={selectSession}
                      onSessionAgentResolved={handleSessionAgentResolved}
                      searchQuery={searchQuery}
                      onSearchQueryChange={setSearchQuery}
                      onHome={showHome}
                      onOpenCodingQuotas={() => setShowCodingQuotas(true)}
                      bookmarkChange={bookmarkChange}
                      onBookmarkChange={setBookmarkChange}
                      sidebarHidden={sidebarHidden}
                      onShowSidebar={showSidebar}
                      sessionListShortcut={sessionListShortcut}
                      hideGlobalSearch={true}
                      commandActionsRef={primaryReplayActionsRef}
                    />
                  </div>
                  <div
                    role="separator"
                    aria-orientation="vertical"
                    aria-label={t('split.resizer')}
                    aria-valuenow={Math.round(splitRatio * 100)}
                    aria-valuemin={25}
                    aria-valuemax={75}
                    tabIndex={0}
                    data-testid="split-pane-resizer"
                    onPointerDown={handleSplitDividerPointerDown}
                    onKeyDown={handleSplitDividerKeyDown}
                    onDoubleClick={handleSplitDividerDoubleClick}
                    className={`group relative w-1.5 flex-shrink-0 cursor-col-resize bg-[var(--border-default)] transition-colors hover:bg-[var(--accent-blue)]/50 focus-visible:bg-[var(--accent-blue)] focus-visible:outline-hidden ${
                      isDraggingSplit ? 'bg-[var(--accent-blue)]' : ''
                    }`}
                  >
                    <span className="pointer-events-none absolute inset-y-0 -left-1 -right-1" aria-hidden="true" />
                  </div>
                  <div
                    className="flex min-h-0 min-w-0 flex-col overflow-hidden"
                    style={{ flex: `${1 - splitRatio} 1 0%` }}
                    data-testid="split-secondary-pane"
                  >
                    <div
                      className="flex h-8 flex-shrink-0 items-center justify-between gap-2 overflow-hidden border-b border-[var(--border-default)] bg-[var(--bg-inset)] px-2.5"
                      data-testid="split-pane-header"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
                        <span className="shrink-0 whitespace-nowrap rounded-sm border border-[var(--accent-blue)]/40 bg-[var(--accent-blue)]/10 px-1.5 py-0.5 text-meta font-medium text-[var(--accent-blue)]">
                          {t('split.secondaryBadge')}
                        </span>
                        <AgentIcon agentType={splitSession.agentType} size={14} />
                        <span
                          className="min-w-0 flex-1 truncate text-helper font-medium text-[var(--text-primary)]"
                          title={secondaryLabel}
                          data-testid="split-pane-title"
                        >
                          {secondaryLabel}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={swapSplitSessions}
                          className="inline-flex h-6 shrink-0 whitespace-nowrap items-center gap-1 rounded-sm border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 text-meta text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
                          title={t('split.swap')}
                          aria-label={t('split.swap')}
                          data-testid="split-pane-swap"
                        >
                          <span aria-hidden="true">⇄</span>
                          {splitRatio <= 0.65 && <span>{t('split.swap')}</span>}
                        </button>
                        <button
                          type="button"
                          onClick={promoteSplitSession}
                          className="inline-flex h-6 shrink-0 whitespace-nowrap items-center rounded-sm border border-[var(--border-default)] bg-[var(--bg-surface)] px-1.5 text-meta text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
                          title={t('split.promote')}
                          aria-label={t('split.promote')}
                          data-testid="split-pane-promote"
                        >
                          {t('split.promote')}
                        </button>
                        <button
                          type="button"
                          onClick={closeSplitSession}
                          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
                          title={t('split.close')}
                          aria-label={t('split.close')}
                          data-testid="split-pane-close"
                        >
                          <CloseIcon className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                    <ReplayView
                      sessionId={splitSession.id}
                      onSelect={(nextId, nextAgent) => {
                        if (!nextId) closeSplitSession()
                        else openSplitSession(nextId, nextAgent || splitSession.agentType)
                      }}
                      onSessionMetaChange={setSplitSessionMeta}
                      searchQuery={searchQuery}
                      onSearchQueryChange={setSearchQuery}
                      onHome={showHome}
                      onOpenCodingQuotas={() => setShowCodingQuotas(true)}
                      bookmarkChange={bookmarkChange}
                      onBookmarkChange={setBookmarkChange}
                      sidebarHidden={sidebarHidden}
                      onShowSidebar={showSidebar}
                      sessionListShortcut={sessionListShortcut}
                      hideGlobalSearch={true}
                      isSecondaryPane={true}
                    />
                  </div>
                </div>
              </div>
            ) : (
              <ReplayView
                sessionId={selectedId}
                searchTarget={searchTarget}
                searchRootRef={searchRootRef}
                onSelect={selectSession}
                onSessionAgentResolved={handleSessionAgentResolved}
                searchQuery={searchQuery}
                onSearchQueryChange={setSearchQuery}
                onHome={showHome}
                onOpenCodingQuotas={() => setShowCodingQuotas(true)}
                bookmarkChange={bookmarkChange}
                onBookmarkChange={setBookmarkChange}
                sidebarHidden={sidebarHidden}
                onShowSidebar={showSidebar}
                sessionListShortcut={sessionListShortcut}
                commandActionsRef={primaryReplayActionsRef}
              />
            )
          ) : (
            <HomeDashboard
              query={homeQuery}
              onQueryChange={setHomeQuery}
              searchQuery={searchQuery}
              onSearchQueryChange={setSearchQuery}
              onSelect={selectSession}
              onOpenCodingQuotas={() => setShowCodingQuotas(true)}
            />
          )}
          {snippetsRoute && (
            <div className="absolute inset-0 z-[220] overflow-hidden bg-[var(--bg-primary)]" data-testid="snippets-overlay">
              <SnippetPage
                onBack={() => {
                  applyRouteTransition(transitionCloseSnippetsBack(routeStateRef.current, window.location.hash))
                }}
                onOpenSource={(snippet) => {
                  selectSession(snippet.session_id, snippet.agent_type)
                }}
              />
            </div>
          )}
        </div>
      </SidebarControlContext.Provider>
      <CommandPalette
        open={commandPaletteOpen}
        items={commandItems}
        onClose={() => setCommandPaletteOpen(false)}
      />
      {showCodingQuotas && <CodingQuotaDialog onClose={() => setShowCodingQuotas(false)} />}
    </div>
  )
}
