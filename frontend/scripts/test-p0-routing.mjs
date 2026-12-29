/**
 * Durable headless unit tests for Phase P0 stateful URL hash routing and
 * right-panel floating control inset positioning (src/sessionLink.ts).
 *
 * Exercises:
 * 1. Select A -> Select B -> duplicate Select B no-op -> F5 reload ->
 *    Browser Back to A (preserving sidebar filters: sidebarFocusTarget=null) ->
 *    Browser Forward to B -> Browser Back to A -> Home (pushState clean URL) ->
 *    Browser Back to A -> Browser Forward to Home.
 * 2. Omitted agentType resolution within a known agent + async agentType backfill.
 * 3. #/snippets overlay roundtrip (Back from snippets to session or home;
 *    Open Source session from snippets + reload + Back).
 * 4. #/file?... standalone file-viewer route parsing & Back/Forward preservation.
 * 5. Active session deletion (onSessionDeleted) and RecordStatusPanel removal
 *    (selectSession('')) using replaceState so Browser Back skips removed entry.
 * 6. Right-panel inset helper (rightNavPanelInset) across UserMessagePanel,
 *    ToolCallPanel, and KeyEventOutlinePanel (both pinned and unpinned).
 */

import assert from 'node:assert/strict'
import {
  SNIPPETS_HASH,
  buildUrlForHash,
  createInitialRouteState,
  isSnippetsHash,
  parseFileRoute,
  parseSessionRoute,
  rightNavPanelInset,
  sessionHash,
  transitionBackfillSessionAgent,
  transitionCloseSnippetsBack,
  transitionLocationHashChange,
  transitionSelectSession,
  transitionSessionDeleted,
  transitionShowHome,
} from '../.runtime/p0-routing-test/sessionLink.js'

class SimulatedBrowserRouter {
  constructor(initialUrl = '/') {
    const parsed = new URL(initialUrl, 'http://127.0.0.1:8080')
    this.entries = [`${parsed.pathname}${parsed.search}${parsed.hash}`]
    this.index = 0
    this.state = createInitialRouteState(this.location.hash)
  }

  get currentEntry() {
    return this.entries[this.index]
  }

  get location() {
    const parsed = new URL(this.currentEntry, 'http://127.0.0.1:8080')
    return {
      pathname: parsed.pathname,
      search: parsed.search,
      hash: parsed.hash,
      href: parsed.href,
    }
  }

  applyTransition(transition) {
    this.state = transition.state
    if (transition.historyAction.kind === 'push') {
      const nextUrl = buildUrlForHash(this.location.pathname, this.location.search, transition.historyAction.hash)
      this.entries = this.entries.slice(0, this.index + 1)
      this.entries.push(nextUrl)
      this.index = this.entries.length - 1
    } else if (transition.historyAction.kind === 'replace') {
      const nextUrl = buildUrlForHash(this.location.pathname, this.location.search, transition.historyAction.hash)
      this.entries[this.index] = nextUrl
    }
  }

  selectSession(id, agentType, focusSidebar = false, rootRef = undefined) {
    this.applyTransition(
      transitionSelectSession(this.state, this.location.hash, {
        id,
        agentType,
        focusSidebar,
        rootRef,
      }),
    )
  }

  showHome() {
    this.applyTransition(transitionShowHome(this.state, this.location.hash))
  }

  deleteSession(id, agentType) {
    this.applyTransition(
      transitionSessionDeleted(this.state, this.location.hash, { id, agentType }),
    )
  }

  backfillAgent(id, agentType) {
    this.applyTransition(
      transitionBackfillSessionAgent(this.state, this.location.hash, id, agentType),
    )
  }

  setLocationHash(rawHash) {
    const nextUrl = buildUrlForHash(this.location.pathname, this.location.search, rawHash)
    if (nextUrl !== this.currentEntry) {
      this.entries = this.entries.slice(0, this.index + 1)
      this.entries.push(nextUrl)
      this.index = this.entries.length - 1
    }
    this.fireHistoryEvents()
  }

  closeSnippetsBack() {
    this.applyTransition(transitionCloseSnippetsBack(this.state, this.location.hash))
  }

