// Session deep-link and stateful hash-routing helpers. The Go embed file server
// only knows "/", so sessions are addressed with a client-side hash route (same
// pattern as the #/file viewer route in App.tsx): #/session/<agentType>/<id>.
// Composite identity — session IDs are only unique within an agent.

export interface SessionRoute {
  agentType: string
  id: string
}

export interface FileRoute {
  path: string
  cwd: string
  line?: number
}

export interface SidebarFocusTarget {
  id: string
  agentType: string
}

export interface AppRouteState {
  hash: string
  selectedId: string | null
  selectedAgentType: string | null
  sidebarFocusTarget: SidebarFocusTarget | null
  snippetReturnHash: string | null
}

export type RouteHistoryAction =
  | { kind: 'none' }
  | { kind: 'push'; hash: string }
  | { kind: 'replace'; hash: string }

export interface RouteTransition {
  state: AppRouteState
  historyAction: RouteHistoryAction
}

export const SNIPPETS_HASH = '#/snippets'

function normalizeHash(hash: string): string {
  return hash === '#' ? '' : hash
}

export function sessionHash(agentType: string, id: string): string {
  return `#/session/${encodeURIComponent(agentType)}/${encodeURIComponent(id)}`
}

export function sessionHref(agentType: string, id: string): string {
  return `${window.location.origin}${window.location.pathname}${sessionHash(agentType, id)}`
}

export function openSessionInNewTab(agentType: string, id: string): void {
  window.open(sessionHref(agentType, id), '_blank', 'noopener')
}

// parseSessionRoute reads a #/session/<agentType>/<id> hash. Returns null for
// any other hash or malformed route.
export function parseSessionRoute(hash: string): SessionRoute | null {
  if (!hash.startsWith('#/session/')) return null
  const rest = hash.slice('#/session/'.length)
  const slash = rest.indexOf('/')
  if (slash <= 0) return null
  const rawAgent = rest.slice(0, slash)
  const rawId = rest.slice(slash + 1)
  // Exactly two segments: a second slash means a malformed route.
  if (!rawAgent || !rawId || rawId.includes('/')) return null
  let agentType: string
  let id: string
  try {
    agentType = decodeURIComponent(rawAgent)
    id = decodeURIComponent(rawId)
  } catch {
    // Malformed percent-encoding must degrade to "no route", not crash the
    // app (App.tsx calls this in a useState initializer on load).
    return null
  }
  if (!agentType || !id) return null
  return { agentType, id }
}

// parseFileRoute reads a #/file?path=...&cwd=...&line=... hash for the
// standalone file viewer.
export function parseFileRoute(hash: string): FileRoute | null {
  if (!hash.startsWith('#/file?')) return null
  const params = new URLSearchParams(hash.slice('#/file?'.length))
  const path = params.get('path')
  if (!path) return null
  const rawLine = Number(params.get('line'))
  return {
    path,
    cwd: params.get('cwd') ?? '',
    line: Number.isInteger(rawLine) && rawLine > 0 ? rawLine : undefined,
  }
}

export function isSnippetsHash(hash: string): boolean {
  return normalizeHash(hash) === SNIPPETS_HASH
}

export function buildUrlForHash(pathname: string, search: string, hash: string): string {
  const normalized = normalizeHash(hash)
  if (!normalized) return `${pathname}${search}`
  const withPrefix = normalized.startsWith('#') ? normalized : `#${normalized}`
  return `${pathname}${search}${withPrefix}`
}

export function createInitialRouteState(initialHash: string): AppRouteState {
  const normalized = normalizeHash(initialHash)
  const fileRoute = parseFileRoute(normalized)
  const snippetsRoute = isSnippetsHash(normalized)
  const sessionRoute = fileRoute || snippetsRoute ? null : parseSessionRoute(normalized)
  return {
    hash: normalized,
    selectedId: sessionRoute?.id ?? null,
    selectedAgentType: sessionRoute?.agentType ?? null,
    sidebarFocusTarget: sessionRoute ? { id: sessionRoute.id, agentType: sessionRoute.agentType } : null,
    snippetReturnHash: null,
  }
}

