import type {
  ChangedFileChangeRequestMatch,
  ChangedFileSessionMatch,
  ChangeRequestSearchHit,
  SearchResult,
  ToolPathSessionMatch,
  UnifiedSearchResponse,
} from './types'

/**
 * One keyboard-navigable row in the unified search dropdown. Rows are derived
 * from the grouped response in a stable order so arrow keys, hover, and
 * rendering always agree on what "the next row" means.
 */
export type UnifiedRow =
  | { kind: 'session'; key: string; session: SearchResult; matchKind: string }
  | { kind: 'file-session'; key: string; path: string; session: ChangedFileSessionMatch }
  | { kind: 'tool-path'; key: string; path: string; session: ToolPathSessionMatch }
  | { kind: 'file-change'; key: string; path: string; change: ChangedFileChangeRequestMatch }
  | { kind: 'change'; key: string; change: ChangeRequestSearchHit }
  | { kind: 'resolve-change'; key: string; reference: string }

/**
 * Result sources. Every source renders as its own section so a transcript
 * mention is never presented next to recorded Git evidence as if they were
 * the same kind of answer.
 */
export type UnifiedGroupId = 'changes' | 'files' | 'tool-files' | 'tool-reads' | 'file-changes' | 'metadata' | 'text'

export interface UnifiedGroup {
  id: UnifiedGroupId
  rows: UnifiedRow[]
}

export function emptyUnifiedSearchResponse(): UnifiedSearchResponse {
  return {
    query: '',
    scopes: [],
    reference_query: false,
    change_reference: '',
    sessions: [],
    files: [],
    tool_paths: [],
    changes: [],
  }
}

/**
 * A query that addresses a pull/merge request with nothing cached for it can
 * still be resolved through the lookup dialog. Search itself never contacts a
 * code host, so this row is the explicit opt-in.
 */
export function offersChangeResolve(response: UnifiedSearchResponse): boolean {
  return Boolean(response.change_reference) && (response.changes ?? []).length === 0
}

/**
 * Groups hits by source, strongest evidence first: change requests when the
 * query is a reference, then recorded file changes (Git evidence, then
 * tool-call writes, then PR/MR manifests), then session metadata, then
 * transcript mentions. Empty groups are omitted.
 */
export function unifiedGroups(response: UnifiedSearchResponse): UnifiedGroup[] {
  const changes: UnifiedRow[] = (response.changes ?? []).map(change => ({
    kind: 'change' as const,
    key: `change:${change.change_key}`,
    change,
  }))
  const fileSessions: UnifiedRow[] = []
  const fileChanges: UnifiedRow[] = []
  for (const file of response.files ?? []) {
    for (const session of file.sessions ?? []) {
      fileSessions.push({
        kind: 'file-session',
        key: `file-session:${file.path}:${session.agent_type}:${session.session_id}:${session.repository_entry_key}:${session.status}`,
        path: file.path,
        session,
      })
    }
    for (const change of file.change_requests ?? []) {
      fileChanges.push({
        kind: 'file-change',
        key: `file-change:${file.path}:${change.change_key}:${change.status}`,
        path: file.path,
        change,
      })
    }
  }
  const toolPaths: UnifiedRow[] = []
  const toolReads: UnifiedRow[] = []
  for (const hit of response.tool_paths ?? []) {
    for (const session of hit.sessions ?? []) {
      const row = {
        kind: 'tool-path' as const,
        key: `tool-path:${hit.path}:${session.agent_type}:${session.session_id}`,
        path: hit.path,
        session,
      }
      if (session.operations.some(operation => operation !== 'read')) toolPaths.push(row)
      else toolReads.push(row)
    }
  }
  const metadata: UnifiedRow[] = []
  const text: UnifiedRow[] = []
  for (const session of response.sessions ?? []) {
    const matchKind = session.match_kind || 'turn_text'
    const row: UnifiedRow = {
      kind: 'session',
      key: `session:${session.agent_type}:${session.session_id}`,
      session,
      matchKind,
    }
    if (matchKind === 'session_metadata') metadata.push(row)
    else text.push(row)
  }

  const groups: UnifiedGroup[] = []
  if (response.reference_query && changes.length > 0) groups.push({ id: 'changes', rows: changes })
  if (fileSessions.length > 0) groups.push({ id: 'files', rows: fileSessions })
  if (toolPaths.length > 0) groups.push({ id: 'tool-files', rows: toolPaths })
  if (fileChanges.length > 0) groups.push({ id: 'file-changes', rows: fileChanges })
  if (!response.reference_query && changes.length > 0) groups.push({ id: 'changes', rows: changes })
  if (metadata.length > 0) groups.push({ id: 'metadata', rows: metadata })
  if (toolReads.length > 0) groups.push({ id: 'tool-reads', rows: toolReads })
  if (text.length > 0) groups.push({ id: 'text', rows: text })
  return groups
}

/** Flattens every selectable hit in display order: groups, then the resolve row. */
export function flattenUnifiedResults(response: UnifiedSearchResponse): UnifiedRow[] {
  const rows = unifiedGroups(response).flatMap(group => group.rows)
  if (offersChangeResolve(response)) {
    rows.push({
      kind: 'resolve-change',
      key: `resolve-change:${response.change_reference}`,
      reference: response.change_reference,
    })
  }
  return rows
}

export function unifiedResultCount(response: UnifiedSearchResponse): number {
  return flattenUnifiedResults(response).length
}

/** Row counts per source, used for section headers and tests. */
export function unifiedGroupCounts(response: UnifiedSearchResponse): Record<UnifiedGroupId, number> {
  const counts: Record<UnifiedGroupId, number> = {
    changes: 0,
    files: 0,
    'tool-files': 0,
    'tool-reads': 0,
    'file-changes': 0,
    metadata: 0,
    text: 0,
  }
  for (const group of unifiedGroups(response)) counts[group.id] = group.rows.length
  return counts
}