  // Simulates both popstate and hashchange firing on browser traversal.
  fireHistoryEvents() {
    const popNext = transitionLocationHashChange(this.state, this.location.hash)
    this.state = popNext
    const hashNext = transitionLocationHashChange(this.state, this.location.hash)
    assert.equal(hashNext, popNext, 'Second history event (hashchange after popstate) must be idempotent')
    this.state = hashNext
  }

  back() {
    if (this.index > 0) {
      this.index -= 1
      this.fireHistoryEvents()
    }
  }

  forward() {
    if (this.index < this.entries.length - 1) {
      this.index += 1
      this.fireHistoryEvents()
    }
  }

  reload() {
    this.state = createInitialRouteState(this.location.hash)
  }
}

// --- 1. Core navigation flow: Select A -> Select B -> Reload -> Back -> Home -> Back ---
{
  const router = new SimulatedBrowserRouter('/?filter=recent')
  assert.equal(router.state.selectedId, null)
  assert.equal(router.state.selectedAgentType, null)
  assert.equal(router.entries.length, 1)

  // Select Session A
  router.selectSession('sess-a', 'codex')
  assert.equal(router.location.hash, sessionHash('codex', 'sess-a'))
  assert.equal(router.location.search, '?filter=recent')
  assert.equal(router.state.selectedId, 'sess-a')
  assert.equal(router.state.selectedAgentType, 'codex')
  assert.equal(router.state.sidebarFocusTarget, null)
  assert.equal(router.entries.length, 2)

  // Select Session B
  router.selectSession('sess-b', 'claude')
  assert.equal(router.location.hash, '#/session/claude/sess-b')
  assert.equal(router.state.selectedId, 'sess-b')
  assert.equal(router.state.selectedAgentType, 'claude')
  assert.equal(router.entries.length, 3)

  // Selecting Session B again while already on its exact hash must NOT push a duplicate entry
  router.selectSession('sess-b', 'claude')
  assert.equal(router.entries.length, 3)

  // F5 Reload keeps Session B open (and reveals it in sidebar on initial mount)
  router.reload()
  assert.equal(router.location.hash, '#/session/claude/sess-b')
  assert.equal(router.state.selectedId, 'sess-b')
  assert.equal(router.state.selectedAgentType, 'claude')
  assert.deepEqual(router.state.sidebarFocusTarget, { id: 'sess-b', agentType: 'claude' })

  // Browser Back returns to Session A WITHOUT setting sidebarFocusTarget (preserves filters!)
  router.back()
  assert.equal(router.location.hash, '#/session/codex/sess-a')
  assert.equal(router.state.selectedId, 'sess-a')
  assert.equal(router.state.selectedAgentType, 'codex')
  assert.equal(router.state.sidebarFocusTarget, null, 'Back/Forward must not set sidebarFocusTarget')

  // Browser Forward returns to Session B
  router.forward()
  assert.equal(router.location.hash, '#/session/claude/sess-b')
  assert.equal(router.state.selectedId, 'sess-b')
  assert.equal(router.state.selectedAgentType, 'claude')
  assert.equal(router.state.sidebarFocusTarget, null)

  // Browser Back again to Session A
  router.back()
  assert.equal(router.state.selectedId, 'sess-a')

  // Click Overview (showHome) pushes clean root URL (preserving pathname + search, no #)
  router.showHome()
  assert.equal(router.currentEntry, '/?filter=recent')
  assert.equal(router.location.hash, '')
  assert.equal(router.state.selectedId, null)
  assert.equal(router.state.selectedAgentType, null)
  assert.equal(router.entries.length, 3) // [/?filter=recent, #A, /?filter=recent]

  // Calling showHome() again while already at clean root URL does not push duplicate entry
  router.showHome()
  assert.equal(router.entries.length, 3)

  // Browser Back from Home returns to Session A!
  router.back()
  assert.equal(router.location.hash, '#/session/codex/sess-a')
  assert.equal(router.state.selectedId, 'sess-a')
  assert.equal(router.state.selectedAgentType, 'codex')

  // Browser Forward returns to Home!
  router.forward()
  assert.equal(router.location.hash, '')
  assert.equal(router.state.selectedId, null)
}

