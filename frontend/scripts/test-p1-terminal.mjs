import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  STICKY_NEXT_BAR_RIGHT_CLEARANCE_PX,
  createTerminalPendingClickCoordinator,
  shouldShowBottomStickyNextBar,
} from '../.runtime/p1-terminal-test/terminalPendingClick.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

// --- P1.3 Deliverable 1: Zero-Drop Pending Click Coordinator ---

// 1. Immediate click while validity is undefined starts validation and activates on true.
{
  const coord = createTerminalPendingClickCoordinator()
  const entry = { id: 'path-a' }
  const deferred = createDeferred()
  let validateCalls = 0
  const settled = []
  const activated = []

  const clickPromise = coord.activateAfterValidation({
    entry,
    validate: () => {
      validateCalls++
      return deferred.promise
    },
    onSettled: ok => settled.push(ok),
    onActivate: () => activated.push('path-a'),
  })

  assert.equal(validateCalls, 1)
  assert.equal(coord.getValidity(entry), 'pending')
  assert.equal(coord.validationPromises.has(entry), true)
  assert.deepEqual(activated, [])

  deferred.resolve(true)
  const didActivate = await clickPromise

  assert.equal(didActivate, true)
  assert.deepEqual(settled, [true])
  assert.deepEqual(activated, ['path-a'])
  assert.equal(coord.getValidity(entry), true)
  assert.equal(coord.validationPromises.has(entry), false)
}

// 2. Hover starts validation ('pending') and immediate click deduplicates the same promise.
{
  const coord = createTerminalPendingClickCoordinator()
  const entry = { id: 'path-hover-then-click' }
  const deferred = createDeferred()
  let validateCalls = 0
  const settled = []
  const activated = []

  const hoverPromise = coord.ensureValidation(
    entry,
    () => {
      validateCalls++
      return deferred.promise
    },
    ok => settled.push(ok),
  )
  assert.equal(validateCalls, 1)
  assert.equal(coord.getValidity(entry), 'pending')
  assert.equal(coord.validationPromises.get(entry), hoverPromise)

  // User clicks immediately before hover validation resolves.
  const clickPromise = coord.activateAfterValidation({
    entry,
    validate: () => {
      validateCalls++
      return Promise.resolve(true)
    },
    onSettled: ok => settled.push(ok),
    onActivate: () => activated.push('clicked'),
  })
  assert.equal(validateCalls, 1, 'click must reuse in-flight hover validation promise without re-validating')

  deferred.resolve(true)
  const [hoverResult, clickResult] = await Promise.all([hoverPromise, clickPromise])

  assert.equal(hoverResult, true)
  assert.equal(clickResult, true)
  assert.deepEqual(settled, [true], 'onSettled fires exactly once for the deduplicated promise')
  assert.deepEqual(activated, ['clicked'])
  assert.equal(coord.getValidity(entry), true)
}

