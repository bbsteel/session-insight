// Session deep-link and stateful hash-routing helpers. The Go embed file server
// only knows "/", so sessions are addressed with a client-side hash route (same
// pattern as the #/file viewer route in App.tsx): #/session/<agentType>/<id>.
// Composite identity — session IDs are only unique within an agent.

export interface SessionRoute {
  agentType: string
  id: string
  split?: { agentType: string; id: string }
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

export interface SplitSessionTarget {
  id: string
  agentType: string
}

export interface AppRouteState {
  hash: string
  selectedId: string | null
  selectedAgentType: string | null
  splitSession: SplitSessionTarget | null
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

function parseRawSplitParam(queryString: string): SplitSessionTarget | null {
  if (!queryString) return null
  for (const part of queryString.split('&')) {
    if (!part.startsWith('split=')) continue
    const rawValue = part.slice('split='.length)
    const colon = rawValue.indexOf(':')
    if (colon <= 0 || rawValue.indexOf(':', colon + 1) !== -1) return null
    const rawAgent = rawValue.slice(0, colon)
    const rawId = rawValue.slice(colon + 1)
    if (!rawAgent || !rawId) return null
    try {
      const agentType = decodeURIComponent(rawAgent).trim()
      const id = decodeURIComponent(rawId).trim()
      if (!agentType || !id) return null
      return { agentType, id }
    } catch {
      return null
    }
  }
  return null
}

function sameSessionTarget(
  a: { id: string; agentType: string } | null | undefined,
  b: { id: string; agentType: string } | null | undefined,
): boolean {
  return Boolean(a && b && a.id === b.id && a.agentType === b.agentType)
}

export function sessionHash(
  agentType: string,
  id: string,
  split?: SplitSessionTarget | null,
): string {
  const base = `#/session/${encodeURIComponent(agentType)}/${encodeURIComponent(id)}`
  if (!split || !split.agentType || !split.id || sameSessionTarget({ agentType, id }, split)) {
    return base
  }
  return `${base}?split=${encodeURIComponent(split.agentType)}:${encodeURIComponent(split.id)}`
}

export function sessionHref(agentType: string, id: string, split?: SplitSessionTarget | null): string {
  return `${window.location.origin}${window.location.pathname}${sessionHash(agentType, id, split)}`
}

export function openSessionInNewTab(agentType: string, id: string): void {
  window.open(sessionHref(agentType, id), '_blank', 'noopener')
}

// parseSessionRoute reads a #/session/<agentType>/<id>[?split=<agent2>:<id2>]
// hash. Returns null for any other hash or malformed route.
export function parseSessionRoute(hash: string): SessionRoute | null {
  if (!hash.startsWith('#/session/')) return null
  const rest = hash.slice('#/session/'.length)
  const queryIdx = rest.indexOf('?')
  const pathPart = queryIdx >= 0 ? rest.slice(0, queryIdx) : rest
  const queryPart = queryIdx >= 0 ? rest.slice(queryIdx + 1) : ''
  const slash = pathPart.indexOf('/')
  if (slash <= 0) return null
  const rawAgent = pathPart.slice(0, slash)
  const rawId = pathPart.slice(slash + 1)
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
  const parsedSplit = queryPart ? parseRawSplitParam(queryPart) : null
  if (parsedSplit && !sameSessionTarget({ agentType, id }, parsedSplit)) {
    return { agentType, id, split: parsedSplit }
  }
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
    splitSession: sessionRoute?.split ?? null,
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
      splitSession: null,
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
      splitSession: null,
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
    const nextSplit = prev.splitSession
      && !sameSessionTarget({ id: trimmedId, agentType: resolvedAgentType }, prev.splitSession)
      ? prev.splitSession
      : null
    const nextHash = sessionHash(resolvedAgentType, trimmedId, nextSplit)
    return {
      state: {
        hash: nextHash,
        selectedId: trimmedId,
        selectedAgentType: resolvedAgentType,
        splitSession: nextSplit,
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
      splitSession: prev.splitSession,
      sidebarFocusTarget: null,
      snippetReturnHash: null,
    },
    historyAction: shouldExitSnippets ? { kind: 'push', hash: '' } : { kind: 'none' },
  }
}

export function transitionOpenSplitSession(
  prev: AppRouteState,
  currentLocationHash: string,
  target: SplitSessionTarget,
): RouteTransition {
  const trimmedId = target.id.trim()
  const trimmedAgent = target.agentType.trim()
  if (!trimmedId || !trimmedAgent) {
    return { state: prev, historyAction: { kind: 'none' } }
  }
  // No primary session yet -> open directly as primary.
  if (!prev.selectedId) {
    return transitionSelectSession(prev, currentLocationHash, {
      id: trimmedId,
      agentType: trimmedAgent,
    })
  }
  // Target is identical to primary -> keep primary cleanly without duplicating.
  if (prev.selectedId === trimmedId && (!prev.selectedAgentType || prev.selectedAgentType === trimmedAgent)) {
    if (!prev.splitSession) {
      return { state: prev, historyAction: { kind: 'none' } }
    }
    const normalizedCurrent = normalizeHash(currentLocationHash)
    const nextHash = prev.selectedAgentType ? sessionHash(prev.selectedAgentType, prev.selectedId) : prev.hash
    return {
      state: {
        ...prev,
        hash: nextHash,
        splitSession: null,
      },
      historyAction: prev.selectedAgentType && normalizedCurrent !== nextHash
        ? { kind: 'push', hash: nextHash }
        : { kind: 'none' },
    }
  }

  const nextSplit: SplitSessionTarget = { id: trimmedId, agentType: trimmedAgent }
  const normalizedCurrent = normalizeHash(currentLocationHash)
  if (!prev.selectedAgentType) {
    return {
      state: {
        ...prev,
        splitSession: nextSplit,
        snippetReturnHash: null,
      },
      historyAction: { kind: 'none' },
    }
  }
  const nextHash = sessionHash(prev.selectedAgentType, prev.selectedId, nextSplit)
  return {
    state: {
      ...prev,
      hash: nextHash,
      splitSession: nextSplit,
      snippetReturnHash: null,
    },
    historyAction: normalizedCurrent !== nextHash ? { kind: 'push', hash: nextHash } : { kind: 'none' },
  }
}

export function transitionCloseSplitSession(
  prev: AppRouteState,
  currentLocationHash: string,
): RouteTransition {
  if (!prev.splitSession) {
    return { state: prev, historyAction: { kind: 'none' } }
  }
  const normalizedCurrent = normalizeHash(currentLocationHash)
  const nextHash = prev.selectedId && prev.selectedAgentType
    ? sessionHash(prev.selectedAgentType, prev.selectedId)
    : prev.hash
  return {
    state: {
      ...prev,
      hash: nextHash,
      splitSession: null,
    },
    historyAction: prev.selectedId && prev.selectedAgentType && normalizedCurrent !== nextHash
      ? { kind: 'push', hash: nextHash }
      : { kind: 'none' },
  }
}

export function transitionSwapSplitSessions(
  prev: AppRouteState,
  currentLocationHash: string,
): RouteTransition {
  if (!prev.selectedId || !prev.selectedAgentType || !prev.splitSession) {
    return { state: prev, historyAction: { kind: 'none' } }
  }
  const nextPrimary = prev.splitSession
  const nextSplit: SplitSessionTarget = { id: prev.selectedId, agentType: prev.selectedAgentType }
  const nextHash = sessionHash(nextPrimary.agentType, nextPrimary.id, nextSplit)
  const normalizedCurrent = normalizeHash(currentLocationHash)
  return {
    state: {
      ...prev,
      hash: nextHash,
      selectedId: nextPrimary.id,
      selectedAgentType: nextPrimary.agentType,
      splitSession: nextSplit,
      sidebarFocusTarget: null,
    },
    historyAction: normalizedCurrent !== nextHash ? { kind: 'push', hash: nextHash } : { kind: 'none' },
  }
}

export function transitionPromoteSplitSession(
  prev: AppRouteState,
  currentLocationHash: string,
): RouteTransition {
  if (!prev.splitSession) {
    return { state: prev, historyAction: { kind: 'none' } }
  }
  const promoted = prev.splitSession
  const nextHash = sessionHash(promoted.agentType, promoted.id)
  const normalizedCurrent = normalizeHash(currentLocationHash)
  return {
    state: {
      hash: nextHash,
      selectedId: promoted.id,
      selectedAgentType: promoted.agentType,
      splitSession: null,
      sidebarFocusTarget: null,
      snippetReturnHash: null,
    },
    historyAction: normalizedCurrent !== nextHash ? { kind: 'push', hash: nextHash } : { kind: 'none' },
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
  const nextSplit = prev.splitSession
    && !sameSessionTarget({ id, agentType: trimmedAgent }, prev.splitSession)
    ? prev.splitSession
    : null
  const nextSessionHash = sessionHash(trimmedAgent, id, nextSplit)
  const normalizedCurrent = normalizeHash(currentLocationHash)
  if (isSnippetsHash(prev.hash) || isSnippetsHash(normalizedCurrent)) {
    return {
      state: {
        ...prev,
        selectedAgentType: trimmedAgent,
        splitSession: nextSplit,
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
        splitSession: nextSplit,
      },
      historyAction: { kind: 'none' },
    }
  }
  return {
    state: {
      ...prev,
      hash: nextSessionHash,
      selectedAgentType: trimmedAgent,
      splitSession: nextSplit,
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
  const matchesSplit = prev.splitSession !== null
    && deleted.id === prev.splitSession.id
    && (!deletedAgent || deletedAgent === prev.splitSession.agentType)

  if (matchesSelected) {
    if (prev.splitSession && !matchesSplit) {
      const promoted = prev.splitSession
      const nextHash = sessionHash(promoted.agentType, promoted.id)
      const normalizedCurrent = normalizeHash(currentLocationHash)
      return {
        state: {
          hash: nextHash,
          selectedId: promoted.id,
          selectedAgentType: promoted.agentType,
          splitSession: null,
          sidebarFocusTarget: null,
          snippetReturnHash: null,
        },
        historyAction: normalizedCurrent !== nextHash ? { kind: 'replace', hash: nextHash } : { kind: 'none' },
      }
    }
    return transitionReplaceHome(prev, currentLocationHash)
  }

  if (matchesSplit) {
    const normalizedCurrent = normalizeHash(currentLocationHash)
    const nextHash = prev.selectedId && prev.selectedAgentType
      ? sessionHash(prev.selectedAgentType, prev.selectedId)
      : prev.hash
    return {
      state: {
        ...prev,
        hash: nextHash,
        splitSession: null,
      },
      historyAction: prev.selectedId && prev.selectedAgentType && normalizedCurrent !== nextHash
        ? { kind: 'replace', hash: nextHash }
        : { kind: 'none' },
    }
  }

  return { state: prev, historyAction: { kind: 'none' } }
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
      splitSession: sessionRoute.split ?? null,
      sidebarFocusTarget: null,
      snippetReturnHash: null,
    }
  }

  return {
    hash: nextHash,
    selectedId: null,
    selectedAgentType: null,
    splitSession: null,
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
      splitSession: sessionRoute?.split ?? null,
      sidebarFocusTarget: null,
      snippetReturnHash: null,
    },
    historyAction: normalizedCurrent !== targetHash
      ? { kind: 'push', hash: targetHash }
      : (fileRoute || sessionRoute || targetHash === '' ? { kind: 'none' } : { kind: 'none' }),
  }
}

// Right-panel horizontal inset for floating controls (TerminalSearchBar and
// follow-fab) whenever any of the 3 right navigation panels is open in
// floating overlay mode. When docked (`navPinned === true`), the panel is a
// flex sibling outside the terminal wrapper so the inset is 0.
export function rightNavPanelInset(params: {
  showUserPanel: boolean
  showToolPanel: boolean
  showOutlinePanel: boolean
  navPanelWidth: number
  navPinned?: boolean
}): number {
  if (params.navPinned) return 0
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
