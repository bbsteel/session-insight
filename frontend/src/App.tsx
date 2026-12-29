import { useCallback, useEffect, useRef, useState } from 'react'
import Sidebar from './components/Sidebar'
import HomeDashboard from './components/HomeDashboard'
import ReplayView from './components/ReplayView'
import FileViewer from './components/FileViewer'
import CodingQuotaDialog from './components/CodingQuotaDialog'
import SnippetPage from './components/SnippetPage'
import { PanelLeftOpenIcon } from './components/icons'
import type { BookmarkChange } from './bookmarkState'
import { useI18n } from './i18n'
import { emptyHomeQuery, type HomeQuery, type SessionSearchMatch } from './api'
import {
  buildUrlForHash,
  createInitialRouteState,
  isSnippetsHash,
  parseFileRoute,
  transitionBackfillSessionAgent,
  transitionCloseSnippetsBack,
  transitionLocationHashChange,
  transitionSelectSession,
  transitionSessionDeleted,
  transitionShowHome,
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

function modifierShortcut(key: string): string {
  const platform =
    typeof navigator !== 'undefined'
      ? ((navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform
        || navigator.userAgent
        || navigator.platform
        || '')
      : ''
  return /Mac|iPhone|iPad|iPod/i.test(platform) ? `⌘${key}` : `Ctrl+${key}`
}

export default function App() {
  const { t } = useI18n()
  const [routeState, setRouteState] = useState<AppRouteState>(() => createInitialRouteState(window.location.hash))
  const routeStateRef = useRef<AppRouteState>(routeState)
  const [sidebarHidden, setSidebarHidden] = useState(readSidebarHidden)
  const [showCodingQuotas, setShowCodingQuotas] = useState(false)
  const [homeQuery, setHomeQuery] = useState<HomeQuery>(emptyHomeQuery)
  const [bookmarkChange, setBookmarkChange] = useState<BookmarkChange | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchTarget, setSearchTarget] = useState<{ sessionId: string; agentType: string; query: string; match?: SessionSearchMatch } | null>(null)
  // Root ancestor of a subagent session opened from global search: ReplayView
  // shows the child transcript but offers a back-to-parent breadcrumb.
  const [searchRootRef, setSearchRootRef] = useState<{ sessionId: string; childAgentType: string; root: { id: string; agentType: string; name: string } } | null>(null)
  const sessionListShortcut = modifierShortcut('B')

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
  const { selectedId, selectedAgentType, sidebarFocusTarget } = routeState

  const persistSidebarHidden = useCallback((hidden: boolean) => {
    writeSidebarHidden(hidden)
    setSidebarHidden(hidden)
  }, [])

  const toggleSessionList = useCallback(() => {
    setSidebarHidden(hidden => {
      const nextHidden = !hidden
      writeSidebarHidden(nextHidden)
      return nextHidden
    })
  }, [])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.repeat || event.altKey || event.shiftKey) return
      if (!(event.ctrlKey || event.metaKey)) return
      if (event.key !== 'b' && event.key !== 'B') return
      event.preventDefault()
      toggleSessionList()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [toggleSessionList])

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
    setSearchTarget(focusSidebar && resolvedAgent && nextSearchQuery
      ? { sessionId: resolvedId, agentType: resolvedAgent, query: nextSearchQuery, match }
      : null)
    setSearchRootRef(focusSidebar && rootRef && resolvedAgent
      ? { sessionId: resolvedId, childAgentType: resolvedAgent, root: rootRef }
      : null)
    applyRouteTransition(transition)
    if (focusSidebar) persistSidebarHidden(false)
  }, [applyRouteTransition, persistSidebarHidden])

  const handleSessionAgentResolved = useCallback((id: string, agentType: string) => {
    const transition = transitionBackfillSessionAgent(routeStateRef.current, window.location.hash, id, agentType)
    if (transition.state !== routeStateRef.current || transition.historyAction.kind !== 'none') {
      applyRouteTransition(transition)
    }
  }, [applyRouteTransition])

  if (fileRoute) {
    return <FileViewer path={fileRoute.path} cwd={fileRoute.cwd} line={fileRoute.line} />
  }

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
            if (prevSelected !== null && transition.state.selectedId === null) {
              setSearchTarget(null)
              setSearchRootRef(null)
              applyRouteTransition(transition)
            }
          }}
        />
      </div>
      {sidebarHidden && (
        <div
          className="flex h-full w-8 flex-shrink-0 flex-col items-center border-r border-[var(--border-default)] bg-[var(--bg-surface)] pt-2"
          data-testid="sidebar-show-rail"
        >
          <button
            type="button"
            onClick={() => persistSidebarHidden(false)}
            className="h-7 w-7 flex items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
            aria-label={t('app.openSessions')}
            title={t('app.openSessionsTitle', { shortcut: sessionListShortcut })}
            aria-controls="session-sidebar"
            aria-expanded={false}
            data-testid="sidebar-show"
          >
            <PanelLeftOpenIcon />
          </button>
        </div>
      )}
      <div className="relative isolate flex min-h-0 min-w-0 flex-1 overflow-hidden">
        {selectedId ? (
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
          />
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
      {showCodingQuotas && <CodingQuotaDialog onClose={() => setShowCodingQuotas(false)} />}
    </div>
  )
}
