// Pure helpers for terminal pointer click-vs-drag disambiguation (P0.1) and
// sticky user-message navigation target resolution (P0.4). Kept DOM-free so
// headless Node unit scripts can exercise every interaction edge case.

export const TERMINAL_CLICK_DRAG_THRESHOLD_PX = 4

export interface TerminalSelectionPositionLike {
  start: { x: number; y: number }
  end: { x: number; y: number }
}

export interface TerminalSelectionReader {
  hasSelection: () => boolean
  getSelection?: () => string
  getSelectionPosition?: () => TerminalSelectionPositionLike | undefined
}

export interface TerminalSelectionSnapshot {
  hasSelection: boolean
  text: string
  rangeKey: string | null
}

export interface TerminalPointerPressState {
  clientX: number
  clientY: number
  maxDistancePx: number
  selectionBefore: TerminalSelectionSnapshot
  selectionMutated: boolean
}

export function serializeTerminalSelectionPosition(
  pos: TerminalSelectionPositionLike | null | undefined,
): string | null {
  if (!pos) return null
  return `${pos.start.x}:${pos.start.y}-${pos.end.x}:${pos.end.y}`
}

export function captureTerminalSelectionSnapshot(
  reader: TerminalSelectionReader,
): TerminalSelectionSnapshot {
  const hasSelection = Boolean(reader.hasSelection())
  if (!hasSelection) {
    return { hasSelection: false, text: '', rangeKey: null }
  }
  const text = reader.getSelection?.() ?? ''
  const rangeKey = serializeTerminalSelectionPosition(reader.getSelectionPosition?.())
  return { hasSelection: true, text, rangeKey }
}

export function beginTerminalPointerPress(
  clientX: number,
  clientY: number,
  selectionBefore: TerminalSelectionSnapshot,
): TerminalPointerPressState {
  return {
    clientX,
    clientY,
    maxDistancePx: 0,
    selectionBefore,
    selectionMutated: false,
  }
}

export function recordTerminalPointerMove(
  press: TerminalPointerPressState | null,
  clientX: number,
  clientY: number,
): number {
  if (!press) return 0
  const distance = Math.hypot(clientX - press.clientX, clientY - press.clientY)
  if (distance > press.maxDistancePx) {
    press.maxDistancePx = distance
  }
  return press.maxDistancePx
}

export function recordTerminalSelectionMutation(
  press: TerminalPointerPressState | null,
): void {
  if (press) {
    press.selectionMutated = true
  }
}

export function didTerminalSelectionChange(
  before: TerminalSelectionSnapshot,
  after: TerminalSelectionSnapshot,
): boolean {
  if (!after.hasSelection) return false
  if (!before.hasSelection) return true
  if (before.rangeKey !== null || after.rangeKey !== null) {
    return before.rangeKey !== after.rangeKey
  }
  return before.text !== after.text
}

export interface EvaluateTerminalClickGuardParams {
  press: TerminalPointerPressState | null
  clientX: number
  clientY: number
  selectionAfter: TerminalSelectionSnapshot
  thresholdPx?: number
}

/**
 * Return true when a `click` event on the terminal screen should be suppressed
 * so a drag-selection (or Shift/double-click selection gesture) does not
 * accidentally toggle a fold header, open a diff/file menu, or open a URL.
 */
export function shouldSuppressTerminalClick({
  press,
  clientX,
  clientY,
  selectionAfter,
  thresholdPx = TERMINAL_CLICK_DRAG_THRESHOLD_PX,
}: EvaluateTerminalClickGuardParams): boolean {
  if (!press) return false
  const endDistancePx = Math.hypot(clientX - press.clientX, clientY - press.clientY)
  const travelPx = Math.max(press.maxDistancePx, endDistancePx)
  if (travelPx > thresholdPx) return true
  if (
    selectionAfter.hasSelection
    && (press.selectionMutated || didTerminalSelectionChange(press.selectionBefore, selectionAfter))
  ) {
    return true
  }
  return false
}

