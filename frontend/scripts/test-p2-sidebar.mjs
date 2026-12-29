/**
 * Unit coverage for Phase P2.3 sidebar organization: multi-dimensional sorting,
 * localStorage sort parsing, time-bucket grouping into flat virtualized rows,
 * focusTarget index lookup, keyboard navigation skipping group headers, and
 * multi-select batch selection (including Shift+Click ranges and pruning).
 */

import assert from 'node:assert/strict'
import {
  SIDEBAR_SORT_KEY,
  buildSidebarVirtualRows,
  classifySessionTimeBucket,
  findNextSessionRowIndex,
  findSessionRowIndex,
  getOrderedVisibleSessionKeys,
  isTimeGroupedSort,
  parseSidebarSortMode,
  pruneBatchSelection,
  selectAllBatchKeys,
  sessionItemKey,
  sidebarVirtualRowKey,
  sortSidebarSessions,
  toggleBatchSelection,
} from '../.runtime/p2-sidebar-test/sidebarOrganization.js'

// Fixed local anchor: 2026-06-15 15:00:00 local time
const NOW = new Date(2026, 5, 15, 15, 0, 0).getTime()
const isoLocal = (year, monthIndex, day, hour = 12, minute = 0) =>
  new Date(year, monthIndex, day, hour, minute, 0).toISOString()

const SESSIONS = [
  {
    id: 'live-1',
    agent_type: 'claude',
    name: 'Beta live task',
    repository: 'acme/repo',
    turn_count: 4,
    message_count: 8,
    is_live: true,
    created_at: isoLocal(2026, 5, 10, 9, 0), // created 5 days ago, updated 2 min ago
    updated_at: new Date(NOW - 2 * 60_000).toISOString(),
  },
  {
    id: 'today-1',
    agent_type: 'codex',
    name: 'Alpha today task',
    repository: 'acme/repo',
    turn_count: 18,
    message_count: 40,
    is_live: false,
    created_at: isoLocal(2026, 5, 15, 9, 30),
    updated_at: isoLocal(2026, 5, 15, 13, 0),
  },
  {
    id: 'stale-live',
    agent_type: 'codex',
    name: 'Stale live flag today',
    repository: 'acme/repo',
    turn_count: 0,
    message_count: 12,
    is_live: true, // stale (>5m old), so must NOT be in Live bucket
    created_at: isoLocal(2026, 5, 15, 8, 0),
    updated_at: isoLocal(2026, 5, 15, 11, 0),
  },
  {
    id: 'yesterday-1',
    agent_type: 'gemini',
    name: 'Session 10',
    repository: 'acme/repo',
    turn_count: 9,
    message_count: 18,
    is_live: false,
    created_at: isoLocal(2026, 5, 14, 18, 0),
    updated_at: isoLocal(2026, 5, 14, 21, 0),
  },
  {
    id: 'week-1',
    agent_type: 'claude',
    name: 'Session 2',
    repository: 'acme/repo',
    turn_count: 25,
    message_count: 50,
    is_live: false,
    created_at: isoLocal(2026, 5, 12, 10, 0),
    updated_at: isoLocal(2026, 5, 12, 12, 0),
  },
  {
    id: 'earlier-1',
    agent_type: 'opencode',
    name: '',
    repository: 'zebra/fallback-name',
    turn_count: 1,
    message_count: 2,
    is_live: false,
    created_at: isoLocal(2026, 4, 20, 10, 0),
    updated_at: isoLocal(2026, 4, 25, 10, 0),
  },
]

// 1. Sort mode parsing and defaults
{
  assert.equal(SIDEBAR_SORT_KEY, 'sidebar-sort')
  assert.equal(parseSidebarSortMode(null), 'recent')
  assert.equal(parseSidebarSortMode(''), 'recent')
  assert.equal(parseSidebarSortMode('unknown'), 'recent')
  assert.equal(parseSidebarSortMode('recent'), 'recent')
  assert.equal(parseSidebarSortMode('created'), 'created')
  assert.equal(parseSidebarSortMode('turns'), 'turns')
  assert.equal(parseSidebarSortMode('name'), 'name')

  assert.equal(isTimeGroupedSort('recent'), true)
  assert.equal(isTimeGroupedSort('created'), true)
  assert.equal(isTimeGroupedSort('turns'), false)
  assert.equal(isTimeGroupedSort('name'), false)
}