// --- 2. Omitted agentType inheritance & async backfill + GlobalSearch focusSidebar ---
{
  const router = new SimulatedBrowserRouter('/')
  router.selectSession('parent-1', 'grok')
  assert.equal(router.location.hash, '#/session/grok/parent-1')

  // Caller omits agentType while staying within known agent 'grok'
  router.selectSession('sibling-2')
  assert.equal(router.state.selectedId, 'sibling-2')
  assert.equal(router.state.selectedAgentType, 'grok')
  assert.equal(router.location.hash, '#/session/grok/sibling-2')
  assert.deepEqual(parseSessionRoute(router.location.hash), { agentType: 'grok', id: 'sibling-2' })

  // GlobalSearch subagent hit sets sidebarFocusTarget to rootRef; Back clears it to null
  router.selectSession('child-9', 'codex', true, { id: 'root-1', agentType: 'codex' })
  assert.equal(router.location.hash, '#/session/codex/child-9')
  assert.deepEqual(router.state.sidebarFocusTarget, { id: 'root-1', agentType: 'codex' })
  router.back()
  assert.equal(router.state.selectedId, 'sibling-2')
  assert.equal(router.state.sidebarFocusTarget, null)

  // Cold selection without agentType backfills via replaceState once ReplayView loads detail
  const cold = new SimulatedBrowserRouter('/')
  cold.selectSession('mystery-id')
  assert.equal(cold.state.selectedId, 'mystery-id')
  assert.equal(cold.state.selectedAgentType, null)
  assert.equal(cold.entries.length, 1)
  cold.backfillAgent('mystery-id', 'gemini')
  assert.equal(cold.state.selectedAgentType, 'gemini')
  assert.equal(cold.location.hash, '#/session/gemini/mystery-id')
  assert.equal(cold.entries.length, 1, 'Backfill uses replaceState, not pushState')
}

// --- 3. #/snippets overlay roundtrip (Back & Open Source) ---
{
  const router = new SimulatedBrowserRouter('/')
  // Open snippets from Home -> Back returns cleanly to Home without trailing '#'
  router.setLocationHash(SNIPPETS_HASH)
  assert.equal(isSnippetsHash(router.state.hash), true)
  assert.equal(router.state.selectedId, null)
  router.closeSnippetsBack()
  assert.equal(router.currentEntry, '/')
  assert.equal(router.location.hash, '')
  assert.equal(isSnippetsHash(router.state.hash), false)

  // Select Session A -> open snippets -> underlying session stays mounted -> Back restores #A
  router.selectSession('sess-a', 'codex')
  router.setLocationHash(SNIPPETS_HASH)
  assert.equal(isSnippetsHash(router.state.hash), true)
  assert.equal(router.state.selectedId, 'sess-a', 'Underlying session stays mounted beneath overlay')
  assert.equal(router.state.snippetReturnHash, '#/session/codex/sess-a')
  router.closeSnippetsBack()
  assert.equal(router.location.hash, '#/session/codex/sess-a')
  assert.equal(router.state.selectedId, 'sess-a')
  assert.equal(isSnippetsHash(router.state.hash), false)

  // Open snippets again -> click Open Source on Snippet C -> closes overlay & pushes #C
  router.setLocationHash(SNIPPETS_HASH)
  assert.equal(isSnippetsHash(router.state.hash), true)
  router.selectSession('sess-c', 'claude')
  assert.equal(isSnippetsHash(router.state.hash), false)
  assert.equal(router.location.hash, '#/session/claude/sess-c')
  assert.equal(router.state.selectedId, 'sess-c')
  assert.equal(router.state.selectedAgentType, 'claude')

  // Reload after Open Source keeps Session C open
  router.reload()
  assert.equal(router.state.selectedId, 'sess-c')
  assert.equal(router.state.selectedAgentType, 'claude')

  // Browser Back returns to #/snippets, and another Browser Back returns to Session A
  router.back()
  assert.equal(isSnippetsHash(router.state.hash), true)
  router.back()
  assert.equal(router.location.hash, '#/session/codex/sess-a')
  assert.equal(router.state.selectedId, 'sess-a')
}

