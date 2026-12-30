/**
 * Durable headless unit tests for Phase P1.1 (Top Toolbar Overhaul) & P1.3
 * (Terminal Context Menu i18n, Grouping & Shortcuts) helpers in src/toolbarState.ts.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  HOVER_INTENT_DELAY_MS,
  NARROW_TOOLBAR_BREAKPOINT_PX,
  TERMINAL_MENU_SECTION_KEYS,
  TOAST_AUTO_DISMISS_MS,
  computeToolbarDisclosure,
  copyShortcutLabel,
  createHoverIntentController,
  formatSessionToolbarTitle,
  isRecordStatusHealthy,
  nextEnabledMenuIndex,
  resolveSearchTarget,
  shouldAutoDismissNotice,
} from '../.runtime/p1-toolbar-test/toolbarState.js'

const frontendRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// --- 1. Session toolbar title fallback chain ---
{
  assert.equal(
    formatSessionToolbarTitle({ name: '  Fix auth race  ', repository: 'org/repo', id: 'abcdef123456' }),
    'Fix auth race',
  )
  assert.equal(
    formatSessionToolbarTitle({ name: '   ', repository: 'org/session-insight', id: 'abcdef123456' }),
    'org/session-insight',
  )
  assert.equal(
    formatSessionToolbarTitle({ name: '', repository: null, id: 'abcdef123456' }),
    'abcdef12',
  )
}

// --- 2. Anomaly-first progressive disclosure & analytics mode hiding ---
{
  assert.equal(isRecordStatusHealthy('complete'), true)
  assert.equal(isRecordStatusHealthy('healthy'), true)
  for (const state of ['degraded', 'metadata_only', 'source_missing', 'parser_unsupported', 'unavailable']) {
    assert.equal(isRecordStatusHealthy(state), false, `${state} must not be treated as healthy`)
  }

  // Healthy + calm on wide toolbar: RecordStatus & Export in overflow, GitEvidence inline
  const healthyWide = computeToolbarDisclosure({
    recordState: 'complete',
    capHintKind: 'calm',
    viewMode: 'terminal',
    toolbarWidth: NARROW_TOOLBAR_BREAKPOINT_PX + 200,
  })
  assert.equal(healthyWide.isFullyHealthy, true)
  assert.equal(healthyWide.showRecordStatusInline, false)
  assert.equal(healthyWide.showCapWarningBadge, false)
  assert.equal(healthyWide.showGitEvidenceInline, true)
  assert.equal(healthyWide.showTerminalControls, true)
  assert.deepEqual(healthyWide.overflowItems, ['recordStatus', 'export'])

  // Healthy + calm on narrow toolbar: GitEvidence moves into overflow too
  const healthyNarrow = computeToolbarDisclosure({
    recordState: 'complete',
    capHintKind: 'calm',
    viewMode: 'terminal',
    toolbarWidth: NARROW_TOOLBAR_BREAKPOINT_PX - 120,
  })
  assert.equal(healthyNarrow.showGitEvidenceInline, false)
  assert.deepEqual(healthyNarrow.overflowItems, ['recordStatus', 'gitEvidence', 'export'])

  // Degraded record promotes RecordStatus pill directly onto toolbar
  const degraded = computeToolbarDisclosure({
    recordState: 'degraded',
    capHintKind: 'calm',
    viewMode: 'terminal',
    toolbarWidth: 1200,
  })
  assert.equal(degraded.isFullyHealthy, false)
  assert.equal(degraded.showRecordStatusInline, true)
  assert.equal(degraded.showCapWarningBadge, false)
  assert.deepEqual(degraded.overflowItems, ['export'])

  // Non-calm capability hint keeps warning/error badge inline on capability button
  for (const capKind of ['missing', 'estimated', 'unsupported']) {
    const nonCalm = computeToolbarDisclosure({
      recordState: 'complete',
      capHintKind: capKind,
      viewMode: 'terminal',
      toolbarWidth: 1200,
    })
    assert.equal(nonCalm.isCapCalm, false)
    assert.equal(nonCalm.showCapWarningBadge, true)
  }

  // Analytics mode hides all terminal-only controls
  const analytics = computeToolbarDisclosure({
    recordState: 'complete',
    capHintKind: 'calm',
    viewMode: 'analytics',
    toolbarWidth: 1200,
  })
  assert.equal(analytics.showTerminalControls, false)
}

// --- 3. Search target resolution (Sidebar FTS click-through without focusSidebar) ---
{
  const match = { turn_index: 2, role: 'assistant', before: '', match: 'needle', after: '' }
  assert.deepEqual(
    resolveSearchTarget({ sessionId: 's-1', agentType: 'codex', searchQuery: '  needle  ', match }),
    { sessionId: 's-1', agentType: 'codex', query: 'needle', match },
  )
  assert.equal(resolveSearchTarget({ sessionId: 's-1', agentType: 'codex', searchQuery: '   ' }), null)
  assert.equal(resolveSearchTarget({ sessionId: 's-1', agentType: null, searchQuery: 'needle' }), null)
  assert.equal(resolveSearchTarget({ sessionId: null, agentType: 'codex', searchQuery: 'needle' }), null)
}

// --- 4. Floating toast policy ---
{
  assert.equal(TOAST_AUTO_DISMISS_MS, 3000)
  assert.equal(shouldAutoDismissNotice('success'), true)
  assert.equal(shouldAutoDismissNotice('info'), true)
  assert.equal(shouldAutoDismissNotice('error'), false)
}

// --- 5. GlobalSearch 120ms hover-intent controller ---
{
  assert.equal(HOVER_INTENT_DELAY_MS, 120)
  const scheduled = new Map()
  let nextHandle = 1
  const fakeTimers = {
    schedule(fn, ms) {
      const id = nextHandle++
      scheduled.set(id, { fn, ms })
      return id
    },
    cancel(id) {
      scheduled.delete(id)
    },
  }

  let active = -1
  const commits = []
  const controller = createHoverIntentController(
    idx => {
      active = idx
      commits.push(idx)
    },
    HOVER_INTENT_DELAY_MS,
    fakeTimers,
  )

  // First hover from -1 commits row 0 immediately
  controller.hoverRow(0, active)
  assert.equal(active, 0)
  assert.equal(controller.hasPending(), false)

  // Diagonal mouse pass over row 1 schedules 120ms timer without switching yet
  controller.hoverRow(1, active)
  assert.equal(active, 0, 'Must not switch preview immediately while crossing row 1')
  assert.equal(controller.hasPending(), true)
  assert.equal(scheduled.size, 1)
  assert.equal([...scheduled.values()][0].ms, 120)

  // Entering the right flyout cancels pending switch -> preview stays on row 0
  controller.cancel()
  assert.equal(controller.hasPending(), false)
  assert.equal(scheduled.size, 0)
  assert.equal(active, 0)

  // Hovering row 2 and dwelling for 120ms switches preview to row 2
  controller.hoverRow(2, active)
  assert.equal(active, 0)
  assert.equal(scheduled.size, 1)
  const [, job] = [...scheduled.entries()][0]
  scheduled.clear()
  job.fn()
  assert.equal(active, 2)
  assert.equal(controller.hasPending(), false)

  // Keyboard ArrowDown cancels pending hover and switches instantaneously
  controller.hoverRow(1, active)
  assert.equal(controller.hasPending(), true)
  controller.selectImmediate(3)
  assert.equal(active, 3)
  assert.equal(controller.hasPending(), false)
  assert.equal(scheduled.size, 0)
  assert.deepEqual(commits, [0, 2, 3])
}

// --- 6. TerminalContextMenu keyboard navigation (ArrowDown / ArrowUp / Home / End) ---
{
  assert.equal(nextEnabledMenuIndex([], -1, 'ArrowDown'), -1)
  assert.equal(nextEnabledMenuIndex([{ disabled: true }, { disabled: true }], -1, 'Home'), -1)

  const items = [
    { disabled: true },  // 0
    { disabled: false }, // 1
    { disabled: true },  // 2
    { disabled: false }, // 3
    { disabled: false }, // 4
    { disabled: true },  // 5
  ]

  assert.equal(nextEnabledMenuIndex(items, -1, 'ArrowDown'), 1)
  assert.equal(nextEnabledMenuIndex(items, -1, 'ArrowUp'), 4)
  assert.equal(nextEnabledMenuIndex(items, 1, 'ArrowDown'), 3)
  assert.equal(nextEnabledMenuIndex(items, 3, 'ArrowDown'), 4)
  assert.equal(nextEnabledMenuIndex(items, 4, 'ArrowDown'), 1, 'ArrowDown wraps around skipping disabled')
  assert.equal(nextEnabledMenuIndex(items, 1, 'ArrowUp'), 4, 'ArrowUp wraps around skipping disabled')
  assert.equal(nextEnabledMenuIndex(items, 4, 'ArrowUp'), 3)
  assert.equal(nextEnabledMenuIndex(items, 3, 'Home'), 1)
  assert.equal(nextEnabledMenuIndex(items, 1, 'End'), 4)
}

// --- 7. Context menu section keys, shortcut labels & source-level invariants ---
{
  assert.deepEqual(Object.values(TERMINAL_MENU_SECTION_KEYS), [
    'menu.section.file',
    'menu.section.navigation',
    'menu.section.selection',
    'menu.section.session',
    'menu.section.folding',
  ])
  assert.equal(copyShortcutLabel(true), '⌘C')
  assert.equal(copyShortcutLabel(false), 'Ctrl+C')

  const appSrc = readFileSync(join(frontendRoot, 'src/App.tsx'), 'utf8')
  assert.equal(appSrc.includes('sidebar-show-rail'), false, '32px collapsed sidebar rail must be removed from App.tsx')

  const replaySrc = readFileSync(join(frontendRoot, 'src/components/ReplayView.tsx'), 'utf8')
  assert.equal(replaySrc.includes("title: 'Common'"), false, 'Hardcoded English Common section header must be removed')
  assert.equal(replaySrc.includes('agent.charAt(0).toUpperCase()'), false, 'Raw capitalized agent header must be removed')
  assert.equal(replaySrc.includes('replay.disableFollow'), false, 'Missing i18n key replay.disableFollow must not be referenced')
  assert.ok(replaySrc.includes('data-testid="session-toolbar-title"'))
  assert.ok(replaySrc.includes('data-testid="session-toolbar-bookmark"'))
  assert.ok(replaySrc.includes('data-testid="view-mode-switch"'))
  assert.ok(replaySrc.includes('data-testid="session-toolbar-more"'))

  const globalSearchSrc = readFileSync(join(frontendRoot, 'src/components/GlobalSearch.tsx'), 'utf8')
  assert.ok(globalSearchSrc.includes('data-testid="sidebar-show"'))
  assert.ok(globalSearchSrc.includes('createHoverIntentController'))
}

console.log('p1-toolbar + context menu unit tests passed')