// 2. Multi-dimensional sorting does not mutate input and orders accurately
{
  const snapshot = SESSIONS.map(s => s.id)
  const byRecent = sortSidebarSessions(SESSIONS, 'recent')
  assert.deepEqual(SESSIONS.map(s => s.id), snapshot, 'input array stays untouched')
  assert.deepEqual(
    byRecent.map(s => s.id),
    ['live-1', 'today-1', 'stale-live', 'yesterday-1', 'week-1', 'earlier-1'],
  )

  const byCreated = sortSidebarSessions(SESSIONS, 'created')
  assert.deepEqual(
    byCreated.map(s => s.id),
    ['today-1', 'stale-live', 'yesterday-1', 'week-1', 'live-1', 'earlier-1'],
  )

  const byTurns = sortSidebarSessions(SESSIONS, 'turns')
  // week-1 (25) > today-1 (18) > stale-live (turn_count=0 -> message_count=12) > yesterday-1 (9) > live-1 (4) > earlier-1 (1)
  assert.deepEqual(
    byTurns.map(s => s.id),
    ['week-1', 'today-1', 'stale-live', 'yesterday-1', 'live-1', 'earlier-1'],
  )

  const byName = sortSidebarSessions(SESSIONS, 'name')
  // Alpha < Beta < Session 2 < Session 10 (numeric) < Stale < zebra/fallback-name
  assert.deepEqual(
    byName.map(s => s.id),
    ['today-1', 'live-1', 'week-1', 'yesterday-1', 'stale-live', 'earlier-1'],
  )
}

// 3. Time-bucket classification & flat virtualized rows
{
  assert.equal(classifySessionTimeBucket(SESSIONS[0], 'recent', NOW), 'live')
  assert.equal(classifySessionTimeBucket(SESSIONS[0], 'created', NOW), 'live')
  assert.equal(classifySessionTimeBucket(SESSIONS[1], 'recent', NOW), 'today')
  assert.equal(classifySessionTimeBucket(SESSIONS[2], 'recent', NOW), 'today')
  assert.equal(classifySessionTimeBucket(SESSIONS[3], 'recent', NOW), 'yesterday')
  assert.equal(classifySessionTimeBucket(SESSIONS[4], 'recent', NOW), 'last7Days')
  assert.equal(classifySessionTimeBucket(SESSIONS[5], 'recent', NOW), 'earlier')

  // Boundary checks: 6 days ago is inside Last 7 Days; 7 days ago is Earlier.
  const sixDaysAgo = { ...SESSIONS[4], updated_at: isoLocal(2026, 5, 9, 0, 1) }
  const sevenDaysAgo = { ...SESSIONS[4], updated_at: isoLocal(2026, 5, 8, 23, 59) }
  assert.equal(classifySessionTimeBucket(sixDaysAgo, 'recent', NOW), 'last7Days')
  assert.equal(classifySessionTimeBucket(sevenDaysAgo, 'recent', NOW), 'earlier')

  const recentRows = buildSidebarVirtualRows(SESSIONS, 'recent', NOW)
  assert.deepEqual(
    recentRows.map(row => (row.kind === 'group' ? `G:${row.id}:${row.count}:${row.labelKey}` : `S:${row.session.id}`)),
    [
      'G:live:1:sidebar.group.live',
      'S:live-1',
      'G:today:2:sidebar.group.today',
      'S:today-1',
      'S:stale-live',
      'G:yesterday:1:sidebar.group.yesterday',
      'S:yesterday-1',
      'G:last7Days:1:sidebar.group.last7Days',
      'S:week-1',
      'G:earlier:1:sidebar.group.earlier',
      'S:earlier-1',
    ],
  )

  // Stable Virtuoso keys match spec: grp:<id> and <agent_type>:<id>
  assert.equal(sidebarVirtualRowKey(recentRows[0]), 'grp:live')
  assert.equal(sidebarVirtualRowKey(recentRows[1]), 'claude:live-1')
  assert.equal(sidebarVirtualRowKey(recentRows[2]), 'grp:today')
  assert.equal(sidebarVirtualRowKey(recentRows[3]), 'codex:today-1')

  // Empty buckets are omitted
  const onlyEarlier = buildSidebarVirtualRows([SESSIONS[5]], 'recent', NOW)
  assert.equal(onlyEarlier.length, 2)
  assert.equal(onlyEarlier[0].kind, 'group')
  assert.equal(onlyEarlier[0].id, 'earlier')
  assert.equal(onlyEarlier[0].count, 1)

  // Non-time sorts render completely flat without group headers
  const turnsRows = buildSidebarVirtualRows(SESSIONS, 'turns', NOW)
  assert.equal(turnsRows.length, SESSIONS.length)
  assert.equal(turnsRows.every(row => row.kind === 'session'), true)

  const nameRows = buildSidebarVirtualRows(SESSIONS, 'name', NOW)
  assert.equal(nameRows.length, SESSIONS.length)
  assert.equal(nameRows.every(row => row.kind === 'session'), true)
}

