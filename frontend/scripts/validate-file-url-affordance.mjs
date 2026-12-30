// Live-app validation for the `file://` link affordance in agy transcripts.
// Run against a running SessionInsight instance (worktree `.runtime/session-insight.url`).
//
//   node frontend/scripts/validate-file-url-affordance.mjs <baseUrl> <agent> <sessionId> <sessionName> [query]
//
// The terminal renders through xterm's canvas renderer, so transcript text is
// not readable from the DOM. The script therefore drives the app the way a user
// would and asserts on observable state:
//   1. Global search for `file:///` and picking a match of this session scrolls
//      the matching terminal row into view and flashes it (xterm decoration).
//   2. Sweeping the pointer along that row turns the file URL into a hover
//      affordance: the open-file tooltip appears, which only happens after the
//      matcher's resolve-file validation succeeded.
//   3. Clicking it opens the file popover with an enabled "open in editor"
//      action that names the linked file.

import { chromium } from 'playwright'

const [baseUrl, agent, sessionId, sessionName, query = 'file:///'] = process.argv.slice(2)
if (!baseUrl || !agent || !sessionId || !sessionName) {
  console.error('usage: node validate-file-url-affordance.mjs <baseUrl> <agent> <sessionId> <sessionName> [query]')
  process.exit(2)
}

const shotPath = process.env.SHOT_PATH ?? 'file-url-affordance.png'
const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } })
const consoleErrors = []
// Path candidates that do not exist on disk answer 404 from resolve-file; the
// browser logs those as resource errors. They are expected probe noise, so
// they are tracked separately from unexpected console errors.
const expectedResolveProbes = new Set()
page.on('response', response => {
  if (response.status() === 404 && response.url().includes('/api/resolve-file')) {
    expectedResolveProbes.add(response.url())
  }
})
page.on('console', message => {
  if (message.type() === 'error') consoleErrors.push(message.text())
})
page.on('pageerror', error => consoleErrors.push(String(error)))

const fail = async (message, extra) => {
  console.error(`FAIL ${message}`)
  if (extra !== undefined) console.error(typeof extra === 'string' ? extra : JSON.stringify(extra))
  await page.screenshot({ path: shotPath })
  await browser.close()
  process.exit(1)
}

await page.goto(`${baseUrl}/#/session/${agent}/${sessionId}`, { waitUntil: 'domcontentloaded' })
await page.waitForSelector('.xterm-screen', { timeout: 60000 })
await page.waitForTimeout(4000)

// --- 1. Jump to a row that contains a file:// link via global search -------
const searchInput = page.getByTestId('global-search-input')
await searchInput.click()
await searchInput.fill(query)
await page.waitForSelector('[data-testid="global-search-dropdown"]', { timeout: 30000 })
await page.waitForTimeout(1500)

const resultButton = page.locator('[data-testid="global-search-dropdown"] button', { hasText: sessionName }).first()
if (await resultButton.count() === 0) {
  await fail(`no search result for session ${JSON.stringify(sessionName)}`, await page.locator('[data-testid="global-search-dropdown"]').innerText())
}
await resultButton.hover()
await page.waitForSelector('[data-testid="search-session-matches"] ol li button', { timeout: 30000 })
await page.locator('[data-testid="search-session-matches"] ol li button').first().click()

let flashRect = null
for (let attempt = 0; attempt < 60 && !flashRect; attempt++) {
  await page.waitForTimeout(150)
  flashRect = await page.evaluate(() => {
    const el = document.querySelector('[data-si-flash="1"]')
    if (!el) return null
    const rect = el.getBoundingClientRect()
    if (rect.width === 0 || rect.height === 0) return null
    return { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
  })
}
if (!flashRect) await fail('search match did not flash a terminal row')
console.log(`ok   search match flashed a row at y=${Math.round(flashRect.y)} (height ${Math.round(flashRect.height)})`)

// --- 2. Sweep the flashed row until the open-file affordance appears -------
const rowY = flashRect.y + flashRect.height / 2
const hoverState = () => page.evaluate(() => {
  const screen = document.querySelector('.xterm-screen')
  const tooltip = [...document.body.children]
    .filter(el => el.tagName === 'DIV' && getComputedStyle(el).position === 'fixed' && el.style.display === 'block')
    .map(el => (el.textContent || '').trim())
    .find(text => /Open file|打开文件/.test(text))
  return { cursor: screen?.style.cursor ?? '', tooltip: tooltip ?? '' }
})

let hit = null
for (let x = flashRect.x + 4; x < flashRect.x + flashRect.width - 4 && !hit; x += 4) {
  await page.mouse.move(x, rowY)
  await page.waitForTimeout(45)
  let state = await hoverState()
  if (state.cursor !== 'pointer') continue
  // Validation is asynchronous (resolve-file); give the tooltip time to land.
  for (let attempt = 0; attempt < 20 && !state.tooltip; attempt++) {
    await page.waitForTimeout(100)
    state = await hoverState()
  }
  if (state.tooltip) hit = { x, ...state }
}
if (!hit) await fail('no file:// position on the flashed row produced an open-file affordance')
console.log(`ok   hover affordance at x=${Math.round(hit.x)}: ${JSON.stringify(hit.tooltip)}`)

// --- 3. Click and assert the popover offers the linked file ----------------
await page.mouse.click(hit.x, rowY)
await page.waitForTimeout(1500)

const menuItems = await page.evaluate(() => [...document.querySelectorAll('button, [role="menuitem"]')]
  .map(el => ({
    text: (el.textContent || '').trim(),
    disabled: el.getAttribute('aria-disabled') === 'true' || el.disabled === true,
    cursor: getComputedStyle(el).cursor,
  }))
  .filter(item => item.text && item.text.length < 80 && /in editor|用编辑器打开|new tab|新 Tab/.test(item.text)))

const editorItem = menuItems.find(item => /in editor|用编辑器打开/.test(item.text))
if (!editorItem) await fail('clicking the file:// link opened no editor action', menuItems)
if (editorItem.disabled || editorItem.cursor === 'not-allowed') {
  await fail('editor action is disabled', editorItem)
}
const namedFile = /Open (.+) in editor|用编辑器打开 (.+)/.exec(editorItem.text)
if (!namedFile) await fail('editor action does not name a file', editorItem)
console.log(`ok   popover action enabled and names the file: ${JSON.stringify(editorItem.text)}`)

const unexpectedErrors = consoleErrors.filter(text => !/Failed to load resource: the server responded with a status of 404/.test(text))
if (unexpectedErrors.length > 0) await fail('console errors', unexpectedErrors.slice(0, 5))
console.log(`ok   no unexpected console errors (${consoleErrors.length - unexpectedErrors.length} expected resolve-file 404 probes)`)

await page.screenshot({ path: shotPath })
await browser.close()
console.log('all file-url affordance checks passed')
