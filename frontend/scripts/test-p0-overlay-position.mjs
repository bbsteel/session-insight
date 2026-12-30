/**
 * Unit coverage for viewport clamping, vertical/horizontal flipping, dynamic
 * height expansion near the bottom edge, and keyboard focus anchoring in
 * `frontend/src/overlayPosition.ts` (backing `InstantTooltip` and `Sidebar`
 * context menus).
 */

import assert from 'node:assert/strict'
import {
  CONTEXT_MENU_VIEWPORT_MARGIN,
  TOOLTIP_VIEWPORT_MARGIN,
  clampAxis,
  clampContextMenuPosition,
  computeTooltipPosition,
  resolveFocusTooltipAnchor,
  toOverlayRect,
} from '../.runtime/p0-overlay-test/overlayPosition.js'

const VIEWPORT = { innerWidth: 1440, innerHeight: 900 }

// 1. Prototype-getter DOMRect normalization (simulates browser DOMRect).
{
  const proto = {
    get left() { return 100 },
    get top() { return 200 },
    get width() { return 80 },
    get height() { return 30 },
  }
  const fakeDomRect = Object.create(proto)
  assert.deepEqual(toOverlayRect(fakeDomRect), {
    left: 100,
    top: 200,
    width: 80,
    height: 30,
    right: 180,
    bottom: 230,
  })
}

// 2. Focus rect anchoring: NEVER produces (0, 0) for cursor / cursor-left / detached anchors.
{
  assert.equal(resolveFocusTooltipAnchor(null, null), null)
  assert.equal(resolveFocusTooltipAnchor(undefined), null)

  // Normal wrapper rect is preserved directly.
  const buttonAnchor = resolveFocusTooltipAnchor({ left: 1396, top: 44, width: 36, height: 22 })
  assert.deepEqual(buttonAnchor, {
    kind: 'rect',
    rect: { left: 1396, top: 44, width: 36, height: 22, right: 1432, bottom: 66 },
  })

  // Collapsed 0x0 wrapper falls back to the focused child element's rect.
  const fallbackAnchor = resolveFocusTooltipAnchor(
    { left: 0, top: 0, width: 0, height: 0 },
    { left: 220, top: 510, width: 180, height: 28 },
  )
  assert.deepEqual(fallbackAnchor, {
    kind: 'rect',
    rect: { left: 220, top: 510, width: 180, height: 28, right: 400, bottom: 538 },
  })

  // Keyboard focus on a `cursor-left` MiniMap button anchors to the button rect, never (0, 0).
  const minimapFocusPos = computeTooltipPosition({
    anchor: buttonAnchor,
    tooltipSize: { width: 120, height: 28 },
    viewport: VIEWPORT,
    placement: 'cursor-left',
  })
  assert.equal(minimapFocusPos.effectivePlacement, 'left')
  assert.equal(minimapFocusPos.left, 1396 - 6 - 120)
  assert.equal(minimapFocusPos.top, 44 + 11 - 14)
  assert.ok(minimapFocusPos.left >= TOOLTIP_VIEWPORT_MARGIN)
  assert.ok(minimapFocusPos.top >= TOOLTIP_VIEWPORT_MARGIN)
  assert.notEqual(minimapFocusPos.left, 0)
  assert.notEqual(minimapFocusPos.top, 0)

  // Keyboard focus on a `cursor` menu item anchors above/below the item rect, never (0, 0).
  const menuItemFocusPos = computeTooltipPosition({
    anchor: fallbackAnchor,
    tooltipSize: { width: 160, height: 28 },
    viewport: VIEWPORT,
    placement: 'cursor',
  })
  assert.equal(menuItemFocusPos.effectivePlacement, 'top')
  assert.equal(menuItemFocusPos.left, 220 + 90 - 80)
  assert.equal(menuItemFocusPos.top, 510 - 6 - 28)
}

