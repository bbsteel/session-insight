export type TooltipPlacement = 'top' | 'bottom' | 'left' | 'cursor' | 'cursor-left'

export type EffectiveTooltipPlacement = 'top' | 'bottom' | 'left' | 'right'

export interface OverlayRect {
  left: number
  top: number
  width: number
  height: number
  right?: number
  bottom?: number
}

export interface NormalizedOverlayRect {
  left: number
  top: number
  width: number
  height: number
  right: number
  bottom: number
}

export interface OverlaySize {
  width: number
  height: number
}

export interface OverlayViewport {
  innerWidth: number
  innerHeight: number
}

export interface OverlayPoint {
  x: number
  y: number
}

export interface OverlayPosition {
  left: number
  top: number
}

export type TooltipAnchor =
  | { kind: 'rect'; rect: OverlayRect }
  | { kind: 'pointer'; point: OverlayPoint; anchorRect?: OverlayRect | null }

export interface ComputeTooltipPositionParams {
  anchor: TooltipAnchor
  tooltipSize: OverlaySize
  viewport: OverlayViewport
  placement?: TooltipPlacement
  margin?: number
  gap?: number
}

export interface ComputedTooltipPosition extends OverlayPosition {
  effectivePlacement: EffectiveTooltipPlacement
}

export const TOOLTIP_VIEWPORT_MARGIN = 8
export const CONTEXT_MENU_VIEWPORT_MARGIN = 4
export const TOOLTIP_ANCHOR_GAP = 6
export const TOOLTIP_CURSOR_OFFSET_X = 12
export const TOOLTIP_CURSOR_ABOVE_OFFSET_Y = 10
export const TOOLTIP_CURSOR_BELOW_OFFSET_Y = 14

/**
 * Copy a DOMRect or plain rect object into an own-property normalized rect.
 * Browser DOMRect properties live on the prototype and cannot be object-spread.
 */
export function toOverlayRect(rect: OverlayRect): NormalizedOverlayRect {
  const left = rect.left
  const top = rect.top
  const width = rect.width
  const height = rect.height
  return {
    left,
    top,
    width,
    height,
    right: rect.right ?? left + width,
    bottom: rect.bottom ?? top + height,
  }
}

/**
 * Clamp a coordinate along one viewport axis inside `[margin, viewportSize - size - margin]`.
 * When the overlay exceeds usable viewport span, pins to `margin` so its leading edge stays reachable.
 */
export function clampAxis(value: number, size: number, viewportSize: number, margin: number): number {
  return Math.max(margin, Math.min(value, viewportSize - size - margin))
}

/**
 * Resolve the anchor rect for keyboard focus (`onFocus`), guaranteeing focus never
 * falls back to `(0, 0)` screen coordinates even for `cursor` / `cursor-left` tooltips.
 */
export function resolveFocusTooltipAnchor(
  wrapRect: OverlayRect | null | undefined,
  fallbackTargetRect?: OverlayRect | null,
): TooltipAnchor | null {
  if (wrapRect && (wrapRect.width > 0 || wrapRect.height > 0)) {
    return { kind: 'rect', rect: toOverlayRect(wrapRect) }
  }
  if (fallbackTargetRect && (fallbackTargetRect.width > 0 || fallbackTargetRect.height > 0)) {
    return { kind: 'rect', rect: toOverlayRect(fallbackTargetRect) }
  }
  if (wrapRect) {
    return { kind: 'rect', rect: toOverlayRect(wrapRect) }
  }
  if (fallbackTargetRect) {
    return { kind: 'rect', rect: toOverlayRect(fallbackTargetRect) }
  }
  return null
}

/**
 * Clamp a context menu into `[margin, viewport - size - margin]` on both axes.
 * Re-run whenever menu dimensions grow asynchronously (e.g. resume plan / unsafe rows)
 * using the original right-click point so items near the bottom edge never clip off-screen.
 */
export function clampContextMenuPosition(
  point: OverlayPoint,
  menuSize: OverlaySize,
  viewport: OverlayViewport,
  margin = CONTEXT_MENU_VIEWPORT_MARGIN,
): OverlayPosition {
  return {
    left: clampAxis(point.x, menuSize.width, viewport.innerWidth, margin),
    top: clampAxis(point.y, menuSize.height, viewport.innerHeight, margin),
  }
}