// 4. focusTarget lookup & keyboard navigation skipping group headers
{
  const rows = buildSidebarVirtualRows(SESSIONS, 'recent', NOW)
  // Row indices:
  // 0: grp:live, 1: live-1, 2: grp:today, 3: today-1, 4: stale-live,
  // 5: grp:yesterday, 6: yesterday-1, 7: grp:last7Days, 8: week-1,
  // 9: grp:earlier, 10: earlier-1
  assert.equal(findSessionRowIndex(rows, { id: 'live-1', agentType: 'claude' }), 1)
  assert.equal(findSessionRowIndex(rows, { id: 'yesterday-1', agentType: 'gemini' }), 6)
  assert.equal(findSessionRowIndex(rows, { id: 'earlier-1', agentType: 'opencode' }), 10)
  assert.equal(findSessionRowIndex(rows, { id: 'yesterday-1', agentType: 'claude' }), -1)

  // ArrowDown skips group headers (1 -> 3 -> 4 -> 6 -> 8 -> 10 -> stays 10)
  assert.equal(findNextSessionRowIndex(rows, 1, 1), 3)
  assert.equal(findNextSessionRowIndex(rows, 3, 1), 4)
  assert.equal(findNextSessionRowIndex(rows, 4, 1), 6)
  assert.equal(findNextSessionRowIndex(rows, 6, 1), 8)
  assert.equal(findNextSessionRowIndex(rows, 8, 1), 10)
  assert.equal(findNextSessionRowIndex(rows, 10, 1), 10)

  // ArrowUp skips group headers (10 -> 8 -> 6 -> 4 -> 3 -> 1 -> stays 1)
  assert.equal(findNextSessionRowIndex(rows, 10, -1), 8)
  assert.equal(findNextSessionRowIndex(rows, 8, -1), 6)
  assert.equal(findNextSessionRowIndex(rows, 6, -1), 4)
  assert.equal(findNextSessionRowIndex(rows, 4, -1), 3)
  assert.equal(findNextSessionRowIndex(rows, 3, -1), 1)
  assert.equal(findNextSessionRowIndex(rows, 1, -1), 1)

  // Out-of-bounds recovery
  assert.equal(findNextSessionRowIndex(rows, -1, 1), 1)
  assert.equal(findNextSessionRowIndex(rows, -1, -1), 10)
  assert.equal(findNextSessionRowIndex([], 0, 1), -1)
}

// 5. Batch multi-select toggle, Shift+Click contiguous range, Select All, and pruning
{
  const rows = buildSidebarVirtualRows(SESSIONS, 'recent', NOW)
  const orderedKeys = getOrderedVisibleSessionKeys(rows)
  assert.deepEqual(orderedKeys, [
    'claude:live-1',
    'codex:today-1',
    'codex:stale-live',
    'gemini:yesterday-1',
    'claude:week-1',
    'opencode:earlier-1',
  ])

  // Single click selects and sets anchor
  let state = toggleBatchSelection(new Set(), orderedKeys, 'codex:today-1', null, false)
  assert.deepEqual([...state.selectedKeys], ['codex:today-1'])
  assert.equal(state.anchorKey, 'codex:today-1')

  // Shift+Click forward selects contiguous range inclusive
  state = toggleBatchSelection(state.selectedKeys, orderedKeys, 'claude:week-1', state.anchorKey, true)
  assert.deepEqual([...state.selectedKeys], [
    'codex:today-1',
    'codex:stale-live',
    'gemini:yesterday-1',
    'claude:week-1',
  ])
  assert.equal(state.anchorKey, 'codex:today-1')

  // Shift+Click backward from anchor selects upward range
  state = toggleBatchSelection(new Set(['gemini:yesterday-1']), orderedKeys, 'claude:live-1', 'gemini:yesterday-1', true)
  assert.deepEqual([...state.selectedKeys].sort(), [
    'claude:live-1',
    'codex:stale-live',
    'codex:today-1',
    'gemini:yesterday-1',
  ])

  // Normal click on selected item toggles it off and moves anchor
  state = toggleBatchSelection(state.selectedKeys, orderedKeys, 'codex:today-1', state.anchorKey, false)
  assert.equal(state.selectedKeys.has('codex:today-1'), false)
  assert.equal(state.anchorKey, 'codex:today-1')

  // Select All selects every visible session
  const all = selectAllBatchKeys(orderedKeys)
  assert.equal(all.size, orderedKeys.length)
  assert.equal(all.has(sessionItemKey(SESSIONS[5])), true)

  // Pruning drops keys hidden by active filters
  const filteredKeys = ['claude:live-1', 'claude:week-1']
  const pruned = pruneBatchSelection(all, filteredKeys)
  assert.deepEqual([...pruned], filteredKeys)
}

console.log('test-p2-sidebar: all assertions passed')
