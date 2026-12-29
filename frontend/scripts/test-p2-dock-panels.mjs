/**
 * Durable headless unit tests for Phase P2.1 (Dockable Split-Pane Right Navigation Panels)
 * covering src/dockPanelLayout.ts and structural invariants across all three navigation panels.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  NAV_PANEL_MAX_WIDTH,
  NAV_PANEL_MIN_WIDTH,
  NAV_PANEL_STANDARD_WIDTH,
  NAV_PANEL_STORAGE_KEYS,
  NAV_PANEL_WIDE_THRESHOLD,
  NAV_PANEL_WIDE_WIDTH,
  clampNavPanelWidth,
  computeResizedNavPanelWidth,
  computeTerminalOverlayInset,
  isNavPanelWide,
  navPanelContainerClass,
  readNavPanelWidth,
  resolveNavPanelMode,
  toggleNavPanelPresetWidth,
  writeNavPanelWidth,
} from '../.runtime/p2-dock-panels-test/dockPanelLayout.js'

const frontendRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null
    },
    setItem(key, value) {
      map.set(key, String(value))
    },
    dump() {
      return Object.fromEntries(map.entries())
    },
  }
}

// --- 1. Width constants and clamping ---
{
  assert.equal(NAV_PANEL_MIN_WIDTH, 300)
  assert.equal(NAV_PANEL_MAX_WIDTH, 720)
  assert.equal(NAV_PANEL_STANDARD_WIDTH, 420)
  assert.equal(NAV_PANEL_WIDE_WIDTH, 640)
  assert.equal(NAV_PANEL_WIDE_THRESHOLD, 530)

  assert.equal(clampNavPanelWidth(120), 300)
  assert.equal(clampNavPanelWidth(300), 300)
  assert.equal(clampNavPanelWidth(420), 420)
  assert.equal(clampNavPanelWidth(512.6), 513)
  assert.equal(clampNavPanelWidth(720), 720)
  assert.equal(clampNavPanelWidth(1200), 720)
  assert.equal(clampNavPanelWidth(Number.NaN), 420)
  assert.equal(clampNavPanelWidth(Number.POSITIVE_INFINITY), 420)
  assert.equal(clampNavPanelWidth(Number.NEGATIVE_INFINITY), 420)
}

// --- 2. Storage read/write, legacy migration, and error resilience ---
{
  // Empty / missing storage defaults to standard width (420px)
  assert.equal(readNavPanelWidth('si-userpanel-width', { storage: null }), 420)
  const emptyStore = createMemoryStorage()
  assert.equal(
    readNavPanelWidth('si-userpanel-width', {
      legacyWideKey: 'si-userpanel-wide',
      storage: emptyStore,
    }),
    420,
  )

  // Legacy wide flag ('1') migrates smoothly when custom width key is absent
  const legacyWideStore = createMemoryStorage({ 'si-toolpanel-wide': '1' })
  assert.equal(
    readNavPanelWidth('si-toolpanel-width', {
      legacyWideKey: 'si-toolpanel-wide',
      storage: legacyWideStore,
    }),
    640,
  )

  // Explicit custom width overrides legacy flag and clamps out-of-range values
  const explicitStore = createMemoryStorage({
    'si-toolpanel-width': '510',
    'si-toolpanel-wide': '1',
  })
  assert.equal(
    readNavPanelWidth('si-toolpanel-width', {
      legacyWideKey: 'si-toolpanel-wide',
      storage: explicitStore,
    }),
    510,
  )

  const outOfRangeStore = createMemoryStorage({
    low: '150',
    high: '980',
    corrupt: 'not-a-number',
    blank: '   ',
  })
  assert.equal(readNavPanelWidth('low', { storage: outOfRangeStore }), 300)
  assert.equal(readNavPanelWidth('high', { storage: outOfRangeStore }), 720)
  assert.equal(readNavPanelWidth('corrupt', { storage: outOfRangeStore }), 420)
  assert.equal(readNavPanelWidth('blank', { storage: outOfRangeStore }), 420)

  // Corrupt custom width still falls back to legacy wide flag if valid
  const corruptWithLegacy = createMemoryStorage({
    'si-outline-panel-width': 'NaN',
    'si-outline-panel-wide': '1',
  })
  assert.equal(
    readNavPanelWidth('si-outline-panel-width', {
      legacyWideKey: 'si-outline-panel-wide',
      storage: corruptWithLegacy,
    }),
    640,
  )

  // writeNavPanelWidth clamps and syncs legacy flag
  const writable = createMemoryStorage()
  assert.equal(
    writeNavPanelWidth('si-userpanel-width', 590.4, {
      legacyWideKey: 'si-userpanel-wide',
      storage: writable,
    }),
    590,
  )
  assert.deepEqual(writable.dump(), {
    'si-userpanel-width': '590',
    'si-userpanel-wide': '1',
  })
  assert.equal(
    writeNavPanelWidth('si-userpanel-width', 210, {
      legacyWideKey: 'si-userpanel-wide',
      storage: writable,
    }),
    300,
  )
  assert.deepEqual(writable.dump(), {
    'si-userpanel-width': '300',
    'si-userpanel-wide': '0',
  })

  // Throwing storage backend never crashes read or write
  const throwingStorage = {
    getItem() {
      throw new Error('storage disabled')
    },
    setItem() {
      throw new Error('quota exceeded')
    },
  }
  assert.equal(readNavPanelWidth('k', { storage: throwingStorage }), 420)
  assert.equal(writeNavPanelWidth('k', 800, { storage: throwingStorage }), 720)
}

// --- 3. Wide / Standard preset transitions synced with custom dragged widths ---
{
  assert.equal(isNavPanelWide(300), false)
  assert.equal(isNavPanelWide(420), false)
  assert.equal(isNavPanelWide(529), false)
  assert.equal(isNavPanelWide(530), true)
  assert.equal(isNavPanelWide(640), true)
  assert.equal(isNavPanelWide(720), true)

  assert.equal(toggleNavPanelPresetWidth(420), 640)
  assert.equal(toggleNavPanelPresetWidth(640), 420)
  assert.equal(toggleNavPanelPresetWidth(350), 640, 'Narrow custom width widens to 640')
  assert.equal(toggleNavPanelPresetWidth(700), 420, 'Extra-wide custom width restores 420')
}

// --- 4. Left-edge pointer drag math ---
{
  // Dragging left decreases clientX -> widens right-side panel
  assert.equal(computeResizedNavPanelWidth(420, 800, 700), 520)
  // Dragging right increases clientX -> narrows right-side panel
  assert.equal(computeResizedNavPanelWidth(420, 800, 900), 320)
  // Clamps to [300, 720]
  assert.equal(computeResizedNavPanelWidth(420, 800, 200), 720)
  assert.equal(computeResizedNavPanelWidth(420, 800, 1200), 300)
  // Non-finite inputs degrade safely
  assert.equal(computeResizedNavPanelWidth(460, Number.NaN, 700), 460)
}

// --- 5. Docked vs floating layout mode, container classes, and terminal overlay inset ---
{
  assert.equal(resolveNavPanelMode(true), 'docked')
  assert.equal(resolveNavPanelMode(false), 'floating')

  // Overlay inset: 0 when closed or docked/pinned; panelWidth only when open & floating
  assert.equal(computeTerminalOverlayInset(false, false, 420), 0)
  assert.equal(computeTerminalOverlayInset(false, true, 420), 0)
  assert.equal(computeTerminalOverlayInset(true, true, 420), 0)
  assert.equal(computeTerminalOverlayInset(true, true, 640), 0)
  assert.equal(computeTerminalOverlayInset(true, false, 420), 420)
  assert.equal(computeTerminalOverlayInset(true, false, 580), 580)
  assert.equal(computeTerminalOverlayInset(true, false, 0), 0)
  assert.equal(computeTerminalOverlayInset(true, false, -50), 0)
  assert.equal(computeTerminalOverlayInset(true, false, Number.NaN), 0)

  const dockedClass = navPanelContainerClass(true)
  assert.ok(dockedClass.includes('relative'))
  assert.ok(dockedClass.includes('h-full'))
  assert.ok(dockedClass.includes('flex-shrink-0'))
  assert.ok(dockedClass.includes('max-w-[55%]'))
  assert.ok(dockedClass.includes('border-l'))
  assert.ok(dockedClass.includes('bg-[var(--bg-surface)]'))
  assert.equal(dockedClass.includes('absolute'), false, 'Docked split pane must not be absolute')
  assert.equal(dockedClass.includes('shadow-['), false, 'Docked split pane must not render floating shadow')

  const floatingClass = navPanelContainerClass(false)
  assert.ok(floatingClass.includes('absolute'))
  assert.ok(floatingClass.includes('inset-y-0'))
  assert.ok(floatingClass.includes('right-0'))
  assert.ok(floatingClass.includes('z-10'))
  assert.ok(floatingClass.includes('max-w-[calc(100%-24px)]'))
  assert.ok(floatingClass.includes('shadow-[-8px_0_24px_rgba(0,0,0,0.35)]'))
}

// --- 6. Panel storage key uniqueness & component wiring invariants ---
{
  const widthKeys = Object.values(NAV_PANEL_STORAGE_KEYS).map(k => k.width)
  assert.equal(new Set(widthKeys).size, 3, 'Each navigation panel keeps its own width storage key')

  for (const filename of ['UserMessagePanel.tsx', 'ToolCallPanel.tsx', 'KeyEventOutlinePanel.tsx']) {
    const src = readFileSync(join(frontendRoot, 'src/components', filename), 'utf8')
    assert.ok(src.includes('data-docked={pinned ? \'true\' : \'false\'}'), `${filename} must expose data-docked`)
    assert.ok(src.includes('navPanelContainerClass(pinned)'), `${filename} must use navPanelContainerClass(pinned)`)
    assert.ok(src.includes('<NavigationPanelResizer'), `${filename} must render NavigationPanelResizer`)
    assert.ok(src.includes('ResizeObserver'), `${filename} must keep ResizeObserver width reporting`)
  }

  const headerSrc = readFileSync(join(frontendRoot, 'src/components/NavigationPanelHeader.tsx'), 'utf8')
  assert.ok(headerSrc.includes('data-testid="nav-panel-resizer"'))
  assert.ok(headerSrc.includes('w-1.5'))
  assert.ok(headerSrc.includes('cursor-col-resize'))

  const i18nSrc = readFileSync(join(frontendRoot, 'src/i18n.tsx'), 'utf8')
  for (const key of ['panel.dockHelp', 'panel.undockHelp', 'panel.resize']) {
    const occurrences = i18nSrc.split(`'${key}':`).length - 1
    assert.equal(occurrences, 2, `i18n key ${key} must exist in both en and zh-CN`)
  }
}

console.log('p2-dock-panels unit tests passed')
