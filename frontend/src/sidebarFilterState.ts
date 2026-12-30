import { modelMeta } from './modelMeta.js'
import type { SessionSummary } from './types'

export const SIDEBAR_MIN_WIDTH = 160
export const SIDEBAR_MAX_WIDTH = 560
export const SIDEBAR_DEFAULT_WIDTH = 260

export function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return SIDEBAR_DEFAULT_WIDTH
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, width))
}

export function parseStoredSidebarWidth(raw: string | null): number {
  if (raw === null || raw.trim() === '') return SIDEBAR_DEFAULT_WIDTH
  const stored = Number(raw)
  return Number.isFinite(stored) && stored >= SIDEBAR_MIN_WIDTH && stored <= SIDEBAR_MAX_WIDTH
    ? stored
    : SIDEBAR_DEFAULT_WIDTH
}

export interface SidebarFilterState {
  agentFilter: string
  projectFilter: string
  modelFilter: string
  bookmarksOnly: boolean
  query: string
}

export type SidebarFilterField = keyof SidebarFilterState

export interface SidebarFocusTarget {
  id: string
  agentType: string
}

export interface RestorableSidebarFilters {
  snapshot: SidebarFilterState
  relaxedFields: SidebarFilterField[]
}

export type FilterableSession = Pick<
  SessionSummary,
  'id' | 'agent_type' | 'name' | 'repository' | 'branch' | 'project' | 'model_name' | 'model_provider' | 'bookmarked'
>

export function getSessionDisplayName(s: Pick<SessionSummary, 'id' | 'name' | 'repository'>): string {
  if (s.name) return s.name
  if (s.repository) return s.repository
  return s.id.slice(0, 8)
}

export function sessionModelKey(s: Pick<SessionSummary, 'model_name' | 'model_provider'>): string {
  const meta = modelMeta(s.model_name, s.model_provider)
  return `model\x00${meta.label}`
}

export function sessionModelProviderKey(s: Pick<SessionSummary, 'model_name' | 'model_provider'>): string {
  const meta = modelMeta(s.model_name, s.model_provider)
  return `provider\x00${meta.label}\x00${meta.providerKey}`
}

export function sessionMatchesModelFilter(
  s: Pick<SessionSummary, 'model_name' | 'model_provider'>,
  filter: string,
): boolean {
  if (!filter) return true
  if (filter.startsWith('provider\x00')) return sessionModelProviderKey(s) === filter
  if (filter.startsWith('model\x00')) return sessionModelKey(s) === filter
  return sessionModelProviderKey(s) === filter || sessionModelKey(s) === filter
}

export function sessionMatchesQuery(
  s: Pick<SessionSummary, 'id' | 'name' | 'repository' | 'branch' | 'agent_type'>,
  query: string,
  contentHits: ReadonlySet<string> | null = null,
): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  const name = getSessionDisplayName(s).toLowerCase()
  const repo = (s.repository || '').toLowerCase()
  const branch = (s.branch || '').toLowerCase()
  const agent = (s.agent_type || '').toLowerCase()
  const sid = (s.id || '').toLowerCase()
  const contentHit = contentHits?.has(`${s.agent_type}\x00${s.id}`) ?? false
  return name.includes(q) || repo.includes(q) || branch.includes(q) || agent.includes(q) || sid.includes(q) || contentHit
}

export function sessionMatchesSidebarFilters(
  s: FilterableSession,
  filters: SidebarFilterState,
  contentHits: ReadonlySet<string> | null = null,
): boolean {
  if (filters.bookmarksOnly && !s.bookmarked) return false
  if (filters.agentFilter && s.agent_type !== filters.agentFilter) return false
  if (filters.projectFilter && s.project !== filters.projectFilter) return false
  if (filters.modelFilter && !sessionMatchesModelFilter(s, filters.modelFilter)) return false
  if (filters.query.trim() && !sessionMatchesQuery(s, filters.query, contentHits)) return false
  return true
}

export interface RelaxFiltersResult {
  nextFilters: SidebarFilterState
  relaxedFields: SidebarFilterField[]
  restorable: RestorableSidebarFilters | null
}

/**
 * Selectively relax ONLY the sidebar filter(s) that hide `target` when
 * landing from Global Search. Preserves every filter that still matches
 * `target`, and snapshots the user's pre-relaxation workspace so a single
 * click on "Restore previous filters" returns them verbatim.
 *
 * When `existingRestorable` is already active (chained Global Search jumps),
 * the original user snapshot is preserved and newly relaxed fields are merged.
 */
export function relaxFiltersForFocusTarget(
  current: SidebarFilterState,
  target: SidebarFocusTarget,
  targetSession: FilterableSession | null | undefined,
  contentHits: ReadonlySet<string> | null = null,
  existingRestorable: RestorableSidebarFilters | null = null,
): RelaxFiltersResult {
  const next: SidebarFilterState = { ...current }
  const newlyRelaxed: SidebarFilterField[] = []

  if (targetSession) {
    if (current.agentFilter && targetSession.agent_type !== current.agentFilter) {
      next.agentFilter = ''
      newlyRelaxed.push('agentFilter')
    }
    if (current.projectFilter && targetSession.project !== current.projectFilter) {
      next.projectFilter = ''
      newlyRelaxed.push('projectFilter')
    }
    if (current.modelFilter && !sessionMatchesModelFilter(targetSession, current.modelFilter)) {
      next.modelFilter = ''
      newlyRelaxed.push('modelFilter')
    }
    if (current.bookmarksOnly && !targetSession.bookmarked) {
      next.bookmarksOnly = false
      newlyRelaxed.push('bookmarksOnly')
    }
    if (current.query.trim() && !sessionMatchesQuery(targetSession, current.query, contentHits)) {
      next.query = ''
      newlyRelaxed.push('query')
    }
  } else {
    if (current.agentFilter && current.agentFilter !== target.agentType) {
      next.agentFilter = ''
      newlyRelaxed.push('agentFilter')
    }
    if (current.projectFilter) {
      next.projectFilter = ''
      newlyRelaxed.push('projectFilter')
    }
    if (current.modelFilter) {
      next.modelFilter = ''
      newlyRelaxed.push('modelFilter')
    }
    if (current.bookmarksOnly) {
      next.bookmarksOnly = false
      newlyRelaxed.push('bookmarksOnly')
    }
    if (current.query.trim()) {
      next.query = ''
      newlyRelaxed.push('query')
    }
  }

  if (newlyRelaxed.length === 0) {
    return {
      nextFilters: current,
      relaxedFields: [],
      restorable: existingRestorable,
    }
  }

  const snapshot: SidebarFilterState = existingRestorable
    ? { ...existingRestorable.snapshot }
    : { ...current }
  const mergedFields: SidebarFilterField[] = existingRestorable
    ? [...new Set([...existingRestorable.relaxedFields, ...newlyRelaxed])]
    : newlyRelaxed

  return {
    nextFilters: next,
    relaxedFields: newlyRelaxed,
    restorable: {
      snapshot,
      relaxedFields: mergedFields,
    },
  }
}

export function restoreFiltersFromSnapshot(restorable: RestorableSidebarFilters): SidebarFilterState {
  return { ...restorable.snapshot }
}
