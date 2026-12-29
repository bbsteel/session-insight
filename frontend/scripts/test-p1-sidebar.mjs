/**
 * Unit coverage for Phase P1.2 sidebar filter state, selective Global Search
 * focusTarget relaxation + snapshot/restore, FTS content-hit matching, and
 * desktop width clamping (`frontend/src/sidebarFilterState.ts`).
 */

import assert from 'node:assert/strict'
import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  clampSidebarWidth,
  parseStoredSidebarWidth,
  relaxFiltersForFocusTarget,
  restoreFiltersFromSnapshot,
  sessionMatchesModelFilter,
  sessionMatchesQuery,
  sessionMatchesSidebarFilters,
  sessionModelKey,
  sessionModelProviderKey,
} from '../.runtime/p1-sidebar-test/sidebarFilterState.js'

const CLAUDE_SESSION = {
  id: 'sess-claude-001',
  agent_type: 'claude',
  name: 'Fix OAuth token refresh',
  repository: 'acme/session-insight',
  branch: 'fix/oauth-refresh',
  project: 'session-insight',
  model_name: 'claude-sonnet-4-5',
  model_provider: 'anthropic',
  bookmarked: true,
}

const CODEX_SESSION = {
  id: 'sess-codex-002',
  agent_type: 'codex',
  name: 'Refactor sidebar layout',
  repository: 'acme/session-insight',
  branch: 'feat/sidebar-ux',
  project: 'session-insight',
  model_name: 'gpt-5-codex',
  model_provider: 'openai',
  bookmarked: false,
}

const GEMINI_OTHER_PROJECT = {
  id: 'sess-gemini-003',
  agent_type: 'gemini',
  name: 'Audit database indexes',
  repository: 'acme/analytics-db',
  branch: 'main',
  project: 'analytics-db',
  model_name: 'gemini-2.5-pro',
  model_provider: 'google',
  bookmarked: false,
}

const EMPTY_FILTERS = {
  agentFilter: '',
  projectFilter: '',
  modelFilter: '',
  bookmarksOnly: false,
  query: '',
}

// 1. Desktop sidebar width clamp raised to 560px (min 160px, default 260px).
{
  assert.equal(SIDEBAR_MIN_WIDTH, 160)
  assert.equal(SIDEBAR_MAX_WIDTH, 560)
  assert.equal(SIDEBAR_DEFAULT_WIDTH, 260)

  assert.equal(clampSidebarWidth(120), 160)
  assert.equal(clampSidebarWidth(260), 260)
  assert.equal(clampSidebarWidth(480), 480)
  assert.equal(clampSidebarWidth(560), 560)
  assert.equal(clampSidebarWidth(720), 560)
  assert.equal(clampSidebarWidth(Number.NaN), 260)

  assert.equal(parseStoredSidebarWidth(null), 260)
  assert.equal(parseStoredSidebarWidth(''), 260)
  assert.equal(parseStoredSidebarWidth('159'), 260)
  assert.equal(parseStoredSidebarWidth('160'), 160)
  assert.equal(parseStoredSidebarWidth('480'), 480)
  assert.equal(parseStoredSidebarWidth('560'), 560)
  assert.equal(parseStoredSidebarWidth('561'), 260)
  assert.equal(parseStoredSidebarWidth('not-a-number'), 260)
}

// 2. FocusTarget already visible under current filters: zero filters wiped, no restore banner.
{
  const current = {
    agentFilter: 'claude',
    projectFilter: 'session-insight',
    modelFilter: sessionModelKey(CLAUDE_SESSION),
    bookmarksOnly: true,
    query: 'oauth',
  }
  assert.equal(sessionMatchesSidebarFilters(CLAUDE_SESSION, current), true)

  const res = relaxFiltersForFocusTarget(
    current,
    { id: CLAUDE_SESSION.id, agentType: CLAUDE_SESSION.agent_type },
    CLAUDE_SESSION,
  )
  assert.deepEqual(res.relaxedFields, [])
  assert.deepEqual(res.nextFilters, current)
  assert.equal(res.restorable, null)
}

// 3. Unfiltered sidebar landing on a session does NOT overwrite agentFilter.
{
  const res = relaxFiltersForFocusTarget(
    EMPTY_FILTERS,
    { id: CODEX_SESSION.id, agentType: CODEX_SESSION.agent_type },
    CODEX_SESSION,
  )
  assert.deepEqual(res.relaxedFields, [])
  assert.equal(res.nextFilters.agentFilter, '')
  assert.equal(res.restorable, null)
}

// 4. Selective relaxation: only clears the specific blocking filters and preserves matching ones.
{
  const current = {
    agentFilter: 'claude',
    projectFilter: 'session-insight',
    modelFilter: sessionModelProviderKey(CLAUDE_SESSION),
    bookmarksOnly: true,
    query: 'sidebar',
  }
  // CODEX_SESSION shares projectFilter ('session-insight') and matches query ('sidebar'),
  // but is hidden by agentFilter ('claude'), modelFilter (claude-sonnet), and bookmarksOnly (true).
  const res = relaxFiltersForFocusTarget(
    current,
    { id: CODEX_SESSION.id, agentType: CODEX_SESSION.agent_type },
    CODEX_SESSION,
  )

  assert.deepEqual(res.relaxedFields, ['agentFilter', 'modelFilter', 'bookmarksOnly'])
  assert.deepEqual(res.nextFilters, {
    agentFilter: '',
    projectFilter: 'session-insight',
    modelFilter: '',
    bookmarksOnly: false,
    query: 'sidebar',
  })
  assert.equal(sessionMatchesSidebarFilters(CODEX_SESSION, res.nextFilters), true)

  // Snapshot preserves the exact previous workspace for one-click restore.
  assert.ok(res.restorable)
  assert.deepEqual(res.restorable.snapshot, current)
  assert.deepEqual(res.restorable.relaxedFields, ['agentFilter', 'modelFilter', 'bookmarksOnly'])

  const restored = restoreFiltersFromSnapshot(res.restorable)
  assert.deepEqual(restored, current)
  assert.notEqual(restored, res.restorable.snapshot, 'restore returns a fresh copy')
}