// 3. Rejected validation (false) and throwing/rejecting validate() never activate and cache false.
{
  const coord = createTerminalPendingClickCoordinator()
  const missingEntry = { id: 'missing-file' }
  const errorEntry = { id: 'network-error' }
  let missingValidateCalls = 0
  let errorValidateCalls = 0
  const settled = []
  const activated = []

  const missingDeferred = createDeferred()
  const p1 = coord.activateAfterValidation({
    entry: missingEntry,
    validate: () => {
      missingValidateCalls++
      return missingDeferred.promise
    },
    onSettled: ok => settled.push(['missing', ok]),
    onActivate: () => activated.push('missing'),
  })
  missingDeferred.resolve(false)
  assert.equal(await p1, false)
  assert.equal(coord.getValidity(missingEntry), false)
  assert.deepEqual(activated, [])
  assert.deepEqual(settled, [['missing', false]])

  // Re-clicking cached false must not call validate again.
  const p1Repeat = await coord.activateAfterValidation({
    entry: missingEntry,
    validate: () => {
      missingValidateCalls++
      return Promise.resolve(true)
    },
    onActivate: () => activated.push('missing-repeat'),
  })
  assert.equal(p1Repeat, false)
  assert.equal(missingValidateCalls, 1)

  const errDeferred = createDeferred()
  const p2 = coord.activateAfterValidation({
    entry: errorEntry,
    validate: () => {
      errorValidateCalls++
      return errDeferred.promise
    },
    onSettled: ok => settled.push(['error', ok]),
    onActivate: () => activated.push('error'),
  })
  errDeferred.reject(new Error('stat failed'))
  assert.equal(await p2, false)
  assert.equal(errorValidateCalls, 1)
  assert.equal(coord.getValidity(errorEntry), false)
  assert.deepEqual(activated, [])
  assert.deepEqual(settled, [['missing', false], ['error', false]])

  const syncThrowEntry = { id: 'sync-throw' }
  const p3 = await coord.activateAfterValidation({
    entry: syncThrowEntry,
    validate: () => {
      throw new Error('sync boom')
    },
    onSettled: ok => settled.push(['sync-throw', ok]),
    onActivate: () => activated.push('sync-throw'),
  })
  assert.equal(p3, false)
  assert.equal(coord.getValidity(syncThrowEntry), false)
  assert.deepEqual(activated, [])
  assert.deepEqual(settled, [['missing', false], ['error', false], ['sync-throw', false]])
}

// 4. Concurrent clicks (A then B): only the latest click (B) activates regardless of resolution order.
{
  // 4a: A resolves first, B resolves second -> A is stale, B activates.
  const coord = createTerminalPendingClickCoordinator()
  const entryA = { id: 'A' }
  const entryB = { id: 'B' }
  const defA = createDeferred()
  const defB = createDeferred()
  const activated = []

  const pA = coord.activateAfterValidation({
    entry: entryA,
    validate: () => defA.promise,
    onActivate: () => activated.push('A'),
  })
  const pB = coord.activateAfterValidation({
    entry: entryB,
    validate: () => defB.promise,
    onActivate: () => activated.push('B'),
  })

  defA.resolve(true)
  assert.equal(await pA, false, 'stale click A must not activate once click B supersedes it')
  assert.equal(coord.getValidity(entryA), true, 'A validation result is still cached for future instant clicks')
  assert.deepEqual(activated, [])

  defB.resolve(true)
  assert.equal(await pB, true, 'latest click B must activate when confirmed')
  assert.deepEqual(activated, ['B'])
}

{
  // 4b: B resolves first, A resolves second -> B activates, late A is ignored.
  const coord = createTerminalPendingClickCoordinator()
  const entryA = { id: 'A' }
  const entryB = { id: 'B' }
  const defA = createDeferred()
  const defB = createDeferred()
  const activated = []

  const pA = coord.activateAfterValidation({
    entry: entryA,
    validate: () => defA.promise,
    onActivate: () => activated.push('A'),
  })
  const pB = coord.activateAfterValidation({
    entry: entryB,
    validate: () => defB.promise,
    onActivate: () => activated.push('B'),
  })

  defB.resolve(true)
  assert.equal(await pB, true)
  assert.deepEqual(activated, ['B'])

  defA.resolve(true)
  assert.equal(await pA, false)
  assert.deepEqual(activated, ['B'])
}

{
  // 4c: Clicking the same pending entry twice deduplicates validation and activates ONCE (latest metadata).
  const coord = createTerminalPendingClickCoordinator()
  const entry = { id: 'same' }
  const def = createDeferred()
  let validateCalls = 0
  const activated = []

  const firstClick = coord.activateAfterValidation({
    entry,
    validate: () => {
      validateCalls++
      return def.promise
    },
    onActivate: () => activated.push('first'),
  })
  const secondClick = coord.activateAfterValidation({
    entry,
    validate: () => {
      validateCalls++
      return def.promise
    },
    onActivate: () => activated.push('second'),
  })

  assert.equal(validateCalls, 1)
  def.resolve(true)
  assert.deepEqual(await Promise.all([firstClick, secondClick]), [false, true])
  assert.deepEqual(activated, ['second'])
}