export function transitionReplaceHome(_prev: AppRouteState, currentLocationHash: string): RouteTransition {
  const normalizedCurrent = normalizeHash(currentLocationHash)
  return {
    state: {
      hash: '',
      selectedId: null,
      selectedAgentType: null,
      sidebarFocusTarget: null,
      snippetReturnHash: null,
    },
    historyAction: normalizedCurrent !== '' ? { kind: 'replace', hash: '' } : { kind: 'none' },
  }
}

export function transitionShowHome(_prev: AppRouteState, currentLocationHash: string): RouteTransition {
  const normalizedCurrent = normalizeHash(currentLocationHash)
  return {
    state: {
      hash: '',
      selectedId: null,
      selectedAgentType: null,
      sidebarFocusTarget: null,
      snippetReturnHash: null,
    },
    historyAction: normalizedCurrent !== '' ? { kind: 'push', hash: '' } : { kind: 'none' },
  }
}

export function transitionSelectSession(
  prev: AppRouteState,
  currentLocationHash: string,
  params: {
    id: string
    agentType?: string
    focusSidebar?: boolean
    rootRef?: { id: string; agentType: string }
  },
): RouteTransition {
  const trimmedId = params.id.trim()
  if (!trimmedId) {
    return transitionReplaceHome(prev, currentLocationHash)
  }
  const normalizedCurrent = normalizeHash(currentLocationHash)
  const explicitAgent = params.agentType?.trim() ?? ''
  const resolvedAgentType = explicitAgent || prev.selectedAgentType || null
  // The sidebar lists root sessions only: a subagent hit lands on its root
  // ancestor (rootRef), everything else lands on itself.
  const landing: SidebarFocusTarget | null = params.rootRef && resolvedAgentType
    ? { id: params.rootRef.id, agentType: params.rootRef.agentType }
    : resolvedAgentType
      ? { id: trimmedId, agentType: resolvedAgentType }
      : null
  const sidebarFocusTarget = params.focusSidebar ? landing : null

  if (resolvedAgentType) {
    const nextHash = sessionHash(resolvedAgentType, trimmedId)
    return {
      state: {
        hash: nextHash,
        selectedId: trimmedId,
        selectedAgentType: resolvedAgentType,
        sidebarFocusTarget,
        snippetReturnHash: null,
      },
      historyAction: normalizedCurrent !== nextHash ? { kind: 'push', hash: nextHash } : { kind: 'none' },
    }
  }

  const shouldExitSnippets = isSnippetsHash(normalizedCurrent)
  const nextHash = shouldExitSnippets ? '' : normalizedCurrent
  return {
    state: {
      hash: nextHash,
      selectedId: trimmedId,
      selectedAgentType: null,
      sidebarFocusTarget: null,
      snippetReturnHash: null,
    },
    historyAction: shouldExitSnippets ? { kind: 'push', hash: '' } : { kind: 'none' },
  }
}

export function transitionBackfillSessionAgent(
  prev: AppRouteState,
  currentLocationHash: string,
  id: string,
  agentType: string,
): RouteTransition {
  const trimmedAgent = agentType.trim()
  if (!trimmedAgent || prev.selectedId !== id || prev.selectedAgentType) {
    return { state: prev, historyAction: { kind: 'none' } }
  }
  const nextSessionHash = sessionHash(trimmedAgent, id)
  const normalizedCurrent = normalizeHash(currentLocationHash)
  if (isSnippetsHash(prev.hash) || isSnippetsHash(normalizedCurrent)) {
    return {
      state: {
        ...prev,
        selectedAgentType: trimmedAgent,
        snippetReturnHash: nextSessionHash,
      },
      historyAction: { kind: 'none' },
    }
  }
  if (parseFileRoute(prev.hash) || parseFileRoute(normalizedCurrent)) {
    return {
      state: {
        ...prev,
        selectedAgentType: trimmedAgent,
      },
      historyAction: { kind: 'none' },
    }
  }
  return {
    state: {
      ...prev,
      hash: nextSessionHash,
      selectedAgentType: trimmedAgent,
    },
    historyAction: normalizedCurrent !== nextSessionHash
      ? { kind: 'replace', hash: nextSessionHash }
      : { kind: 'none' },
  }
}