// 5. Query matching respects FTS contentHits so query is kept when target is an FTS hit.
{
  const current = {
    ...EMPTY_FILTERS,
    query: 'sqlite_fts5',
  }
  const ftsHits = new Set([`${CODEX_SESSION.agent_type}\x00${CODEX_SESSION.id}`])
  assert.equal(sessionMatchesQuery(CODEX_SESSION, current.query, null), false)
  assert.equal(sessionMatchesQuery(CODEX_SESSION, current.query, ftsHits), true)

  const kept = relaxFiltersForFocusTarget(
    current,
    { id: CODEX_SESSION.id, agentType: CODEX_SESSION.agent_type },
    CODEX_SESSION,
    ftsHits,
  )
  assert.deepEqual(kept.relaxedFields, [])
  assert.equal(kept.nextFilters.query, 'sqlite_fts5')
  assert.equal(kept.restorable, null)

  const relaxed = relaxFiltersForFocusTarget(
    current,
    { id: CODEX_SESSION.id, agentType: CODEX_SESSION.agent_type },
    CODEX_SESSION,
    null,
  )
  assert.deepEqual(relaxed.relaxedFields, ['query'])
  assert.equal(relaxed.nextFilters.query, '')
  assert.deepEqual(relaxed.restorable?.snapshot, current)
}

// 6. Chained Global Search jumps preserve the original user snapshot and merge relaxedFields.
{
  const initial = {
    agentFilter: 'claude',
    projectFilter: 'session-insight',
    modelFilter: '',
    bookmarksOnly: false,
    query: '',
  }

  // First jump: Codex in same project -> relaxes only agentFilter.
  const jump1 = relaxFiltersForFocusTarget(
    initial,
    { id: CODEX_SESSION.id, agentType: CODEX_SESSION.agent_type },
    CODEX_SESSION,
  )
  assert.deepEqual(jump1.relaxedFields, ['agentFilter'])
  assert.equal(jump1.nextFilters.projectFilter, 'session-insight')
  assert.deepEqual(jump1.restorable?.snapshot, initial)

  // Second jump before restoring: Gemini in different project -> also relaxes projectFilter.
  const jump2 = relaxFiltersForFocusTarget(
    jump1.nextFilters,
    { id: GEMINI_OTHER_PROJECT.id, agentType: GEMINI_OTHER_PROJECT.agent_type },
    GEMINI_OTHER_PROJECT,
    null,
    jump1.restorable,
  )
  assert.deepEqual(jump2.relaxedFields, ['projectFilter'])
  assert.deepEqual(jump2.nextFilters, EMPTY_FILTERS)
  assert.deepEqual(jump2.restorable?.snapshot, initial)
  assert.deepEqual(jump2.restorable?.relaxedFields, ['agentFilter', 'projectFilter'])
  assert.deepEqual(restoreFiltersFromSnapshot(jump2.restorable), initial)

  // Third jump to a session already visible under jump2's filters keeps existing banner intact.
  const jump3 = relaxFiltersForFocusTarget(
    jump2.nextFilters,
    { id: CLAUDE_SESSION.id, agentType: CLAUDE_SESSION.agent_type },
    CLAUDE_SESSION,
    null,
    jump2.restorable,
  )
  assert.deepEqual(jump3.relaxedFields, [])
  assert.equal(jump3.restorable, jump2.restorable)
}

// 7. Fallback when targetSession is not yet present in the loaded sessions list.
{
  const current = {
    agentFilter: 'codex',
    projectFilter: 'session-insight',
    modelFilter: sessionModelKey(CODEX_SESSION),
    bookmarksOnly: true,
    query: 'refactor',
  }
  const res = relaxFiltersForFocusTarget(
    current,
    { id: 'brand-new-codex', agentType: 'codex' },
    null,
  )
  // Matching agentFilter is kept; unverifiable filters are relaxed and snapshotted.
  assert.deepEqual(res.relaxedFields, ['projectFilter', 'modelFilter', 'bookmarksOnly', 'query'])
  assert.deepEqual(res.nextFilters, {
    agentFilter: 'codex',
    projectFilter: '',
    modelFilter: '',
    bookmarksOnly: false,
    query: '',
  })
  assert.deepEqual(res.restorable?.snapshot, current)

  const mismatchAgent = relaxFiltersForFocusTarget(
    { ...EMPTY_FILTERS, agentFilter: 'claude' },
    { id: 'brand-new-codex', agentType: 'codex' },
    undefined,
  )
  assert.deepEqual(mismatchAgent.relaxedFields, ['agentFilter'])
  assert.equal(mismatchAgent.nextFilters.agentFilter, '')
}

// 8. Model filter matching supports both model-level and provider-specific keys.
{
  const modelKey = sessionModelKey(CLAUDE_SESSION)
  const providerKey = sessionModelProviderKey(CLAUDE_SESSION)
  assert.equal(sessionMatchesModelFilter(CLAUDE_SESSION, modelKey), true)
  assert.equal(sessionMatchesModelFilter(CLAUDE_SESSION, providerKey), true)
  assert.equal(sessionMatchesModelFilter(CODEX_SESSION, modelKey), false)
  assert.equal(sessionMatchesModelFilter(CODEX_SESSION, providerKey), false)
}

console.log('test-p1-sidebar: all assertions passed')
