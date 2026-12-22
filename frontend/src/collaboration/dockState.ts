/**
 * Collaboration dock state helpers (pure; no React/DOM/fetch).
 *
 * The dock (src/components/CollaborationDock.tsx) classifies detail-endpoint
 * outcomes into its visible states and derives backing-session affordances
 * from the frozen contract payload. All capability distinctions come from
 * contract fields (backing_session presence, precision evidence, error
 * codes) — never from agent_type branching.
 */

import {
  rootInvocationID,
  UNLINKED_GROUP_ID,
  type TimelineModel,
} from './normalizeTimelineModel.js'
import type {
  AgentInvocationDTO,
  BackingSessionRefDTO,
  CollaborationGraphDTO,
} from './types.js'

/** Dock-level classification of a detail-endpoint error code. */
export type CollaborationErrorKind =
  | 'unsupported'
  | 'not_indexed'
  | 'session_missing'
  | 'generic'

export function classifyCollaborationError(code: string): CollaborationErrorKind {
  switch (code) {
    case 'collaboration_unsupported':
      return 'unsupported'
    case 'collaboration_not_indexed':
      return 'not_indexed'
    case 'session_not_found':
      return 'session_missing'
    default:
      return 'generic'
  }
}

/** Invocations other than the root lane and the synthetic Unlinked group. */
export function childInvocations(graph: CollaborationGraphDTO): AgentInvocationDTO[] {
  const rootId = rootInvocationID(graph.root_agent_type, graph.root_session_id)
  return graph.invocations.filter((inv) => inv.id !== rootId && inv.id !== UNLINKED_GROUP_ID)
}

/**
 * Exact zero-child graphs are a first-class "empty" state, distinct from
 * "unsupported" (no reader) and "not indexed" (reader, no stored graph).
 */
export function isGraphEmpty(graph: CollaborationGraphDTO): boolean {
  return childInvocations(graph).length === 0
}

/**
 * Backing-session reference for one invocation, or null. The reference is the
 * only thing that gates "open the standalone child session" affordances; an
 * invocation without it must still render normally.
 */
export function backingSessionOf(
  graph: CollaborationGraphDTO,
  invocationId: string,
): BackingSessionRefDTO | null {
  const inv = graph.invocations.find((candidate) => candidate.id === invocationId)
  return inv?.backing_session ?? null
}

/**
 * Invocation whose backing session is the given session (the child currently
 * open in the main view), or null. Used to preselect the matching lane so the
 * sub-session list still shows where the user is while viewing a child.
 */
export function backingInvocationIdForSession(
  graph: CollaborationGraphDTO,
  agentType: string,
  sessionId: string,
): string | null {
  for (const inv of childInvocations(graph)) {
    const backing = inv.backing_session
    if (!backing) continue
    if (backing.session_id === sessionId && (!agentType || backing.agent_type === agentType)) return inv.id
  }
  return null
}

/** True when the invocation exists in this revision of the graph. */
export function hasInvocation(graph: CollaborationGraphDTO, invocationId: string): boolean {
  return graph.invocations.some((inv) => inv.id === invocationId)
}

/** Counts for the collapsed dock bar, mirroring the list-summary semantics:
 * children excludes the root and the synthetic group lane; active is
 * pending+running+waiting; problem is failed+orphaned. */
export interface DockSummary {
  childCount: number
  activeCount: number
  problemCount: number
}

export function summarizeTimeline(model: TimelineModel): DockSummary {
  let childCount = 0
  let activeCount = 0
  let problemCount = 0
  for (const inv of model.invocations) {
    if (inv.isGroup || inv.id === model.rootId) continue
    childCount++
    if (inv.status === 'pending' || inv.status === 'running' || inv.status === 'waiting') activeCount++
    else if (inv.status === 'failed' || inv.status === 'orphaned') problemCount++
  }
  return { childCount, activeCount, problemCount }
}
