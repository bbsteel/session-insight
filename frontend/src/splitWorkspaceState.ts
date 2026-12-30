// Pure helpers for Side-by-Side Split Session View:
// ratio clamping & persistence, swap/promote state transitions, and split hash encoding/parsing.

export interface SplitSessionRef {
  id: string
  agentType: string
}

export const SPLIT_RATIO_DEFAULT = 0.5
export const SPLIT_RATIO_MIN = 0.25
export const SPLIT_RATIO_MAX = 0.75
export const SPLIT_RATIO_STORAGE_KEY = 'si-split-ratio'

export function isSameSplitSession(
  a: SplitSessionRef | null | undefined,
  b: SplitSessionRef | null | undefined,
): boolean {
  if (!a || !b) return false
  return a.id === b.id && a.agentType === b.agentType
}

export function clampSplitRatio(ratio: number): number {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return SPLIT_RATIO_DEFAULT
  return Math.min(SPLIT_RATIO_MAX, Math.max(SPLIT_RATIO_MIN, ratio))
}

export function readSplitRatio(storage?: Pick<Storage, 'getItem'> | null): number {
  const target = storage === undefined
    ? (typeof localStorage !== 'undefined' ? localStorage : null)
    : storage
  if (!target) return SPLIT_RATIO_DEFAULT
  try {
    const raw = target.getItem(SPLIT_RATIO_STORAGE_KEY)
    if (!raw) return SPLIT_RATIO_DEFAULT
    const parsed = Number(raw)
    return clampSplitRatio(parsed)
  } catch {
    return SPLIT_RATIO_DEFAULT
  }
}

export function writeSplitRatio(
  ratio: number,
  storage?: Pick<Storage, 'setItem'> | null,
): number {
  const clamped = clampSplitRatio(ratio)
  const target = storage === undefined
    ? (typeof localStorage !== 'undefined' ? localStorage : null)
    : storage
  if (target) {
    try {
      target.setItem(SPLIT_RATIO_STORAGE_KEY, clamped.toFixed(4))
    } catch {
      // Storage is optional; keep the in-memory UI working.
    }
  }
  return clamped
}

export function computeSplitRatioFromPointer(
  clientX: number,
  containerLeft: number,
  containerWidth: number,
): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return SPLIT_RATIO_DEFAULT
  return clampSplitRatio((clientX - containerLeft) / containerWidth)
}

/**
 * Encodes a split session reference for the `?split=<agent>:<id>` hash query parameter.
 * Because `encodeURIComponent(':') === '%3A'`, the single literal `:` delimiter is unambiguous.
 */
export function formatSplitParam(split: SplitSessionRef): string {
  return `${encodeURIComponent(split.agentType)}:${encodeURIComponent(split.id)}`
}

/**
 * Parses a raw `<encodedAgent>:<encodedId>` value from the `?split=` hash query string.
 */
export function parseSplitParam(rawValue: string): SplitSessionRef | null {
  if (!rawValue) return null
  const colon = rawValue.indexOf(':')
  if (colon <= 0) return null
  // A second literal colon means malformed input (colons inside segments are %3A).
  if (rawValue.indexOf(':', colon + 1) !== -1) return null
  const rawAgent = rawValue.slice(0, colon)
  const rawId = rawValue.slice(colon + 1)
  if (!rawAgent || !rawId) return null
  try {
    const agentType = decodeURIComponent(rawAgent).trim()
    const id = decodeURIComponent(rawId).trim()
    if (!agentType || !id) return null
    return { agentType, id }
  } catch {
    return null
  }
}

/**
 * Extracts `split=<encodedAgent>:<encodedId>` from a raw hash query string
 * without prematurely URL-decoding `%3A` delimiters.
 */
export function parseSplitFromQueryString(queryString: string): SplitSessionRef | null {
  if (!queryString) return null
  const trimmed = queryString.startsWith('?') ? queryString.slice(1) : queryString
  if (!trimmed) return null
  for (const part of trimmed.split('&')) {
    if (part.startsWith('split=')) {
      return parseSplitParam(part.slice('split='.length))
    }
  }
  return null
}

/**
 * Builds `#/session/<agent>/<id>` with optional `?split=<splitAgent>:<splitId>`.
 * Omits `?split=` when the split target is null or identical to the primary session.
 */
export function buildSplitSessionHash(
  primary: SplitSessionRef,
  split?: SplitSessionRef | null,
): string {
  const base = `#/session/${encodeURIComponent(primary.agentType)}/${encodeURIComponent(primary.id)}`
  if (!split || !split.agentType || !split.id || isSameSplitSession(primary, split)) {
    return base
  }
  return `${base}?split=${formatSplitParam(split)}`
}

/**
 * Parses a `#/session/<agent>/<id>[?split=<agent2>:<id2>]` hash into primary + optional split.
 */
