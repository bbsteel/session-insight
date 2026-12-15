import assert from 'node:assert/strict'
import {
  emptyUnifiedSearchResponse,
  flattenUnifiedResults,
  offersChangeResolve,
  unifiedGroupCounts,
  unifiedResultCount,
} from '../.runtime/unified-search-test/unifiedSearch.js'

const empty = emptyUnifiedSearchResponse()
assert.deepEqual(empty, { query: '', scopes: [], sessions: [], files: [], changes: [], change_reference: '' })
assert.equal(unifiedResultCount(empty), 0)
assert.deepEqual(unifiedGroupCounts(empty), { sessions: 0, files: 0, changes: 0 })

const response = {
  query: 'handlers.go',
  scopes: ['text', 'file', 'change'],
  change_reference: '',
  sessions: [
    { session_id: 's1', agent_type: 'codex', project: 'p', name: 'Session one', updated_at: '', match: 'hit' },
  ],
  files: [
    {
      path: 'internal/server/handlers.go',
      match_kind: 'basename',
      sessions: [
        {
          agent_type: 'codex',
          session_id: 's2',
          session_name: 'Session two',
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
  ['session', 'file-session', 'file-change', 'change'],
  'rows must follow group order: sessions, files, changes',
)
assert.equal(rows[0].session.session_id, 's1')
assert.equal(rows[1].path, 'internal/server/handlers.go')
assert.equal(rows[1].session.session_id, 's2')
assert.equal(rows[2].change.change_key, 'change-1')
assert.equal(rows[3].change.display_number, '42')
assert.equal(unifiedResultCount(response), 4)
assert.deepEqual(unifiedGroupCounts(response), { sessions: 1, files: 1, changes: 1 })

const keys = rows.map(row => row.key)
assert.equal(new Set(keys).size, keys.length, 'row keys must be unique for keyboard navigation')

// An uncached PR/MR reference offers the explicit resolve action; a cached
// hit never does.
const uncached = { query: 'acme/widgets#4242', scopes: ['text', 'file', 'change'], change_reference: 'acme/widgets#4242', sessions: [], files: [], changes: [] }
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