export function transitionSessionDeleted(
  prev: AppRouteState,
  currentLocationHash: string,
  deleted: { id: string; agentType?: string },
): RouteTransition {
  const deletedAgent = deleted.agentType?.trim() ?? ''
  const matchesSelected = prev.selectedId !== null
    && deleted.id === prev.selectedId
    && (!prev.selectedAgentType || !deletedAgent || deletedAgent === prev.selectedAgentType)
  if (!matchesSelected) {
    return { state: prev, historyAction: { kind: 'none' } }
  }
  return transitionReplaceHome(prev, currentLocationHash)
}

// Handles browser Back/Forward (popstate / hashchange) and direct location.hash
// assignments. Never sets sidebarFocusTarget so active sidebar filters are
// preserved across history traversal.
export function transitionLocationHashChange(prev: AppRouteState, rawNextHash: string): AppRouteState {
  const nextHash = normalizeHash(rawNextHash)
  if (nextHash === prev.hash) return prev

  if (isSnippetsHash(nextHash)) {
    return {
      ...prev,
      hash: nextHash,
      snippetReturnHash: !isSnippetsHash(prev.hash) ? prev.hash : prev.snippetReturnHash,
    }
  }

  if (parseFileRoute(nextHash)) {
    return {
      ...prev,
      hash: nextHash,
      sidebarFocusTarget: null,
      snippetReturnHash: null,
    }
  }

  const sessionRoute = parseSessionRoute(nextHash)
  if (sessionRoute) {
    return {
      hash: nextHash,
      selectedId: sessionRoute.id,
      selectedAgentType: sessionRoute.agentType,
      sidebarFocusTarget: null,
      snippetReturnHash: null,
    }
  }

  return {
    hash: nextHash,
    selectedId: null,
    selectedAgentType: null,
    sidebarFocusTarget: null,
    snippetReturnHash: null,
  }
}

export function transitionCloseSnippetsBack(prev: AppRouteState, currentLocationHash: string): RouteTransition {
  const normalizedCurrent = normalizeHash(currentLocationHash)
  const rawReturn = normalizeHash(prev.snippetReturnHash ?? '')
  const targetHash = isSnippetsHash(rawReturn) ? '' : rawReturn
  const sessionRoute = parseSessionRoute(targetHash)
  const fileRoute = sessionRoute ? null : parseFileRoute(targetHash)

  return {
    state: {
      hash: targetHash,
      selectedId: sessionRoute?.id ?? null,
      selectedAgentType: sessionRoute?.agentType ?? null,
      sidebarFocusTarget: null,
      snippetReturnHash: null,
    },
    historyAction: normalizedCurrent !== targetHash
      ? { kind: 'push', hash: targetHash }
      : (fileRoute || sessionRoute || targetHash === '' ? { kind: 'none' } : { kind: 'none' }),
  }
}

// Right-panel horizontal inset for floating controls (TerminalSearchBar and
// follow-fab) whenever any of the 3 right navigation panels is open.
export function rightNavPanelInset(params: {
  showUserPanel: boolean
  showToolPanel: boolean
  showOutlinePanel: boolean
  navPanelWidth: number
}): number {
  const anyPanelOpen = params.showUserPanel || params.showToolPanel || params.showOutlinePanel
  return anyPanelOpen && params.navPanelWidth > 0 ? params.navPanelWidth : 0
}

// shouldOpenInNewTab reports whether a click event requests a new tab:
// Ctrl/Cmd+click (either platform convention) or a middle-click delivered via
// auxclick (button 1).
export function shouldOpenInNewTab(e: { metaKey: boolean; ctrlKey: boolean; button?: number }): boolean {
  return e.metaKey || e.ctrlKey || e.button === 1
}

// openOnModifiedClick opens the session in a new tab when the click carries a
// new-tab modifier, returning true when the event was handled (caller must
// skip its in-place navigation). Plain clicks return false.
export function openOnModifiedClick(
  e: { metaKey: boolean; ctrlKey: boolean; button?: number; preventDefault: () => void },
  agentType: string,
  id: string,
): boolean {
  if (!shouldOpenInNewTab(e)) return false
  e.preventDefault()
  openSessionInNewTab(agentType, id)
  return true
}