export function parseSplitSessionHash(
  hash: string,
): { primary: SplitSessionRef; split: SplitSessionRef | null } | null {
  if (!hash.startsWith('#/session/')) return null
  const rest = hash.slice('#/session/'.length)
  const qIdx = rest.indexOf('?')
  const pathPart = qIdx >= 0 ? rest.slice(0, qIdx) : rest
  const queryPart = qIdx >= 0 ? rest.slice(qIdx + 1) : ''

  const slash = pathPart.indexOf('/')
  if (slash <= 0) return null
  const rawAgent = pathPart.slice(0, slash)
  const rawId = pathPart.slice(slash + 1)
  if (!rawAgent || !rawId || rawId.includes('/')) return null

  let agentType: string
  let id: string
  try {
    agentType = decodeURIComponent(rawAgent)
    id = decodeURIComponent(rawId)
  } catch {
    return null
  }
  if (!agentType || !id) return null

  const primary: SplitSessionRef = { agentType, id }
  const parsedSplit = queryPart ? parseSplitFromQueryString(queryPart) : null
  const split = parsedSplit && !isSameSplitSession(primary, parsedSplit) ? parsedSplit : null
  return { primary, split }
}

/**
 * Resolves the next primary/split pair when opening a session into Split View:
 * - If no primary session is open, opens target as primary.
 * - If target matches primary, keeps primary without duplicating it into split.
 * - Otherwise keeps primary on the left and opens target in the right split pane.
 */
export function openSplitPair(
  primary: SplitSessionRef | null,
  target: SplitSessionRef,
): { primary: SplitSessionRef; split: SplitSessionRef | null } {
  const cleanTarget: SplitSessionRef = {
    id: target.id.trim(),
    agentType: target.agentType.trim(),
  }
  if (!primary || !primary.id) {
    return { primary: cleanTarget, split: null }
  }
  if (isSameSplitSession(primary, cleanTarget)) {
    return { primary, split: null }
  }
  return { primary, split: cleanTarget }
}

/** Swaps primary (left) and split (right) panes when both are present. */
export function swapSplitPair(
  primary: SplitSessionRef | null,
  split: SplitSessionRef | null,
): { primary: SplitSessionRef | null; split: SplitSessionRef | null } {
  if (!primary || !split) return { primary, split }
  return { primary: split, split: primary }
}

/** Promotes the right split pane to become the sole primary session. */
export function promoteSplitToPrimary(
  primary: SplitSessionRef | null,
  split: SplitSessionRef | null,
): { primary: SplitSessionRef | null; split: null } {
  if (!split) return { primary, split: null }
  return { primary: split, split: null }
}

export interface CompactToolbarLayout {
  showMetaSummaryInline: boolean
  showTurnCounterInline: boolean
  showAssistantInline: boolean
  showCollabInline: boolean
  showNavPanelsInline: boolean
  showResumeInline: boolean
  showFindInline: boolean
  showViewSwitchInline: boolean
  allowRecordStatusInline: boolean
}

/**
 * Progressive disclosure breakpoints for ReplayView's session-toolbar so left
 * and right control clusters never overlap or clip even in narrow split panes
 * (e.g., 25%-75% split at 1280px-1440px). Overflowed controls move into the
 * `session-toolbar-more` menu.
 */
export function computeCompactToolbarLayout(
  toolbarWidth: number | null,
  isSplitPane: boolean,
): CompactToolbarLayout {
  // Before the first ResizeObserver tick in split mode, assume a compact 560px
  // pane so there is never an initial-frame collision.
  const width = toolbarWidth !== null && toolbarWidth > 0
    ? toolbarWidth
    : (isSplitPane ? 560 : 1200)

  const showNavPanelsInline = width >= 940
  const showResumeInline = showNavPanelsInline ? width >= 1040 : width >= 720

  return {
    showMetaSummaryInline: width >= 1100,
    showTurnCounterInline: width >= 1060,
    showCollabInline: width >= 1040,
    showAssistantInline: width >= 1080,
    showNavPanelsInline,
    showResumeInline,
    showFindInline: width >= 500,
    showViewSwitchInline: width >= 340,
    allowRecordStatusInline: width >= 460,
  }
}

export interface PaneShortcutOwnershipInput {
  isSecondaryPane: boolean
  targetInPane: boolean
  targetInSecondaryPane: boolean
}

/**
 * Determines whether a ReplayView pane owns a document-capture keyboard
 * shortcut (`Ctrl+F`, `Ctrl+C`, etc.) when Split View may be active:
 * - Secondary pane handles events targeting inside its own DOM subtree only.
 * - Primary pane handles events targeting outside `[data-testid="split-secondary-pane"]`.
 */
export function paneOwnsShortcutTarget(input: PaneShortcutOwnershipInput): boolean {
  if (input.isSecondaryPane) return input.targetInPane
  return !input.targetInSecondaryPane
}

