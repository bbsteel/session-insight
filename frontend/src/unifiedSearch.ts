import type {
  ChangedFileChangeRequestMatch,
  ChangedFileSessionMatch,
  ChangeRequestSearchHit,
  SearchResult,
  UnifiedSearchResponse,
} from './types'

/**
 * One keyboard-navigable row in the unified search dropdown. Rows are derived
 * from the grouped response in a stable order so arrow keys, hover, and
 * rendering always agree on what "the next row" means.
 */
export type UnifiedRow =
  | { kind: 'session'; key: string; session: SearchResult }
  | { kind: 'file-session'; key: string; path: string; session: ChangedFileSessionMatch }
  | { kind: 'file-change'; key: string; path: string; change: ChangedFileChangeRequestMatch }
  | { kind: 'change'; key: string; change: ChangeRequestSearchHit }

export function emptyUnifiedSearchResponse(): UnifiedSearchResponse {
  return { query: '', scopes: [], sessions: [], files: [], changes: [] }
}

/** Flattens every selectable hit in display order: sessions, files, changes. */
export function flattenUnifiedResults(response: UnifiedSearchResponse): UnifiedRow[] {
  const rows: UnifiedRow[] = []
  for (const session of response.sessions ?? []) {
    rows.push({ kind: 'session', key: `session:${session.agent_type}:${session.session_id}`, session })
  }
  for (const file of response.files ?? []) {
    for (const session of file.sessions ?? []) {
      rows.push({
        kind: 'file-session',
        key: `file-session:${file.path}:${session.agent_type}:${session.session_id}:${session.repository_entry_key}:${session.status}`,
        path: file.path,
        session,
      })
    }
    for (const change of file.change_requests ?? []) {
      rows.push({
        kind: 'file-change',
        key: `file-change:${file.path}:${change.change_key}:${change.status}`,
        path: file.path,
        change,
      })
    }
  }
  for (const change of response.changes ?? []) {
    rows.push({ kind: 'change', key: `change:${change.change_key}`, change })
  }
  return rows
}

export function unifiedResultCount(response: UnifiedSearchResponse): number {
  return flattenUnifiedResults(response).length
}

/** Group counts for section headers, without materializing row objects. */
export function unifiedGroupCounts(response: UnifiedSearchResponse): {
  sessions: number
  files: number
  changes: number
} {
  return {
    sessions: (response.sessions ?? []).length,
    files: (response.files ?? []).length,
    changes: (response.changes ?? []).length,
  }
}
