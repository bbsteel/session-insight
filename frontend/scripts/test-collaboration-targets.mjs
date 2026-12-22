/**
 * Durable logic tests: sub-session target links
 * (src/collaboration/targetLinks.ts).
 *
 * Asserts that `target:` tokens printed in Codex collaboration tool boxes
 * resolve to backing child sessions (and `/root` only when a root session is
 * navigable), and that unresolved tokens never become clickable matches.
 */

import assert from 'node:assert/strict'
const core = new URL('../.runtime/collaboration-targets-test/src/collaboration/', import.meta.url).href
const {
  buildTargetDirectory,
  findTargetTokenMatches,
  normalizeTargetToken,
  resolveTargetToken,
} = await import(`${core}targetLinks.js`)
const { rootInvocationID } = await import(`${core}normalizeTimelineModel.js`)

const rootId = rootInvocationID('codex', 'root-session')

const baseInvocation = {
  id: '',
  display_name: '',
  agent_type: 'codex',
  status: 'unknown',
  time_precision: { state: 'exact' },
  content_precision: { state: 'exact' },
  source_identity: { kind: 'test', native_id: 'x' },
}

const graph = {
  root_agent_type: 'codex',
  root_session_id: 'root-session',
  revision: 1,
  completeness: { state: 'exact' },
  invocations: [
    { ...baseInvocation, id: rootId, display_name: 'codex main agent', source_identity: { kind: 'root_session', native_id: 'root-session' } },
    {
      ...baseInvocation,
      id: 'codex:root-session:child:1',
      display_name: 'tags_second',
      role_label: 'tags_second',
      backing_session: { agent_type: 'codex', session_id: 'child-session-1' },
    },
    {
      ...baseInvocation,
      id: 'codex:root-session:child:2',
      display_name: 'embedded_only',
      role_label: 'embedded_only',
    },
  ],
  delegations: [],
}

// --- Token normalisation ------------------------------------------------------

assert.equal(normalizeTargetToken('/root'), 'root')
assert.equal(normalizeTargetToken('/root/tags_second'), 'tags_second')
assert.equal(normalizeTargetToken(' tags_second '), 'tags_second')

// --- Directory + resolution ---------------------------------------------------

const rootView = buildTargetDirectory(graph, { includeRoot: false })
const childView = buildTargetDirectory(graph, { includeRoot: true })
const empty = buildTargetDirectory(null, { includeRoot: false })

assert.deepEqual(resolveTargetToken(rootView, 'tags_second'), {
  kind: 'child',
  sessionId: 'child-session-1',
  agentType: 'codex',
  label: 'tags_second',
})
assert.deepEqual(resolveTargetToken(rootView, '/root/tags_second'), {
  kind: 'child',
  sessionId: 'child-session-1',
  agentType: 'codex',
  label: 'tags_second',
})
assert.equal(resolveTargetToken(rootView, '/root'), null, '/root is not navigable in the root view')
assert.deepEqual(resolveTargetToken(childView, '/root'), { kind: 'root' })
assert.equal(resolveTargetToken(rootView, 'embedded_only'), null, 'invocation without backing_session is not a link')
assert.equal(resolveTargetToken(empty, 'tags_second'), null)

// --- Row scanning -------------------------------------------------------------

const headerRow = '▼ Tool: send_message · message: [encrypted content] · target: tags_second · 176ms'
const headerMatches = findTargetTokenMatches(headerRow, rootView)
assert.equal(headerMatches.length, 1)
assert.equal(headerMatches[0].token, 'tags_second')
assert.equal(headerRow.slice(headerMatches[0].start, headerMatches[0].end), 'tags_second')

const bodyRow = '║  target: tags_second                                        '
const bodyMatches = findTargetTokenMatches(bodyRow, rootView)
assert.equal(bodyMatches.length, 1)
assert.equal(bodyRow.slice(bodyMatches[0].start, bodyMatches[0].end), 'tags_second')

assert.deepEqual(findTargetTokenMatches('target: unknown_child', rootView), [])
assert.deepEqual(findTargetTokenMatches('no target field on this row', rootView), [])
assert.deepEqual(findTargetTokenMatches('target: /root', rootView), [], '/root stays inert in the root view')
const rootRowMatches = findTargetTokenMatches('  target: /root', childView)
assert.equal(rootRowMatches.length, 1)
assert.deepEqual(rootRowMatches[0].resolution, { kind: 'root' })

console.log('collaboration target links passed')