// 3. Tooltip top overflow flips `top` -> `bottom`, and bottom overflow flips `bottom` -> `top`.
{
  // Top-placed tooltip near top of viewport flips below the trigger.
  const flippedToBottom = computeTooltipPosition({
    anchor: { kind: 'rect', rect: { left: 300, top: 12, width: 40, height: 28 } },
    tooltipSize: { width: 180, height: 32 },
    viewport: VIEWPORT,
    placement: 'top',
  })
  assert.equal(flippedToBottom.effectivePlacement, 'bottom')
  assert.equal(flippedToBottom.top, 40 + 6)
  assert.equal(flippedToBottom.left, 320 - 90)

  // Bottom-placed tooltip near bottom of viewport flips above the trigger.
  const flippedToTop = computeTooltipPosition({
    anchor: { kind: 'rect', rect: { left: 500, top: 864, width: 40, height: 28 } },
    tooltipSize: { width: 180, height: 36 },
    viewport: VIEWPORT,
    placement: 'bottom',
  })
  assert.equal(flippedToTop.effectivePlacement, 'top')
  assert.equal(flippedToTop.top, 864 - 6 - 36)
  assert.ok(flippedToTop.top + 36 <= VIEWPORT.innerHeight - TOOLTIP_VIEWPORT_MARGIN)
}

// 4. Tooltip horizontal shifting on left and right edges (never overflows [8, vw - width - 8]).
{
  // Trigger near far-left edge shifts tooltip right to margin = 8.
  const nearLeft = computeTooltipPosition({
    anchor: { kind: 'rect', rect: { left: 4, top: 200, width: 24, height: 24 } },
    tooltipSize: { width: 200, height: 32 },
    viewport: VIEWPORT,
    placement: 'top',
  })
  assert.equal(nearLeft.left, TOOLTIP_VIEWPORT_MARGIN)
  assert.equal(nearLeft.top, 200 - 6 - 32)

  // Trigger near far-right edge shifts tooltip left to vw - width - 8.
  const nearRight = computeTooltipPosition({
    anchor: { kind: 'rect', rect: { left: 1404, top: 44, width: 28, height: 28 } },
    tooltipSize: { width: 240, height: 48 },
    viewport: VIEWPORT,
    placement: 'bottom',
  })
  assert.equal(nearRight.left, VIEWPORT.innerWidth - 240 - TOOLTIP_VIEWPORT_MARGIN)
  assert.equal(nearRight.top, 72 + 6)
  assert.ok(nearRight.left + 240 <= VIEWPORT.innerWidth - TOOLTIP_VIEWPORT_MARGIN)

  // `left` placement near left edge flips to `right` when there is room on the right.
  const flippedLeftToRight = computeTooltipPosition({
    anchor: { kind: 'rect', rect: { left: 12, top: 300, width: 28, height: 28 } },
    tooltipSize: { width: 150, height: 32 },
    viewport: VIEWPORT,
    placement: 'left',
  })
  assert.equal(flippedLeftToRight.effectivePlacement, 'right')
  assert.equal(flippedLeftToRight.left, 40 + 6)
}

// 5. Pointer-followed `cursor` and `cursor-left` tooltips clamp & flip at all four corners.
{
  // Top-right corner pointer with `cursor`: flips below cursor and clamps horizontally.
  const topRightCursor = computeTooltipPosition({
    anchor: { kind: 'pointer', point: { x: 1425, y: 14 } },
    tooltipSize: { width: 180, height: 30 },
    viewport: VIEWPORT,
    placement: 'cursor',
  })
  assert.equal(topRightCursor.effectivePlacement, 'bottom')
  assert.equal(topRightCursor.left, VIEWPORT.innerWidth - 180 - TOOLTIP_VIEWPORT_MARGIN)
  assert.equal(topRightCursor.top, 14 + 14)

  // Top-left corner pointer with `cursor-left`: flips below cursor and clamps left to 8.
  const topLeftCursorLeft = computeTooltipPosition({
    anchor: { kind: 'pointer', point: { x: 20, y: 10 } },
    tooltipSize: { width: 160, height: 28 },
    viewport: VIEWPORT,
    placement: 'cursor-left',
  })
  assert.equal(topLeftCursorLeft.effectivePlacement, 'bottom')
  assert.equal(topLeftCursorLeft.left, TOOLTIP_VIEWPORT_MARGIN)
  assert.equal(topLeftCursorLeft.top, 10 + 14)
}

