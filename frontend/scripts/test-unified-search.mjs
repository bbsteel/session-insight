import assert from 'node:assert/strict'
import {
  emptyUnifiedSearchResponse,
  flattenUnifiedResults,
  offersChangeResolve,
  unifiedGroupCounts,
  unifiedGroups,
  unifiedResultCount,
} from '../.runtime/unified-search-test/unifiedSearch.js'

const empty = emptyUnifiedSearchResponse()
assert.deepEqual(empty, { query: '', scopes: [], reference_query: false, sessions: [], files: [], tool_paths: [], changes: [], change_reference: '' })
assert.equal(unifiedResultCount(empty), 0)
assert.deepEqual(unifiedGroups(empty), [])
assert.deepEqual(unifiedGroupCounts(empty), { changes: 0, files: 0, 'tool-files': 0, 'tool-reads': 0, 'file-changes': 0, metadata: 0, text: 0 })

const response = {
  query: 'handlers.go',
  scopes: ['text', 'file', 'change'],
  reference_query: false,
  change_reference: '',
  sessions: [
    { session_id: 's1', agent_type: 'codex', project: 'p', name: 'Session one', updated_at: '', match: 'hit', match_kind: 'turn_text' },
    { session_id: 's2', agent_type: 'codex', project: 'handlers.go', name: 'Session two', updated_at: '', match: '项目: handlers.go', match_kind: 'session_metadata' },
  ],
  files: [
    {
      path: 'internal/server/handlers.go',
      match_kind: 'basename',
      sessions: [
        {
          agent_type: 'codex',
          session_id: 's3',
          session_name: 'Session three',
          project: 'p',
          updated_at: '',
          repository_entry_key: 'entry',
          status: 'modified',
          evidence_state: 'exact',
        },
      ],
      change_requests: [
        {
          change_key: 'change-1',
          kind: 'pull_request',
          display_number: '42',
          title: 'Add evidence',
          lifecycle_state: 'open',
          web_url: 'https://github.example/acme/widgets/pull/42',
          status: 'modified',
          cache_state: 'current',
        },
      ],
    },
  ],
  changes: [
    {
      change_key: 'change-1',
      provider: 'github',
      kind: 'pull_request',
      display_number: '42',
      title: 'Add evidence',
      lifecycle_state: 'open',
      web_url: 'https://github.example/acme/widgets/pull/42',
      repository_slug: 'acme/widgets',
      cache_state: 'current',
      matched_on: 'display_number',
      linked_sessions: 1,
      creation_sessions: 0,
    },
  ],
}

const rows = flattenUnifiedResults(response)
assert.deepEqual(
  rows.map(row => row.kind),
  ['file-session', 'file-change', 'change', 'session', 'session'],
  'rows must follow source order: file evidence, PRs/MRs, session metadata, transcript mentions',
)
assert.deepEqual(unifiedGroups(response).map(group => group.id), ['files', 'file-changes', 'changes', 'metadata', 'text'])
assert.equal(rows[0].path, 'internal/server/handlers.go')
assert.equal(rows[0].session.session_id, 's3')
assert.equal(rows[1].change.change_key, 'change-1')
assert.equal(rows[2].change.display_number, '42')
assert.equal(rows[3].session.session_id, 's2', 'metadata hits come before transcript mentions')
assert.equal(rows[4].session.session_id, 's1')
assert.equal(unifiedResultCount(response), 5)
assert.deepEqual(unifiedGroupCounts(response), { changes: 1, files: 1, 'tool-files': 0, 'tool-reads': 0, 'file-changes': 1, metadata: 1, text: 1 })

// A reference query leads with change requests instead of path evidence.
const referenceQuery = { ...response, reference_query: true }
assert.deepEqual(unifiedGroups(referenceQuery).map(group => group.id), ['changes', 'files', 'file-changes', 'metadata', 'text'])

const keys = rows.map(row => row.key)
assert.equal(new Set(keys).size, keys.length, 'row keys must be unique for keyboard navigation')

// An uncached PR/MR reference offers the explicit resolve action; a cached
// hit never does.
const uncached = { query: 'acme/widgets#4242', scopes: ['text', 'file', 'change'], reference_query: true, change_reference: 'acme/widgets#4242', sessions: [], files: [], changes: [] }
assert.equal(offersChangeResolve(uncached), true)
assert.equal(offersChangeResolve(response), false)
const resolveRows = flattenUnifiedResults(uncached)
assert.equal(resolveRows.length, 1)
assert.equal(resolveRows[0].kind, 'resolve-change')
assert.equal(resolveRows[0].reference, 'acme/widgets#4242')
assert.equal(offersChangeResolve({ ...uncached, changes: [{ change_key: 'c1' }] }), false, 'a cached hit replaces the resolve action')

// Missing optional groups must not throw — a degraded backend response still renders.
const partial = { query: 'x', scopes: ['text'] }
assert.equal(unifiedResultCount(partial), 0)
assert.deepEqual(flattenUnifiedResults(partial), [])

console.log('unified search model tests passed')
