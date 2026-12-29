// Pure model helpers for the Unified Command Palette (Ctrl+Shift+P / ⌘⇧P):
// fuzzy matching, grouping, keyboard navigation, and platform shortcut formatting.

export type CommandGroupId = 'session' | 'split' | 'workspace'

export interface CommandPaletteItem {
  id: string
  group: CommandGroupId
  label: string
  description?: string
  keywords?: string[]
  shortcut?: string
  disabled?: boolean
  onSelect: () => void
}

export interface CommandPaletteGroup {
  id: CommandGroupId
  items: CommandPaletteItem[]
}

export interface FilteredCommandPalette {
  groups: CommandPaletteGroup[]
  flatItems: CommandPaletteItem[]
}

export const DEFAULT_COMMAND_GROUP_ORDER: readonly CommandGroupId[] = [
  'session',
  'split',
  'workspace',
]

export function commandPaletteShortcut(isMac: boolean): string {
  return isMac ? '⌘⇧P' : 'Ctrl+Shift+P'
}

export function isCommandPaletteHotkey(event: {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
  altKey: boolean
  isComposing?: boolean
  repeat?: boolean
}): boolean {
  if (event.isComposing || event.repeat || event.altKey || !event.shiftKey) return false
  if (!(event.ctrlKey || event.metaKey)) return false
  return event.key === 'p' || event.key === 'P'
}

function normalizeText(value: string): string {
  return value.trim().toLowerCase()
}

function isWordBoundary(text: string, index: number): boolean {
  if (index <= 0) return true
  const prev = text[index - 1]
  return prev === ' ' || prev === '-' || prev === '_' || prev === '/' || prev === ':' || prev === '('
}

/**
 * Scores a single token against a candidate string using exact, prefix,
 * substring, and ordered-subsequence fuzzy matching. Returns null on no match.
 */
export function fuzzyScoreText(text: string, rawToken: string): number | null {
  const token = normalizeText(rawToken)
  if (!token) return 0
  const haystack = text.toLowerCase()
  if (!haystack) return null

  if (haystack === token) return 1000
  if (haystack.startsWith(token)) return 800 - (haystack.length - token.length) * 0.1

  const subIndex = haystack.indexOf(token)
  if (subIndex >= 0) {
    const boundaryBonus = isWordBoundary(haystack, subIndex) ? 80 : 0
    return 550 + boundaryBonus - subIndex * 1.5 - (haystack.length - token.length) * 0.05
  }

  // Ordered subsequence fuzzy match (e.g. "tgsb" -> "Toggle Sidebar").
  let score = 120
  let searchFrom = 0
  let prevMatchIndex = -2
  let consecutive = 0

  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i]
    const found = haystack.indexOf(ch, searchFrom)
    if (found < 0) return null

    if (found === prevMatchIndex + 1) {
      consecutive += 1
      score += 24 + consecutive * 6
    } else {
      consecutive = 0
      const gap = prevMatchIndex >= 0 ? found - prevMatchIndex - 1 : found
      score -= Math.min(gap * 1.5, 25)
    }

    if (isWordBoundary(haystack, found)) {
      score += 32
    }

    prevMatchIndex = found
    searchFrom = found + 1
  }

  // Prefer tighter overall matches.
  score -= (haystack.length - token.length) * 0.15
  return Math.max(1, score)
}

/**
 * Scores a command item against a user query.
 * Multi-word queries require every whitespace-separated token to match at least
 * one searchable field (label, description, keywords, or shortcut).
 */