// 6. Dynamic height expansion near bottom edge (tooltip & Sidebar context menu).
{
  // Interactive bottom tooltip (e.g. CodingQuotaPreview) initially short, then expands async.
  const triggerNearBottom = { kind: 'rect', rect: { left: 1100, top: 760, width: 80, height: 28 } }
  const initialTooltip = computeTooltipPosition({
    anchor: triggerNearBottom,
    tooltipSize: { width: 320, height: 40 },
    viewport: VIEWPORT,
    placement: 'bottom',
  })
  assert.equal(initialTooltip.effectivePlacement, 'bottom')
  assert.equal(initialTooltip.top, 788 + 6)

  const expandedTooltip = computeTooltipPosition({
    anchor: triggerNearBottom,
    tooltipSize: { width: 320, height: 240 },
    viewport: VIEWPORT,
    placement: 'bottom',
  })
  assert.equal(expandedTooltip.effectivePlacement, 'top')
  assert.equal(expandedTooltip.top, 760 - 6 - 240)
  assert.ok(expandedTooltip.top + 240 <= VIEWPORT.innerHeight - TOOLTIP_VIEWPORT_MARGIN)

  // Sidebar right-click on bottom-most session row: clamps initially, then re-clamps upward
  // when async `contextResumePlan` adds rollbackInfo + unsafe resume rows.
  const clickPoint = { x: 190, y: 878 }
  const initialMenu = clampContextMenuPosition(clickPoint, { width: 240, height: 168 }, VIEWPORT)
  assert.equal(initialMenu.left, 190)
  assert.equal(initialMenu.top, VIEWPORT.innerHeight - 168 - CONTEXT_MENU_VIEWPORT_MARGIN)
  assert.equal(initialMenu.top + 168, VIEWPORT.innerHeight - CONTEXT_MENU_VIEWPORT_MARGIN)

  const expandedMenu = clampContextMenuPosition(clickPoint, { width: 240, height: 248 }, VIEWPORT)
  assert.equal(expandedMenu.left, 190)
  assert.equal(expandedMenu.top, VIEWPORT.innerHeight - 248 - CONTEXT_MENU_VIEWPORT_MARGIN)
  assert.ok(expandedMenu.top < initialMenu.top, 'menu shifts up when async rows expand height')
  assert.equal(expandedMenu.top + 248, VIEWPORT.innerHeight - CONTEXT_MENU_VIEWPORT_MARGIN)

  // Right-edge / top-left overflow on context menu clamps to [4, viewport - size - 4].
  const rightOverflowMenu = clampContextMenuPosition({ x: 1350, y: 120 }, { width: 240, height: 180 }, VIEWPORT)
  assert.equal(rightOverflowMenu.left, VIEWPORT.innerWidth - 240 - CONTEXT_MENU_VIEWPORT_MARGIN)
  assert.equal(rightOverflowMenu.top, 120)

  const topLeftUnderflowMenu = clampContextMenuPosition({ x: -10, y: 1 }, { width: 240, height: 180 }, VIEWPORT)
  assert.equal(topLeftUnderflowMenu.left, CONTEXT_MENU_VIEWPORT_MARGIN)
  assert.equal(topLeftUnderflowMenu.top, CONTEXT_MENU_VIEWPORT_MARGIN)
}

// 7. Oversized overlay in a tiny viewport pins leading edge to margin (>= margin).
{
  assert.equal(clampAxis(50, 400, 300, 8), 8)
  const tinyMenu = clampContextMenuPosition({ x: 80, y: 80 }, { width: 260, height: 320 }, { innerWidth: 200, innerHeight: 250 })
  assert.equal(tinyMenu.left, CONTEXT_MENU_VIEWPORT_MARGIN)
  assert.equal(tinyMenu.top, CONTEXT_MENU_VIEWPORT_MARGIN)
}

console.log('test-p0-overlay-position: all assertions passed')