// 5. Staleness invalidation: scroll, buffer rewrite / session switch (clearValidationCache), and dispose.
{
  // 5a: Scroll invalidates pending click but keeps validation cache intact.
  const coord = createTerminalPendingClickCoordinator()
  const entry = { id: 'scroll-stale' }
  const def = createDeferred()
  const activated = []

  const clickPromise = coord.activateAfterValidation({
    entry,
    validate: () => def.promise,
    onActivate: () => activated.push('scroll-stale'),
  })
  coord.invalidatePendingClick()
  def.resolve(true)

  assert.equal(await clickPromise, false)
  assert.deepEqual(activated, [])
  assert.equal(coord.getValidity(entry), true)
}

{
  // 5b: Buffer scan / session switch clears both maps and prevents stale settlement & activation.
  const coord = createTerminalPendingClickCoordinator()
  const entry = { id: 'rewrite-stale' }
  const def = createDeferred()
  const settled = []
  const activated = []

  const clickPromise = coord.activateAfterValidation({
    entry,
    validate: () => def.promise,
    onSettled: ok => settled.push(ok),
    onActivate: () => activated.push('rewrite-stale'),
  })
  assert.equal(coord.validityMap.size, 1)
  assert.equal(coord.validationPromises.size, 1)

  coord.clearValidationCache()
  assert.equal(coord.validityMap.size, 0)
  assert.equal(coord.validationPromises.size, 0)

  def.resolve(true)
  assert.equal(await clickPromise, false)
  assert.deepEqual(settled, [], 'stale validation from prior buffer must not trigger onSettled')
  assert.deepEqual(activated, [], 'stale pending click from prior buffer must not activate')
  assert.equal(coord.validityMap.size, 0, 'stale resolution must not repopulate cleared cache')
}

{
  // 5c: Dispose cancels in-flight clicks and rejects all subsequent validations/activations.
  const coord = createTerminalPendingClickCoordinator()
  const entry = { id: 'dispose-stale' }
  const def = createDeferred()
  const settled = []
  const activated = []

  const clickPromise = coord.activateAfterValidation({
    entry,
    validate: () => def.promise,
    onSettled: ok => settled.push(ok),
    onActivate: () => activated.push('dispose-stale'),
  })
  coord.dispose()
  def.resolve(true)

  assert.equal(coord.isDisposed(), true)
  assert.equal(await clickPromise, false)
  assert.deepEqual(settled, [])
  assert.deepEqual(activated, [])

  let postDisposeCalls = 0
  const afterDispose = await coord.activateAfterValidation({
    entry: { id: 'after-dispose' },
    validate: () => {
      postDisposeCalls++
      return Promise.resolve(true)
    },
    onActivate: () => activated.push('after-dispose'),
  })
  assert.equal(afterDispose, false)
  assert.equal(postDisposeCalls, 0)
}

// --- P1.3 Deliverable 2: Bottom Sticky Next-User Bar Visibility & Clearance ---

assert.ok(
  STICKY_NEXT_BAR_RIGHT_CLEARANCE_PX >= 120,
  `sticky next bar clearance (${STICKY_NEXT_BAR_RIGHT_CLEARANCE_PX}px) must clear follow-fab`,
)

// No next user message -> hidden.
assert.equal(
  shouldShowBottomStickyNextBar({
    hasNextUser: false,
    viewportY: 10,
    baseY: 100,
    rows: 24,
    progressMarkerLine: null,
  }),
  false,
)

// Mid-history scroll above bottom with no visible progress row -> visible.
assert.equal(
  shouldShowBottomStickyNextBar({
    hasNextUser: true,
    viewportY: 10,
    baseY: 100,
    rows: 24,
    progressMarkerLine: null,
  }),
  true,
)