export function scoreCommandItem(
  item: Pick<CommandPaletteItem, 'label' | 'description' | 'keywords' | 'shortcut'>,
  rawQuery: string,
): number | null {
  const normalized = normalizeText(rawQuery)
  if (!normalized) return 1

  const tokens = normalized.split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return 1

  const keywordList = item.keywords ?? []
  const description = item.description ?? ''
  const shortcut = item.shortcut ?? ''

  let total = 0
  for (const token of tokens) {
    let best: number | null = null

    const labelScore = fuzzyScoreText(item.label, token)
    if (labelScore !== null) {
      best = labelScore * 1.4
    }

    for (const kw of keywordList) {
      const kwScore = fuzzyScoreText(kw, token)
      if (kwScore !== null) {
        const weighted = kwScore * 1.05
        if (best === null || weighted > best) best = weighted
      }
    }

    if (description) {
      const descScore = fuzzyScoreText(description, token)
      if (descScore !== null) {
        const weighted = descScore * 0.85
        if (best === null || weighted > best) best = weighted
      }
    }

    if (shortcut) {
      const scScore = fuzzyScoreText(shortcut, token)
      if (scScore !== null) {
        const weighted = scScore * 0.7
        if (best === null || weighted > best) best = weighted
      }
    }

    if (best === null) return null
    total += best
  }

  // Bonus when the full query matches the label directly.
  if (tokens.length > 1) {
    const fullLabel = fuzzyScoreText(item.label, normalized)
    if (fullLabel !== null) total += fullLabel * 0.5
  }

  return total
}

/**
 * Filters, ranks, and groups command palette items while preserving stable
 * ordering on ties and omitting empty groups.
 */
export function filterAndGroupCommands(
  items: readonly CommandPaletteItem[],
  query: string,
  groupOrder: readonly CommandGroupId[] = DEFAULT_COMMAND_GROUP_ORDER,
): FilteredCommandPalette {
  const hasQuery = normalizeText(query).length > 0
  const scoredByGroup = new Map<CommandGroupId, { item: CommandPaletteItem; score: number; index: number }[]>()

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    const score = scoreCommandItem(item, query)
    if (score === null) continue
    const bucket = scoredByGroup.get(item.group)
    if (bucket) {
      bucket.push({ item, score, index: i })
    } else {
      scoredByGroup.set(item.group, [{ item, score, index: i }])
    }
  }

  const groups: CommandPaletteGroup[] = []
  const flatItems: CommandPaletteItem[] = []

  for (const groupId of groupOrder) {
    const bucket = scoredByGroup.get(groupId)
    if (!bucket || bucket.length === 0) continue
    if (hasQuery) {
      bucket.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score
        return a.index - b.index
      })
    }
    const groupItems = bucket.map(entry => entry.item)
    groups.push({ id: groupId, items: groupItems })
    flatItems.push(...groupItems)
  }

  return { groups, flatItems }
}

export type CommandNavKey = 'ArrowDown' | 'ArrowUp' | 'Home' | 'End'

/**
 * Computes the next enabled command index for keyboard navigation, wrapping
 * cleanly on ArrowDown/ArrowUp and skipping disabled items.
 */
export function nextCommandIndex(
  items: readonly Pick<CommandPaletteItem, 'disabled'>[],
  currentIndex: number,
  key: CommandNavKey,
): number {
  const len = items.length
  if (len === 0) return -1

  const enabledIndices: number[] = []
  for (let i = 0; i < len; i += 1) {
    if (!items[i].disabled) enabledIndices.push(i)
  }
  if (enabledIndices.length === 0) return -1

  if (key === 'Home') return enabledIndices[0]
  if (key === 'End') return enabledIndices[enabledIndices.length - 1]

  if (key === 'ArrowDown') {
    if (currentIndex < 0 || currentIndex >= len) return enabledIndices[0]
    for (let step = 1; step <= len; step += 1) {
      const idx = (currentIndex + step) % len
      if (!items[idx].disabled) return idx
    }
    return enabledIndices[0]
  }

  // ArrowUp
  if (currentIndex < 0 || currentIndex >= len) return enabledIndices[enabledIndices.length - 1]
  for (let step = 1; step <= len; step += 1) {
    const idx = (currentIndex - step + len) % len
    if (!items[idx].disabled) return idx
  }
  return enabledIndices[enabledIndices.length - 1]
}
