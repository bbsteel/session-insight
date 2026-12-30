import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  TERMINAL_CLICK_DRAG_THRESHOLD_PX,
  beginTerminalPointerPress,
  captureTerminalSelectionSnapshot,
  didTerminalSelectionChange,
  findNextStickyUserMessage,
  findPreviousStickyUserMessage,
  planStickyBarJump,
  recordTerminalPointerMove,
  recordTerminalSelectionMutation,
  resolveStickyUserBarTargets,
  serializeTerminalSelectionPosition,
  shouldSuppressTerminalClick,
} from '../.runtime/p0-terminal-test/terminalClickGuard.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function mockTermReader({ hasSelection = false, text = '', range = undefined } = {}) {
  return {
    hasSelection: () => hasSelection,
    getSelection: () => text,
    getSelectionPosition: () => range,
  }
}

// --- P0.1: Click-vs-drag disambiguation ---

assert.equal(TERMINAL_CLICK_DRAG_THRESHOLD_PX, 4)
assert.equal(serializeTerminalSelectionPosition(undefined), null)
assert.equal(
  serializeTerminalSelectionPosition({ start: { x: 2, y: 10 }, end: { x: 18, y: 10 } }),
  '2:10-18:10',
)

// 1. Stationary single-click (0px and <= 4px jitter) with no selection activates normally.
{
  const before = captureTerminalSelectionSnapshot(mockTermReader())
  const press = beginTerminalPointerPress(120, 240, before)
  assert.equal(
    shouldSuppressTerminalClick({
      press,
      clientX: 120,
      clientY: 240,
      selectionAfter: captureTerminalSelectionSnapshot(mockTermReader()),
    }),
    false,
    'exact stationary click must not be suppressed',
  )

  // Boundary: 3-4-5 right triangle with dx=2.4, dy=3.2 -> hypot = 4.0 <= 4
  const pressAtThreshold = beginTerminalPointerPress(100, 200, before)
  recordTerminalPointerMove(pressAtThreshold, 102.4, 203.2)
  assert.equal(
    shouldSuppressTerminalClick({
      press: pressAtThreshold,
      clientX: 102.4,
      clientY: 203.2,
      selectionAfter: captureTerminalSelectionSnapshot(mockTermReader()),
    }),
    false,
    'movement right at the 4px threshold without selection must still activate',
  )
}

// 2. Drag movement > 4px suppresses matcher activation even if selection is empty.
{
  const before = captureTerminalSelectionSnapshot(mockTermReader())
  const press = beginTerminalPointerPress(100, 200, before)
  recordTerminalPointerMove(press, 103, 203.1) // hypot(3, 3.1) = 4.31 > 4
  assert.equal(
    shouldSuppressTerminalClick({
      press,
      clientX: 103,
      clientY: 203.1,
      selectionAfter: captureTerminalSelectionSnapshot(mockTermReader()),
    }),
    true,
    'pointer travel > 4px must suppress click activation',
  )
}

// 3. Out-and-back drag (returns to starting pixel on mouseup) still suppresses via maxDistancePx.
{
  const before = captureTerminalSelectionSnapshot(mockTermReader())
  const press = beginTerminalPointerPress(100, 200, before)
  recordTerminalPointerMove(press, 145, 200)
  recordTerminalPointerMove(press, 100, 200)
  assert.equal(
    shouldSuppressTerminalClick({
      press,
      clientX: 100,
      clientY: 200,
      selectionAfter: captureTerminalSelectionSnapshot(mockTermReader()),
    }),
    true,
    'out-and-back drag exceeding 4px during move must suppress click activation',
  )
}

// 4. Micro-drag (<= 4px) that creates a non-empty terminal selection suppresses click.
{
  const before = captureTerminalSelectionSnapshot(mockTermReader())
  const press = beginTerminalPointerPress(100, 200, before)
  recordTerminalPointerMove(press, 103, 200)
  recordTerminalSelectionMutation(press)
  const after = captureTerminalSelectionSnapshot(
    mockTermReader({
      hasSelection: true,
      text: '▶',
      range: { start: { x: 0, y: 5 }, end: { x: 1, y: 5 } },
    }),
  )
  assert.equal(didTerminalSelectionChange(before, after), true)
  assert.equal(
    shouldSuppressTerminalClick({
      press,
      clientX: 103,
      clientY: 200,
      selectionAfter: after,
    }),
    true,
    'sub-threshold drag that selected text must suppress matcher click',
  )
}

// 5. Existing selection cleared on mousedown during a stationary click activates normally.
{
  const before = captureTerminalSelectionSnapshot(
    mockTermReader({
      hasSelection: true,
      text: 'previous selection',
      range: { start: { x: 0, y: 2 }, end: { x: 18, y: 2 } },
    }),
  )
  const press = beginTerminalPointerPress(150, 320, before)
  // xterm clears the old selection on mousedown, firing onSelectionChange
  recordTerminalSelectionMutation(press)
  const after = captureTerminalSelectionSnapshot(mockTermReader({ hasSelection: false }))
  assert.equal(
    shouldSuppressTerminalClick({
      press,
      clientX: 151,
      clientY: 320,
      selectionAfter: after,
    }),
    false,
    'clearing a prior selection via a stationary single-click on a fold/path must still activate',
  )
}