/**
 * Compute viewport-clamped fixed coordinates for `InstantTooltip`, flipping
 * vertically (`top` <-> `bottom`) or horizontally (`left` <-> `right`) when
 * clipped against viewport bounds and shifting along the cross-axis to stay inside
 * `[margin, viewport - rect.size - margin]`.
 */
export function computeTooltipPosition({
  anchor,
  tooltipSize,
  viewport,
  placement = 'top',
  margin = TOOLTIP_VIEWPORT_MARGIN,
  gap = TOOLTIP_ANCHOR_GAP,
}: ComputeTooltipPositionParams): ComputedTooltipPosition {
  const maxRight = viewport.innerWidth - margin
  const maxBottom = viewport.innerHeight - margin

  if (anchor.kind === 'pointer' && (placement === 'cursor' || placement === 'cursor-left')) {
    const { point } = anchor
    const rawLeft =
      placement === 'cursor-left'
        ? point.x - tooltipSize.width - TOOLTIP_CURSOR_OFFSET_X
        : point.x + TOOLTIP_CURSOR_OFFSET_X

    const aboveTop = point.y - tooltipSize.height - TOOLTIP_CURSOR_ABOVE_OFFSET_Y
    const belowTop = point.y + TOOLTIP_CURSOR_BELOW_OFFSET_Y

    let rawTop = aboveTop
    let effectivePlacement: EffectiveTooltipPlacement = 'top'
    if (
      aboveTop < margin &&
      (belowTop + tooltipSize.height <= maxBottom || viewport.innerHeight - point.y > point.y)
    ) {
      rawTop = belowTop
      effectivePlacement = 'bottom'
    }

    return {
      left: clampAxis(rawLeft, tooltipSize.width, viewport.innerWidth, margin),
      top: clampAxis(rawTop, tooltipSize.height, viewport.innerHeight, margin),
      effectivePlacement,
    }
  }

  const rect =
    anchor.kind === 'rect'
      ? toOverlayRect(anchor.rect)
      : anchor.anchorRect
        ? toOverlayRect(anchor.anchorRect)
        : toOverlayRect({ left: anchor.point.x, top: anchor.point.y, width: 0, height: 0 })

  // Keyboard focus on `cursor-left` anchors to the left of the focused element (like `left`),
  // while keyboard focus on `cursor` anchors above/below the focused element (like `top`).
  if (placement === 'left' || placement === 'cursor-left') {
    const leftSide = rect.left - gap - tooltipSize.width
    const rightSide = rect.right + gap
    let rawLeft = leftSide
    let effectivePlacement: EffectiveTooltipPlacement = 'left'
    if (
      leftSide < margin &&
      (rightSide + tooltipSize.width <= maxRight || viewport.innerWidth - rect.right > rect.left)
    ) {
      rawLeft = rightSide
      effectivePlacement = 'right'
    }
    const rawTop = rect.top + rect.height / 2 - tooltipSize.height / 2
    return {
      left: clampAxis(rawLeft, tooltipSize.width, viewport.innerWidth, margin),
      top: clampAxis(rawTop, tooltipSize.height, viewport.innerHeight, margin),
      effectivePlacement,
    }
  }

  const rawLeft = rect.left + rect.width / 2 - tooltipSize.width / 2
  const aboveTop = rect.top - gap - tooltipSize.height
  const belowTop = rect.bottom + gap

  let rawTop: number
  let effectivePlacement: EffectiveTooltipPlacement

  if (placement === 'bottom') {
    const overflowsBottom = belowTop + tooltipSize.height > maxBottom
    const shouldFlipToTop =
      overflowsBottom && (aboveTop >= margin || rect.top > viewport.innerHeight - rect.bottom)
    if (shouldFlipToTop) {
      rawTop = aboveTop
      effectivePlacement = 'top'
    } else {
      rawTop = belowTop
      effectivePlacement = 'bottom'
    }
  } else {
    const overflowsTop = aboveTop < margin
    const shouldFlipToBottom =
      overflowsTop &&
      (belowTop + tooltipSize.height <= maxBottom || viewport.innerHeight - rect.bottom > rect.top)
    if (shouldFlipToBottom) {
      rawTop = belowTop
      effectivePlacement = 'bottom'
    } else {
      rawTop = aboveTop
      effectivePlacement = 'top'
    }
  }

  return {
    left: clampAxis(rawLeft, tooltipSize.width, viewport.innerWidth, margin),
    top: clampAxis(rawTop, tooltipSize.height, viewport.innerHeight, margin),
    effectivePlacement,
  }
}