// --- 4. #/file?... standalone file viewer route preservation ---
{
  const fileHash = '#/file?path=%2Fhome%2Fdeck%2Fapp.ts&cwd=%2Fhome%2Fdeck&line=42'
  const router = new SimulatedBrowserRouter(`/${fileHash}`)
  assert.deepEqual(parseFileRoute(router.state.hash), {
    path: '/home/deck/app.ts',
    cwd: '/home/deck',
    line: 42,
  })
  assert.equal(router.state.selectedId, null)

  // Navigating from a session to #/file and Back restores the session
  const sessionRouter = new SimulatedBrowserRouter('/')
  sessionRouter.selectSession('sess-a', 'codex')
  sessionRouter.setLocationHash(fileHash)
  assert.equal(parseFileRoute(sessionRouter.state.hash)?.path, '/home/deck/app.ts')
  sessionRouter.back()
  assert.equal(parseFileRoute(sessionRouter.state.hash), null)
  assert.equal(sessionRouter.state.selectedId, 'sess-a')
  assert.equal(sessionRouter.state.selectedAgentType, 'codex')
}

// --- 5. Deleting active session & RecordStatusPanel removal (replaceState) ---
{
  const router = new SimulatedBrowserRouter('/')
  router.selectSession('sess-a', 'codex')
  router.selectSession('sess-b', 'claude')
  assert.equal(router.entries.length, 3) // [/, #A, #B]

  // Deleting an unselected session (or same ID belonging to a different agent!) is a no-op
  router.deleteSession('other-id', 'claude')
  assert.equal(router.state.selectedId, 'sess-b')
  assert.equal(router.location.hash, '#/session/claude/sess-b')

  router.deleteSession('sess-b', 'codex')
  assert.equal(router.state.selectedId, 'sess-b', 'Same ID on different agent must not close active session')
  assert.equal(router.location.hash, '#/session/claude/sess-b')

  // Deleting the active session replaces #B with clean root URL
  router.deleteSession('sess-b', 'claude')
  assert.equal(router.state.selectedId, null)
  assert.equal(router.state.selectedAgentType, null)
  assert.equal(router.currentEntry, '/')
  assert.equal(router.entries.length, 3) // [/, #A, /]

  // Browser Back skips deleted Session B and lands directly on Session A!
  router.back()
  assert.equal(router.location.hash, '#/session/codex/sess-a')
  assert.equal(router.state.selectedId, 'sess-a')

  // RecordStatusPanel removal: selectSession('') clears selection & replaceStates to Home
  router.selectSession('')
  assert.equal(router.state.selectedId, null)
  assert.equal(router.state.selectedAgentType, null)
  assert.equal(router.currentEntry, '/')
  router.back()
  assert.equal(router.currentEntry, '/', 'Removed session was replaced, so Back stays at initial Home')
  assert.equal(router.state.selectedId, null)
}

// --- 6. Right-panel inset for follow-fab & TerminalSearchBar ---
{
  // Closed panels always yield 0 even if navPanelWidth remembers the last measured width
  assert.equal(
    rightNavPanelInset({
      showUserPanel: false,
      showToolPanel: false,
      showOutlinePanel: false,
      navPanelWidth: 420,
    }),
    0,
  )

  // Open panel before initial ResizeObserver measurement (width 0) yields 0
  assert.equal(
    rightNavPanelInset({
      showUserPanel: false,
      showToolPanel: false,
      showOutlinePanel: true,
      navPanelWidth: 0,
    }),
    0,
  )

  // Each of the 3 panels shifts floating controls left by navPanelWidth whether pinned or unpinned
  for (const key of ['showUserPanel', 'showToolPanel', 'showOutlinePanel']) {
    for (const width of [420, 640]) {
      const inset = rightNavPanelInset({
        showUserPanel: key === 'showUserPanel',
        showToolPanel: key === 'showToolPanel',
        showOutlinePanel: key === 'showOutlinePanel',
        navPanelWidth: width,
      })
      assert.equal(inset, width, `${key} at width ${width} must report inset ${width}`)
      assert.equal(12 + inset, 12 + width, `follow-fab right offset for ${key}`)
    }
  }
}

console.log('p0-routing + right-panel-inset tests passed')