// 6. Shift-click or double-click word-select (0px travel) extending/changing selection suppresses click.
{
  const before = captureTerminalSelectionSnapshot(
    mockTermReader({
      hasSelection: true,
      text: 'foo',
      range: { start: { x: 2, y: 4 }, end: { x: 5, y: 4 } },
    }),
  )
  const press = beginTerminalPointerPress(150, 320, before)
  recordTerminalSelectionMutation(press)
  const after = captureTerminalSelectionSnapshot(
    mockTermReader({
      hasSelection: true,
      text: 'foo bar',
      range: { start: { x: 2, y: 4 }, end: { x: 9, y: 8 } },
    }),
  )
  assert.equal(
    shouldSuppressTerminalClick({
      press,
      clientX: 150,
      clientY: 320,
      selectionAfter: after,
    }),
    true,
    'stationary Shift-click/word-select that mutates a non-empty selection must suppress click',
  )
}

// 7. Re-selecting the exact same 1-cell range within <= 4px (clear + re-select) suppresses click.
{
  const sameRange = { start: { x: 4, y: 7 }, end: { x: 5, y: 7 } }
  const before = captureTerminalSelectionSnapshot(
    mockTermReader({ hasSelection: true, text: 'x', range: sameRange }),
  )
  const press = beginTerminalPointerPress(100, 200, before)
  recordTerminalSelectionMutation(press) // cleared on mousedown, re-selected on drag
  const after = captureTerminalSelectionSnapshot(
    mockTermReader({ hasSelection: true, text: 'x', range: sameRange }),
  )
  assert.equal(
    shouldSuppressTerminalClick({
      press,
      clientX: 102,
      clientY: 200,
      selectionAfter: after,
    }),
    true,
    'mutating selection back to the same non-empty range must suppress click',
  )
}

// 8. Synthetic/programmatic click without prior mousedown is not suppressed.
assert.equal(
  shouldSuppressTerminalClick({
    press: null,
    clientX: 0,
    clientY: 0,
    selectionAfter: captureTerminalSelectionSnapshot(
      mockTermReader({ hasSelection: true, text: 'search-hit' }),
    ),
  }),
  false,
)

// --- P0.4: Top & bottom sticky user-message navigation ---

const u1 = { key: 'u:1', seq: 1, lineStart: 5, text: 'First prompt' }
const u2 = { key: 'u:2', seq: 2, lineStart: 50, text: 'Second prompt' }
const u3 = { key: 'u:3', seq: 3, lineStart: 120, text: 'Third prompt' }
const ranges = [u1, u2, u3]

assert.equal(findPreviousStickyUserMessage(ranges, u1), null)
assert.equal(findPreviousStickyUserMessage(ranges, u2), u1)
assert.equal(findNextStickyUserMessage(ranges, u2), u3)
assert.equal(findNextStickyUserMessage(ranges, u3), null)

// 1. At top before scrolling past #1: both sticky bars hidden.
{
  const res = resolveStickyUserBarTargets({
    ranges,
    visibleSticky: null,
    viewportY: 0,
    jumpState: null,
  })
  assert.equal(res.topUser, null)
  assert.equal(res.nextUser, null)
  assert.equal(res.jumpState, null)
}

// 2. Scrolled past User Message #1 (reading Turn 1): top=#1, bottom=#2.
{
  const res = resolveStickyUserBarTargets({
    ranges,
    visibleSticky: u1,
    viewportY: 20,
    jumpState: null,
  })
  assert.equal(res.topUser, u1)
  assert.equal(res.nextUser, u2)
}

// 3. Scrolled past User Message #2 (reading Turn 2): top MUST show #2 (NOT #1!), bottom=#3.
{
  const res = resolveStickyUserBarTargets({
    ranges,
    visibleSticky: u2,
    viewportY: 70,
    jumpState: null,
  })
  assert.equal(res.topUser, u2, 'top sticky bar must display current enclosing turn prompt #2')
  assert.equal(res.nextUser, u3, 'bottom sticky bar must display next prompt #3')
}

// 4. Scrolled past User Message #3 (reading Turn 3, last turn): top=#3, bottom=null.
{
  const res = resolveStickyUserBarTargets({
    ranges,
    visibleSticky: u3,
    viewportY: 150,
    jumpState: null,
  })
  assert.equal(res.topUser, u3)
  assert.equal(res.nextUser, null)
}