// --- Sticky top/bottom user-message navigation helpers (P0.4) ---

export interface StickyUserMessageRange {
  key: string
}

export interface StickyJumpAnchorState<T extends StickyUserMessageRange = StickyUserMessageRange> {
  anchor: T
  viewportY: number | null
}

export interface StickyUserBarTargets<T extends StickyUserMessageRange = StickyUserMessageRange> {
  /** Prompt displayed in the top (`↑`) sticky bar and jumped to on top-bar click. */
  topUser: T | null
  /** Prompt displayed in the bottom (`↓`) sticky bar and jumped to on bottom-bar click. */
  nextUser: T | null
  /** Active jump-anchor state; automatically cleared once viewportY moves away. */
  jumpState: StickyJumpAnchorState<T> | null
}

export function findPreviousStickyUserMessage<T extends StickyUserMessageRange>(
  ranges: readonly T[],
  current: T,
): T | null {
  const index = ranges.findIndex(candidate => candidate.key === current.key)
  return index > 0 ? ranges[index - 1] ?? null : null
}

export function findNextStickyUserMessage<T extends StickyUserMessageRange>(
  ranges: readonly T[],
  current: T,
): T | null {
  const index = ranges.findIndex(candidate => candidate.key === current.key)
  return index >= 0 ? ranges[index + 1] ?? null : null
}

/**
 * Resolve which user-message prompts belong in the top (`↑`) and bottom (`↓`)
 * sticky bars.
 *
 * - During normal scrolling (`jumpState === null`), when the user has scrolled
 *   past User Message #N (`visibleSticky = #N`), the top bar MUST display `#N`
 *   itself (the enclosing turn's prompt) and the bottom bar displays `#N+1`.
 * - Immediately after clicking `↑` or `↓` to jump to and center `#K`
 *   (`jumpState.anchor = #K`, while `viewportY` remains at the landing row),
 *   `#K` is visible in the viewport, so the top bar advances to `#K-1` and the
 *   bottom bar advances to `#K+1`, enabling clean repeated backward (`#N -> #N-1 -> #1`)
 *   and forward (`#1 -> #2 -> #N`) stepping.
 */
export function resolveStickyUserBarTargets<T extends StickyUserMessageRange>(params: {
  ranges: readonly T[]
  visibleSticky: T | null
  viewportY: number
  jumpState: StickyJumpAnchorState<T> | null
}): StickyUserBarTargets<T> {
  const { ranges, visibleSticky, viewportY, jumpState } = params
  let activeJump: StickyJumpAnchorState<T> | null = null

  if (jumpState) {
    const matchedAnchor = ranges.find(candidate => candidate.key === jumpState.anchor.key) ?? null
    if (matchedAnchor && (jumpState.viewportY === null || jumpState.viewportY === viewportY)) {
      activeJump = { anchor: matchedAnchor, viewportY: jumpState.viewportY }
    }
  }

  if (activeJump) {
    return {
      topUser: findPreviousStickyUserMessage(ranges, activeJump.anchor),
      nextUser: findNextStickyUserMessage(ranges, activeJump.anchor),
      jumpState: activeJump,
    }
  }

  if (!visibleSticky) {
    return {
      topUser: null,
      nextUser: null,
      jumpState: null,
    }
  }

  return {
    topUser: visibleSticky,
    nextUser: findNextStickyUserMessage(ranges, visibleSticky),
    jumpState: null,
  }
}

export function planStickyBarJump<T extends StickyUserMessageRange>(
  ranges: readonly T[],
  target: T,
): {
  jumpTarget: T
  topUser: T | null
  nextUser: T | null
  jumpState: StickyJumpAnchorState<T>
} {
  return {
    jumpTarget: target,
    topUser: findPreviousStickyUserMessage(ranges, target),
    nextUser: findNextStickyUserMessage(ranges, target),
    jumpState: { anchor: target, viewportY: null },
  }
}