// Already at bottom (viewportY === baseY or viewportY > baseY) -> hidden.
assert.equal(
  shouldShowBottomStickyNextBar({
    hasNextUser: true,
    viewportY: 100,
    baseY: 100,
    rows: 24,
    progressMarkerLine: null,
  }),
  false,
  'must hide bottom sticky bar when viewport is at bottom',
)
assert.equal(
  shouldShowBottomStickyNextBar({
    hasNextUser: true,
    viewportY: 105,
    baseY: 100,
    rows: 24,
    progressMarkerLine: null,
  }),
  false,
)
assert.equal(
  shouldShowBottomStickyNextBar({
    hasNextUser: true,
    viewportY: 0,
    baseY: 0,
    rows: 24,
    progressMarkerLine: null,
  }),
  false,
  'must hide bottom sticky bar when entire buffer fits in one viewport',
)

// Live progress row inside [viewportY, viewportY + rows - 1] -> hidden.
assert.equal(
  shouldShowBottomStickyNextBar({
    hasNextUser: true,
    viewportY: 50,
    baseY: 100,
    rows: 24,
    progressMarkerLine: 50,
  }),
  false,
  'must hide when live progress row is at top visible row',
)
assert.equal(
  shouldShowBottomStickyNextBar({
    hasNextUser: true,
    viewportY: 50,
    baseY: 100,
    rows: 24,
    progressMarkerLine: 62,
  }),
  false,
  'must hide when live progress row is in middle of viewport',
)
assert.equal(
  shouldShowBottomStickyNextBar({
    hasNextUser: true,
    viewportY: 50,
    baseY: 100,
    rows: 24,
    progressMarkerLine: 73,
  }),
  false,
  'must hide when live progress row is at last visible row (viewportY + rows - 1)',
)

// Live progress row outside [viewportY, viewportY + rows - 1] while above bottom -> visible.
assert.equal(
  shouldShowBottomStickyNextBar({
    hasNextUser: true,
    viewportY: 50,
    baseY: 100,
    rows: 24,
    progressMarkerLine: 74,
  }),
  true,
  'may show when live progress row is strictly below viewport',
)
assert.equal(
  shouldShowBottomStickyNextBar({
    hasNextUser: true,
    viewportY: 50,
    baseY: 100,
    rows: 24,
    progressMarkerLine: 49,
  }),
  true,
  'may show when live progress row is strictly above viewport',
)

// --- Static wiring checks in TerminalPanel.tsx ---
{
  const panelSource = fs.readFileSync(
    path.resolve(__dirname, '../src/components/TerminalPanel.tsx'),
    'utf8',
  )
  assert.ok(
    panelSource.includes('interactionValidationPromises'),
    'TerminalPanel must track deduplicated validation promises',
  )
  assert.ok(
    panelSource.includes('createTerminalPendingClickCoordinator'),
    'TerminalPanel must wire createTerminalPendingClickCoordinator',
  )
  assert.ok(
    panelSource.includes('shouldShowBottomStickyNextBar'),
    'TerminalPanel must gate stickyNextBarEl via shouldShowBottomStickyNextBar',
  )
  assert.ok(
    panelSource.includes('STICKY_NEXT_BAR_RIGHT_CLEARANCE_PX'),
    'TerminalPanel must reserve right-edge clearance on stickyNextBarEl for follow-fab',
  )
  const stickyNextBlockStart = panelSource.indexOf("stickyNextBarEl.className = 'si-sticky-user-msg si-sticky-next-user-msg'")
  assert.ok(stickyNextBlockStart !== -1, 'stickyNextBarEl declaration must exist')
  const stickyNextBlock = panelSource.slice(stickyNextBlockStart, stickyNextBlockStart + 600)
  assert.ok(
    !stickyNextBlock.includes("'right:0'"),
    'stickyNextBarEl must not span full right:0 across follow-fab',
  )
}

console.log('test-p1-terminal: all assertions passed')