// 5. Clicking top sticky bar repeatedly walks backward cleanly: #3 -> #2 -> #1 -> hidden.
{
  // Start reading Turn 3 (topUser = u3)
  let state = resolveStickyUserBarTargets({
    ranges,
    visibleSticky: u3,
    viewportY: 150,
    jumpState: null,
  })
  assert.equal(state.topUser, u3)

  // Click 1 on ↑: jumps to u3 (lands centered at viewportY = 105, where visibleSticky = u2)
  const click1 = planStickyBarJump(ranges, state.topUser)
  assert.equal(click1.jumpTarget, u3, 'first top-bar click jumps back to #3')
  assert.equal(click1.topUser, u2, 'after jumping to #3, top bar advances to #2')
  assert.equal(click1.nextUser, null)

  // Scroll settles at viewportY = 105
  const settled1 = resolveStickyUserBarTargets({
    ranges,
    visibleSticky: u2,
    viewportY: 105,
    jumpState: { anchor: click1.jumpTarget, viewportY: 105 },
  })
  assert.equal(settled1.topUser, u2)
  assert.equal(settled1.nextUser, null)

  // Click 2 on ↑: jumps to u2 (lands centered at viewportY = 35, where visibleSticky = u1)
  const click2 = planStickyBarJump(ranges, settled1.topUser)
  assert.equal(click2.jumpTarget, u2, 'second top-bar click walks backward to #2')
  assert.equal(click2.topUser, u1)
  assert.equal(click2.nextUser, u3)

  const settled2 = resolveStickyUserBarTargets({
    ranges,
    visibleSticky: u1,
    viewportY: 35,
    jumpState: { anchor: click2.jumpTarget, viewportY: 35 },
  })
  assert.equal(settled2.topUser, u1)
  assert.equal(settled2.nextUser, u3)

  // Click 3 on ↑: jumps to u1 (lands at viewportY = 0, where visibleSticky = null)
  const click3 = planStickyBarJump(ranges, settled2.topUser)
  assert.equal(click3.jumpTarget, u1, 'third top-bar click walks backward to #1')
  assert.equal(click3.topUser, null, 'top bar hides once #1 is centered')
  assert.equal(click3.nextUser, u2, 'bottom bar offers #2 for forward navigation')

  const settled3 = resolveStickyUserBarTargets({
    ranges,
    visibleSticky: null,
    viewportY: 0,
    jumpState: { anchor: click3.jumpTarget, viewportY: 0 },
  })
  assert.equal(settled3.topUser, null)
  assert.equal(settled3.nextUser, u2)

  // Now walk forward via ↓: #2 -> #3
  const nextClick1 = planStickyBarJump(ranges, settled3.nextUser)
  assert.equal(nextClick1.jumpTarget, u2)
  assert.equal(nextClick1.topUser, u1)
  assert.equal(nextClick1.nextUser, u3)

  const nextClick2 = planStickyBarJump(ranges, nextClick1.nextUser)
  assert.equal(nextClick2.jumpTarget, u3)
  assert.equal(nextClick2.topUser, u2)
  assert.equal(nextClick2.nextUser, null)
}

// 6. Closely-spaced prompts clamping to viewportY = 0 still step backward #3 -> #2 -> #1 without skipping.
{
  const clickTo2 = planStickyBarJump(ranges, u2)
  // Suppose u2 is at row 8 so centering clamps to viewportY = 0 (visibleSticky = null)
  const settledAtZeroFor2 = resolveStickyUserBarTargets({
    ranges,
    visibleSticky: null,
    viewportY: 0,
    jumpState: { anchor: clickTo2.jumpTarget, viewportY: 0 },
  })
  assert.equal(settledAtZeroFor2.topUser, u1, 'clamped jump to #2 must still offer #1 on ↑')

  // Manual scroll away from viewportY = 0 clears jumpState and resumes normal scroll tracking
  const afterManualScroll = resolveStickyUserBarTargets({
    ranges,
    visibleSticky: u2,
    viewportY: 60,
    jumpState: settledAtZeroFor2.jumpState,
  })
  assert.equal(afterManualScroll.jumpState, null)
  assert.equal(afterManualScroll.topUser, u2)
  assert.equal(afterManualScroll.nextUser, u3)
}

// --- P0.2: Theme-aware terminal hover tooltip contract in TerminalPanel.tsx ---
{
  const panelSource = fs.readFileSync(
    path.resolve(__dirname, '../src/components/TerminalPanel.tsx'),
    'utf8',
  )
  assert.ok(
    !panelSource.includes('rgba(30,30,46,0.96)') && !panelSource.includes('#cdd6f4'),
    'TerminalPanel tooltip must not hardcode dark Catppuccin colors',
  )
  for (const token of [
    'background:var(--bg-surface)',
    'color:var(--text-primary)',
    'border:1px solid var(--border-default)',
    'box-shadow:var(--elev-md)',
    'z-index:var(--z-tooltip,9999)',
  ]) {
    assert.ok(
      panelSource.includes(token),
      `TerminalPanel tooltip must use theme CSS token: ${token}`,
    )
  }
}

console.log('test-p0-terminal-interactions: all assertions passed')
