export const NARROW_TOOLBAR_BREAKPOINT_PX = 960
export const TOAST_AUTO_DISMISS_MS = 3000
export const HOVER_INTENT_DELAY_MS = 120

export type CapHintKind = 'missing' | 'estimated' | 'unsupported' | 'calm'
export type ReplayViewMode = 'terminal' | 'analytics'
export type ToolbarOverflowItemKind = 'recordStatus' | 'gitEvidence' | 'export'
export type ToolbarNoticeKind = 'success' | 'info' | 'error'

export interface ToolbarNotice {
  id: number
  kind: ToolbarNoticeKind
  message: string
}

export interface ToolbarDisclosureInput {
  recordState: string
  capHintKind: CapHintKind
  viewMode: ReplayViewMode
  toolbarWidth: number | null
}

export interface ToolbarDisclosure {
  isRecordHealthy: boolean
  isCapCalm: boolean
  isFullyHealthy: boolean
  showRecordStatusInline: boolean
  showCapWarningBadge: boolean
  showGitEvidenceInline: boolean
  showTerminalControls: boolean
  overflowItems: ToolbarOverflowItemKind[]
}

export function formatSessionToolbarTitle(session: {
  name?: string | null
  repository?: string | null
  id: string
}): string {
  const name = session.name?.trim()
  if (name) return name
  const repo = session.repository?.trim()
  if (repo) return repo
  return session.id.slice(0, 8)
}

export function isRecordStatusHealthy(state: string): boolean {
  return state === 'complete' || state === 'healthy'
}

export function computeToolbarDisclosure(input: ToolbarDisclosureInput): ToolbarDisclosure {
  const isRecordHealthy = isRecordStatusHealthy(input.recordState)
  const isCapCalm = input.capHintKind === 'calm'
  const isFullyHealthy = isRecordHealthy && isCapCalm
  const showRecordStatusInline = !isRecordHealthy
  const showCapWarningBadge = !isCapCalm
  const isNarrow = input.toolbarWidth !== null && input.toolbarWidth > 0 && input.toolbarWidth < NARROW_TOOLBAR_BREAKPOINT_PX
  const showGitEvidenceInline = !isNarrow
  const showTerminalControls = input.viewMode === 'terminal'
  const overflowItems: ToolbarOverflowItemKind[] = []
  if (!showRecordStatusInline) overflowItems.push('recordStatus')
  if (!showGitEvidenceInline) overflowItems.push('gitEvidence')
  overflowItems.push('export')
  return {
    isRecordHealthy,
    isCapCalm,
    isFullyHealthy,
    showRecordStatusInline,
    showCapWarningBadge,
    showGitEvidenceInline,
    showTerminalControls,
    overflowItems,
  }
}

export interface SearchTargetInput<TMatch = unknown> {
  sessionId: string | null
  agentType: string | null
  searchQuery?: string
  match?: TMatch
}

export interface ResolvedSearchTarget<TMatch = unknown> {
  sessionId: string
  agentType: string
  query: string
  match?: TMatch
}

export function resolveSearchTarget<TMatch = unknown>(
  input: SearchTargetInput<TMatch>,
): ResolvedSearchTarget<TMatch> | null {
  const query = input.searchQuery?.trim() ?? ''
  if (!input.sessionId || !input.agentType || !query) return null
  return {
    sessionId: input.sessionId,
    agentType: input.agentType,
    query,
    match: input.match,
  }
}

export function shouldAutoDismissNotice(kind: ToolbarNoticeKind): boolean {
  return kind === 'success' || kind === 'info'
}

export interface HoverIntentTimers<THandle = ReturnType<typeof setTimeout>> {
  schedule: (fn: () => void, ms: number) => THandle
  cancel: (handle: THandle) => void
}

const defaultTimers: HoverIntentTimers = {
  schedule: (fn, ms) => setTimeout(fn, ms),
  cancel: handle => clearTimeout(handle),
}

export interface HoverIntentController {
  hoverRow: (nextIndex: number, currentActiveIndex: number) => void
  selectImmediate: (nextIndex: number) => void
  cancel: () => void
  hasPending: () => boolean
}

export function createHoverIntentController<THandle = ReturnType<typeof setTimeout>>(
  onCommit: (index: number) => void,
  delayMs = HOVER_INTENT_DELAY_MS,
  timers: HoverIntentTimers<THandle> = defaultTimers as unknown as HoverIntentTimers<THandle>,
): HoverIntentController {
  let pending: THandle | null = null

  const cancel = () => {
    if (pending !== null) {
      timers.cancel(pending)
      pending = null
    }
  }

  const hoverRow = (nextIndex: number, currentActiveIndex: number) => {
    cancel()
    if (nextIndex === currentActiveIndex) return
    if (currentActiveIndex < 0) {
      onCommit(nextIndex)
      return
    }
    pending = timers.schedule(() => {
      pending = null
      onCommit(nextIndex)
    }, delayMs)
  }

  const selectImmediate = (nextIndex: number) => {
    cancel()
    onCommit(nextIndex)
  }

  return {
    hoverRow,
    selectImmediate,
    cancel,
    hasPending: () => pending !== null,
  }
}

export interface MenuNavItem {
  disabled?: boolean
}

export type MenuNavKey = 'ArrowDown' | 'ArrowUp' | 'Home' | 'End'

export function nextEnabledMenuIndex(
  items: readonly MenuNavItem[],
  currentIndex: number,
  key: MenuNavKey,
): number {
  const count = items.length
  if (count === 0) return -1

  const firstEnabled = () => items.findIndex(item => !item.disabled)
  const lastEnabled = () => {
    for (let i = count - 1; i >= 0; i -= 1) {
      if (!items[i].disabled) return i
    }
    return -1
  }

  if (key === 'Home') return firstEnabled()
  if (key === 'End') return lastEnabled()

  if (key === 'ArrowDown') {
    if (currentIndex < 0 || currentIndex >= count) return firstEnabled()
    for (let step = 1; step <= count; step += 1) {
      const idx = (currentIndex + step) % count
      if (!items[idx].disabled) return idx
    }
    return -1
  }

  if (currentIndex < 0 || currentIndex >= count) return lastEnabled()
  for (let step = 1; step <= count; step += 1) {
    const idx = (currentIndex - step + count) % count
    if (!items[idx].disabled) return idx
  }
  return -1
}

export const TERMINAL_MENU_SECTION_KEYS = {
  file: 'menu.section.file',
  navigation: 'menu.section.navigation',
  selection: 'menu.section.selection',
  session: 'menu.section.session',
  folding: 'menu.section.folding',
} as const

export function copyShortcutLabel(isMac: boolean): string {
  return isMac ? '⌘C' : 'Ctrl+C'
}
