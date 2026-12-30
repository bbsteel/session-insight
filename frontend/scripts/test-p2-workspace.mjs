/**
 * Durable headless unit tests for Phase P2.2 (Unified Command Palette),
 * Phase P2.4 (Side-by-Side Split Session View), and P2.1 ReplayView docked inset.
 *
 * Covers:
 * 1. commandPaletteModel.ts: fuzzy scoring, multi-token search, grouping,
 *    keyboard navigation (ArrowDown/ArrowUp/Home/End + disabled skipping),
 *    and Ctrl+Shift+P / Cmd+Shift+P hotkey detection.
 * 2. splitWorkspaceState.ts: ratio clamping & localStorage persistence,
 *    pointer ratio calculation, ?split=<agent>:<id> encoding/parsing (with
 *    colons, slashes, spaces, and malformed input), and open/swap/promote math.
 * 3. sessionLink.ts: backwards-compatible split URL hash routing (F5 reload,
 *    Browser Back/Forward, swap, promote, close, delete primary/split) and
 *    rightNavPanelInset docked (navPinned=true -> 0) vs floating mode.
 * 4. Source-level wiring invariants across App.tsx, ReplayView.tsx,
 *    GlobalSearch.tsx, and CommandPalette.tsx.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  commandPaletteShortcut,
  filterAndGroupCommands,
  fuzzyScoreText,
  isCommandPaletteHotkey,
  nextCommandIndex,
  scoreCommandItem,
} from '../.runtime/p2-workspace-test/commandPaletteModel.js'
import {
  SPLIT_RATIO_DEFAULT,
  SPLIT_RATIO_MAX,
  SPLIT_RATIO_MIN,
  SPLIT_RATIO_STORAGE_KEY,
  buildSplitSessionHash,
  clampSplitRatio,
  computeCompactToolbarLayout,
  computeSplitRatioFromPointer,
  formatSplitParam,
  openSplitPair,
  paneOwnsShortcutTarget,
  parseSplitFromQueryString,
  parseSplitParam,
  parseSplitSessionHash,
  promoteSplitToPrimary,
  readSplitRatio,
  swapSplitPair,
  writeSplitRatio,
} from '../.runtime/p2-workspace-test/splitWorkspaceState.js'
import {
  createInitialRouteState,
  parseSessionRoute,
  rightNavPanelInset,
  sessionHash,
  transitionCloseSplitSession,
  transitionLocationHashChange,
  transitionOpenSplitSession,
  transitionPromoteSplitSession,
  transitionSelectSession,
  transitionSessionDeleted,
  transitionSwapSplitSessions,
} from '../.runtime/p2-workspace-test/sessionLink.js'

const frontendRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// --- 1. Command Palette model: hotkeys, fuzzy matching, grouping, navigation ---
{
  assert.equal(commandPaletteShortcut(true), '⌘⇧P')
  assert.equal(commandPaletteShortcut(false), 'Ctrl+Shift+P')

  assert.equal(isCommandPaletteHotkey({ key: 'P', ctrlKey: true, metaKey: false, shiftKey: true, altKey: false }), true)
  assert.equal(isCommandPaletteHotkey({ key: 'p', ctrlKey: false, metaKey: true, shiftKey: true, altKey: false }), true)
  assert.equal(isCommandPaletteHotkey({ key: 'p', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false }), false)
  assert.equal(isCommandPaletteHotkey({ key: 'P', ctrlKey: true, metaKey: false, shiftKey: true, altKey: true }), false)
  assert.equal(isCommandPaletteHotkey({ key: 'P', ctrlKey: true, metaKey: false, shiftKey: true, altKey: false, repeat: true }), false)
  assert.equal(isCommandPaletteHotkey({ key: 'P', ctrlKey: true, metaKey: false, shiftKey: true, altKey: false, isComposing: true }), false)

  // Fuzzy scoring hierarchy: exact > prefix > word-boundary substring > subsequence
  const exact = fuzzyScoreText('Split View', 'split view')
  const prefix = fuzzyScoreText('Split View', 'split')
  const boundary = fuzzyScoreText('Close Split View', 'split')
  const subseq = fuzzyScoreText('Toggle Sidebar', 'tgsb')
  assert.ok(exact !== null && prefix !== null && boundary !== null && subseq !== null)
  assert.ok(exact > prefix, 'Exact match should outrank prefix')
  assert.ok(prefix > boundary, 'Prefix should outrank mid-string word boundary')
  assert.ok(boundary > subseq, 'Substring should outrank sparse subsequence')
  assert.equal(fuzzyScoreText('Toggle Sidebar', 'xyz'), null)

  const noop = () => {}
  const sampleItems = [
    { id: 'w-sidebar', group: 'workspace', label: 'Toggle session list sidebar', keywords: ['sidebar', 'list'], shortcut: 'Ctrl+B', onSelect: noop },
    { id: 'w-theme', group: 'workspace', label: 'Toggle Light / Dark theme', keywords: ['theme', 'dark'], onSelect: noop },
    { id: 's-find', group: 'session', label: 'Find in session terminal', keywords: ['search'], shortcut: 'Ctrl+F', onSelect: noop },
    { id: 's-copy-id', group: 'session', label: 'Copy current session ID', keywords: ['copy', 'resume'], onSelect: noop },
    { id: 'sp-swap', group: 'split', label: 'Swap left & right split panes', keywords: ['split', 'swap'], onSelect: noop },
    { id: 'sp-close', group: 'split', label: 'Close Split View', keywords: ['split', 'exit'], onSelect: noop },
  ]

  // Empty query preserves group order: session -> split -> workspace
  const all = filterAndGroupCommands(sampleItems, '')
  assert.deepEqual(all.groups.map(g => g.id), ['session', 'split', 'workspace'])
  assert.equal(all.flatItems.length, sampleItems.length)

  // Multi-token query matches across label + keywords and omits empty groups
  const splitSwap = filterAndGroupCommands(sampleItems, 'swap split')
  assert.deepEqual(splitSwap.groups.map(g => g.id), ['split'])
  assert.deepEqual(splitSwap.flatItems.map(i => i.id), ['sp-swap'])

  // Subsequence match works on label
  const copyMatch = filterAndGroupCommands(sampleItems, 'ccsi')
  assert.ok(copyMatch.flatItems.some(i => i.id === 's-copy-id'))

  // Shortcut match works
  assert.ok(scoreCommandItem(sampleItems[0], 'ctrl+b') !== null)

  // Non-matching query produces empty groups + flatItems
  const empty = filterAndGroupCommands(sampleItems, 'zzzzzz-nonexistent')
  assert.equal(empty.groups.length, 0)
  assert.equal(empty.flatItems.length, 0)

  // Keyboard navigation wraps and skips disabled items
  const navItems = [
    { disabled: true },
    { disabled: false },
    { disabled: true },
    { disabled: false },
    { disabled: false },
  ]
  assert.equal(nextCommandIndex(navItems, -1, 'ArrowDown'), 1)
  assert.equal(nextCommandIndex(navItems, -1, 'ArrowUp'), 4)
  assert.equal(nextCommandIndex(navItems, 1, 'ArrowDown'), 3)
  assert.equal(nextCommandIndex(navItems, 4, 'ArrowDown'), 1)
  assert.equal(nextCommandIndex(navItems, 1, 'ArrowUp'), 4)
  assert.equal(nextCommandIndex(navItems, 3, 'Home'), 1)
  assert.equal(nextCommandIndex(navItems, 1, 'End'), 4)
  assert.equal(nextCommandIndex([], -1, 'ArrowDown'), -1)
  assert.equal(nextCommandIndex([{ disabled: true }], 0, 'Home'), -1)
}

// --- 2. Split workspace state: ratio clamping, storage, hash encoding, swap/promote ---
{
  assert.equal(SPLIT_RATIO_DEFAULT, 0.5)
  assert.equal(SPLIT_RATIO_MIN, 0.25)
  assert.equal(SPLIT_RATIO_MAX, 0.75)

  assert.equal(clampSplitRatio(0.1), 0.25)
  assert.equal(clampSplitRatio(0.95), 0.75)
  assert.equal(clampSplitRatio(0.6), 0.6)
  assert.equal(clampSplitRatio(Number.NaN), 0.5)
  assert.equal(clampSplitRatio(Number.POSITIVE_INFINITY), 0.5)

  // Mock storage persistence
  const store = new Map()
  const mockStorage = {
    getItem: k => store.get(k) ?? null,
    setItem: (k, v) => { store.set(k, v) },
  }
  assert.equal(readSplitRatio(mockStorage), 0.5)
  assert.equal(writeSplitRatio(0.62, mockStorage), 0.62)
  assert.equal(store.get(SPLIT_RATIO_STORAGE_KEY), '0.6200')
  assert.equal(readSplitRatio(mockStorage), 0.62)
  store.set(SPLIT_RATIO_STORAGE_KEY, '0.99')
  assert.equal(readSplitRatio(mockStorage), 0.75)
  store.set(SPLIT_RATIO_STORAGE_KEY, 'not-a-number')
  assert.equal(readSplitRatio(mockStorage), 0.5)

  // Throwing storage degrades safely
  const brokenStorage = {
    getItem: () => { throw new Error('denied') },
    setItem: () => { throw new Error('denied') },
  }
  assert.equal(readSplitRatio(brokenStorage), 0.5)
  assert.equal(writeSplitRatio(0.4, brokenStorage), 0.4)

  // Pointer calculation clamps properly
  assert.equal(computeSplitRatioFromPointer(100, 100, 1000), 0.25)
  assert.equal(computeSplitRatioFromPointer(600, 100, 1000), 0.5)
  assert.equal(computeSplitRatioFromPointer(1200, 100, 1000), 0.75)
  assert.equal(computeSplitRatioFromPointer(500, 0, 0), 0.5)

  // Split parameter encoding/decoding with special characters (colons, slashes, spaces, %)
  const encoded = formatSplitParam({ agentType: 'my:agent', id: 'dir/sess %2:x' })
  assert.equal(encoded, 'my%3Aagent:dir%2Fsess%20%252%3Ax')
  assert.deepEqual(parseSplitParam(encoded), { agentType: 'my:agent', id: 'dir/sess %2:x' })
  assert.deepEqual(parseSplitFromQueryString(`foo=1&split=${encoded}&bar=2`), { agentType: 'my:agent', id: 'dir/sess %2:x' })
  assert.equal(parseSplitParam('bad-no-colon'), null)
  assert.equal(parseSplitParam('a:b:c'), null)
  assert.equal(parseSplitParam(':missing-agent'), null)
  assert.equal(parseSplitParam('missing-id:'), null)
  assert.equal(parseSplitParam('grok:%ZZ'), null)

  // Hash building/parsing round-trip
  const hashNoSplit = buildSplitSessionHash({ agentType: 'codex', id: 'a1' })
  assert.equal(hashNoSplit, '#/session/codex/a1')
  assert.deepEqual(parseSplitSessionHash(hashNoSplit), {
    primary: { agentType: 'codex', id: 'a1' },
    split: null,
  })

  const hashWithSplit = buildSplitSessionHash(
    { agentType: 'codex', id: 'a1' },
    { agentType: 'claude', id: 'b2' },
  )
  assert.equal(hashWithSplit, '#/session/codex/a1?split=claude:b2')
  assert.deepEqual(parseSplitSessionHash(hashWithSplit), {
    primary: { agentType: 'codex', id: 'a1' },
    split: { agentType: 'claude', id: 'b2' },
  })

  // Self-split is suppressed cleanly
  assert.equal(
    buildSplitSessionHash({ agentType: 'codex', id: 'a1' }, { agentType: 'codex', id: 'a1' }),
    '#/session/codex/a1',
  )
  assert.deepEqual(
    parseSplitSessionHash('#/session/codex/a1?split=codex:a1'),
    { primary: { agentType: 'codex', id: 'a1' }, split: null },
  )

  // Open / swap / promote pure helpers
  assert.deepEqual(
    openSplitPair(null, { agentType: 'codex', id: 'a1' }),
    { primary: { agentType: 'codex', id: 'a1' }, split: null },
  )
  assert.deepEqual(
    openSplitPair({ agentType: 'codex', id: 'a1' }, { agentType: 'codex', id: 'a1' }),
    { primary: { agentType: 'codex', id: 'a1' }, split: null },
  )
  assert.deepEqual(
    openSplitPair({ agentType: 'codex', id: 'a1' }, { agentType: 'claude', id: 'b2' }),
    { primary: { agentType: 'codex', id: 'a1' }, split: { agentType: 'claude', id: 'b2' } },
  )
  assert.deepEqual(
    swapSplitPair({ agentType: 'codex', id: 'a1' }, { agentType: 'claude', id: 'b2' }),
    { primary: { agentType: 'claude', id: 'b2' }, split: { agentType: 'codex', id: 'a1' } },
  )
  assert.deepEqual(
    promoteSplitToPrimary({ agentType: 'codex', id: 'a1' }, { agentType: 'claude', id: 'b2' }),
    { primary: { agentType: 'claude', id: 'b2' }, split: null },
  )

  // Compact toolbar progressive disclosure for narrow split panes
  const fullWide = computeCompactToolbarLayout(1180, false)
  assert.equal(fullWide.showMetaSummaryInline, true)
  assert.equal(fullWide.showNavPanelsInline, true)
  assert.equal(fullWide.showAssistantInline, true)
  assert.equal(fullWide.showResumeInline, true)
  assert.equal(fullWide.showFindInline, true)
  assert.equal(fullWide.showViewSwitchInline, true)

  // 50/50 split (~580px): hides wide nav buttons/resume/assistant into overflow menu
  const splitHalf = computeCompactToolbarLayout(580, true)
  assert.equal(splitHalf.showViewSwitchInline, true)
  assert.equal(splitHalf.showFindInline, true)
  assert.equal(splitHalf.showNavPanelsInline, false)
  assert.equal(splitHalf.showResumeInline, false)
  assert.equal(splitHalf.showAssistantInline, false)
  assert.equal(splitHalf.showMetaSummaryInline, false)

  // Resized 35/65 narrow left pane (~410px): hides Find too, keeps [Terminal|Analytics] + More
  const splitNarrow = computeCompactToolbarLayout(410, true)
  assert.equal(splitNarrow.showViewSwitchInline, true)
  assert.equal(splitNarrow.showFindInline, false)
  assert.equal(splitNarrow.showNavPanelsInline, false)
  assert.equal(splitNarrow.allowRecordStatusInline, false)

  // Extreme 25% split (~295px): moves View Switch into overflow menu too
  const splitUltraNarrow = computeCompactToolbarLayout(295, true)
  assert.equal(splitUltraNarrow.showViewSwitchInline, false)
  assert.equal(splitUltraNarrow.showFindInline, false)

  // Initial null width in split mode defaults safely to compact (no 1-frame collision)
  const splitInitial = computeCompactToolbarLayout(null, true)
  assert.equal(splitInitial.showNavPanelsInline, false)
  assert.equal(splitInitial.showResumeInline, false)

  // Pane shortcut ownership (Ctrl+F & Ctrl+C in Split View)
  assert.equal(
    paneOwnsShortcutTarget({ isSecondaryPane: false, targetInPane: true, targetInSecondaryPane: false }),
    true,
    'primary pane owns shortcuts targeting primary pane',
  )
  assert.equal(
    paneOwnsShortcutTarget({ isSecondaryPane: false, targetInPane: false, targetInSecondaryPane: true }),
    false,
    'primary pane yields shortcuts targeting secondary split pane',
  )
  assert.equal(
    paneOwnsShortcutTarget({ isSecondaryPane: true, targetInPane: true, targetInSecondaryPane: true }),
    true,
    'secondary pane owns shortcuts targeting inside itself',
  )
  assert.equal(
    paneOwnsShortcutTarget({ isSecondaryPane: true, targetInPane: false, targetInSecondaryPane: false }),
    false,
    'secondary pane ignores shortcuts outside itself',
  )
}

// --- 3. sessionLink.ts split route transitions + P2.1 docked inset ---
{
  // Backwards compatibility: no split param -> exact { agentType, id } with no split key
  const plainRoute = parseSessionRoute('#/session/codex/s1')
  assert.deepEqual(plainRoute, { agentType: 'codex', id: 's1' })
  assert.equal(Object.prototype.hasOwnProperty.call(plainRoute, 'split'), false)

  // Split param parsed & preserved on F5 reload (createInitialRouteState)
  const splitHash = sessionHash('codex', 's1', { agentType: 'claude', id: 's2' })
  assert.equal(splitHash, '#/session/codex/s1?split=claude:s2')
  assert.deepEqual(parseSessionRoute(splitHash), {
    agentType: 'codex',
    id: 's1',
    split: { agentType: 'claude', id: 's2' },
  })
  const reloaded = createInitialRouteState(splitHash)
  assert.equal(reloaded.selectedId, 's1')
  assert.equal(reloaded.selectedAgentType, 'codex')
  assert.deepEqual(reloaded.splitSession, { agentType: 'claude', id: 's2' })

  // Opening split when no primary is open -> promotes directly to primary
  let state = createInitialRouteState('')
  let t = transitionOpenSplitSession(state, state.hash, { agentType: 'codex', id: 's1' })
  state = t.state
  assert.equal(state.selectedId, 's1')
  assert.equal(state.splitSession, null)
  assert.equal(state.hash, '#/session/codex/s1')
  assert.equal(t.historyAction.kind, 'push')

  // Opening split with another session -> keeps primary left, opens split right
  t = transitionOpenSplitSession(state, state.hash, { agentType: 'claude', id: 's2' })
  state = t.state
  assert.equal(state.selectedId, 's1')
  assert.deepEqual(state.splitSession, { agentType: 'claude', id: 's2' })
  assert.equal(state.hash, '#/session/codex/s1?split=claude:s2')
  assert.equal(t.historyAction.kind, 'push')

  // Swap left/right
  t = transitionSwapSplitSessions(state, state.hash)
  state = t.state
  assert.equal(state.selectedId, 's2')
  assert.equal(state.selectedAgentType, 'claude')
  assert.deepEqual(state.splitSession, { agentType: 'codex', id: 's1' })
  assert.equal(state.hash, '#/session/claude/s2?split=codex:s1')

  // Browser Back restores previous split orientation
  const backed = transitionLocationHashChange(state, '#/session/codex/s1?split=claude:s2')
  assert.equal(backed.selectedId, 's1')
  assert.deepEqual(backed.splitSession, { agentType: 'claude', id: 's2' })

  // Promote right pane to main
  t = transitionPromoteSplitSession(backed, backed.hash)
  assert.equal(t.state.selectedId, 's2')
  assert.equal(t.state.selectedAgentType, 'claude')
  assert.equal(t.state.splitSession, null)
  assert.equal(t.state.hash, '#/session/claude/s2')

  // Close split pane
  t = transitionCloseSplitSession(backed, backed.hash)
  assert.equal(t.state.selectedId, 's1')
  assert.equal(t.state.splitSession, null)
  assert.equal(t.state.hash, '#/session/codex/s1')

  // Selecting a new primary session while split is open keeps split (unless identical)
  t = transitionSelectSession(backed, backed.hash, { id: 's3', agentType: 'grok' })
  assert.equal(t.state.selectedId, 's3')
  assert.deepEqual(t.state.splitSession, { agentType: 'claude', id: 's2' })
  assert.equal(t.state.hash, '#/session/grok/s3?split=claude:s2')

  // Deleting split session closes split and keeps primary
  t = transitionSessionDeleted(backed, backed.hash, { id: 's2', agentType: 'claude' })
  assert.equal(t.state.selectedId, 's1')
  assert.equal(t.state.splitSession, null)
  assert.equal(t.state.hash, '#/session/codex/s1')
  assert.equal(t.historyAction.kind, 'replace')

  // Deleting primary session while split is open promotes the split session
  t = transitionSessionDeleted(backed, backed.hash, { id: 's1', agentType: 'codex' })
  assert.equal(t.state.selectedId, 's2')
  assert.equal(t.state.selectedAgentType, 'claude')
  assert.equal(t.state.splitSession, null)
  assert.equal(t.state.hash, '#/session/claude/s2')
  assert.equal(t.historyAction.kind, 'replace')

  // P2.1 docked inset: navPinned=true yields 0, navPinned=false yields navPanelWidth
  assert.equal(
    rightNavPanelInset({ showUserPanel: true, showToolPanel: false, showOutlinePanel: false, navPanelWidth: 420, navPinned: true }),
    0,
  )
  assert.equal(
    rightNavPanelInset({ showUserPanel: false, showToolPanel: true, showOutlinePanel: false, navPanelWidth: 640, navPinned: true }),
    0,
  )
  assert.equal(
    rightNavPanelInset({ showUserPanel: false, showToolPanel: false, showOutlinePanel: true, navPanelWidth: 420, navPinned: false }),
    420,
  )
}

// --- 4. Source-level wiring invariants ---
{
  const appSrc = readFileSync(join(frontendRoot, 'src/App.tsx'), 'utf8')
  const replaySrc = readFileSync(join(frontendRoot, 'src/components/ReplayView.tsx'), 'utf8')
  const globalSearchSrc = readFileSync(join(frontendRoot, 'src/components/GlobalSearch.tsx'), 'utf8')
  const paletteSrc = readFileSync(join(frontendRoot, 'src/components/CommandPalette.tsx'), 'utf8')

  assert.ok(appSrc.includes('isCommandPaletteHotkey'))
  assert.ok(appSrc.includes('si-open-split-session'))
  assert.ok(appSrc.includes('data-testid="split-pane-resizer"'))
  assert.ok(appSrc.includes('data-testid="split-secondary-pane"'))
  assert.ok(appSrc.includes('data-testid="split-pane-header"'))
  assert.ok(appSrc.includes('data-testid="split-pane-swap"'))
  assert.ok(appSrc.includes('data-testid="split-pane-promote"'))
  assert.ok(appSrc.includes('data-testid="split-pane-close"'))

  assert.ok(globalSearchSrc.includes('data-testid="global-command-palette"'))

  assert.ok(paletteSrc.includes('data-testid="command-palette"'))
  assert.ok(paletteSrc.includes('role="dialog"'))
  assert.ok(paletteSrc.includes('aria-modal="true"'))
  assert.ok(paletteSrc.includes('data-testid="command-palette-input"'))

  assert.ok(replaySrc.includes('data-testid="collaboration-compare-parent"'))
  assert.ok(replaySrc.includes('replay.shortcutCommandPalette'))
  assert.ok(replaySrc.includes('replay.shortcutGlobalSearch'))
  assert.ok(replaySrc.includes('navPinned })'))
  assert.ok(replaySrc.includes('computeCompactToolbarLayout'))
  assert.ok(replaySrc.includes('paneOwnsShortcutTarget'))
  assert.ok(replaySrc.includes('flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden'))

  // Primary ReplayView must remain in a single stable tree position across split open/close
  assert.equal(
    (appSrc.match(/commandActionsRef=\{primaryReplayActionsRef\}/g) ?? []).length,
    1,
    'primary ReplayView should appear once in a stable tree slot so toggling split never remounts it',
  )
}

console.log('p2-workspace (command palette + split view + docked inset) tests passed')
