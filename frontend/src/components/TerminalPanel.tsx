import { useEffect, useRef, useState } from 'react'
import { Terminal, type IBuffer, type IDecoration, type IMarker } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { WebglAddon } from '@xterm/addon-webgl'
import { fetchRenderANSI, streamRenderANSI } from '../api'
import { extractPathsAt, pathAtTextOffset } from '../filePathDetection'
import { getBufferLineFromXtermCoords, getMarkerOffsetForBufferLine, terminalCellColumnToTextOffset, terminalTextRangeToCellRange, type TerminalCellRange, type TerminalTextRange } from '../terminalInteractionGeometry'
import {
  TERMINAL_CLICK_DRAG_THRESHOLD_PX,
  beginTerminalPointerPress,
  captureTerminalSelectionSnapshot,
  planStickyBarJump,
  recordTerminalPointerMove,
  recordTerminalSelectionMutation,
  resolveStickyUserBarTargets,
  shouldSuppressTerminalClick,
  type StickyJumpAnchorState,
  type TerminalPointerPressState,
} from '../terminalClickGuard'
import {
  STICKY_NEXT_BAR_RIGHT_CLEARANCE_PX,
  createTerminalPendingClickCoordinator,
  shouldShowBottomStickyNextBar,
} from '../terminalPendingClick'
import type { ScrollMetrics } from '../minimapGeometry'
import { createFrameBatcher } from '../scrollSync'
import { TERMINAL_LINE_HEIGHT, resolveMatcherTooltip, type TerminalActivateMeta, type TerminalContextMenuEvent, type TerminalControl, type TerminalLineMatcher, type TerminalSearchOptions, type UserHighlightRange } from '../terminalControl'
import { DEFAULT_TERMINAL_SCROLLBACK, ensureTerminalScrollback, estimateRenderedLineCount } from '../terminalScrollback'
import { countTerminalMatches, findTerminalMatch, selectionTextMatchesQuery } from '../terminalSearchCount'
import { composeFoldView, foldSuccessorKeys, type FoldRange, type FoldView } from '../terminalFolds'
import { captureViewportAnchor, resolveViewportAnchor, type ViewportAnchor } from '../viewportAnchor'
import { onBannerColorChange, terminalTheme, useIsDark } from '../terminalTheme'
import {
  getTerminalFontStack,
  useTerminalFont,
  useTerminalFontSize,
} from '../fontPrefs'
import { useI18n } from '../i18n'

// Text the backend renders for any agent turn still in progress; the frontend
// finds this row and overlays a spinning hourglass. Keep in sync with the
// formatter's "in_progress" case.
const PROGRESS_ROW_TEXT = '推理中…'
// The live progress row sits at the transcript tail; only scan this many rows
// up from the bottom to find it (historical sessions have none).
const PROGRESS_SCAN_ROWS = 400
// Follow-mode button rendered to the right of the hourglass on the
// in-progress row (backend renders "  推理中…": 2 spaces + 6 cells of 推理中 +
// 1 cell …, so the row text ends at cell 8; the button starts one cell
// later). Shown only while live follow is on; clicking it pauses follow.
const PROGRESS_HINT_X = 10
// Cell width of PROGRESS_HINT_TEXT (CJK glyphs are double-width), plus slack
// for the button padding so the last glyph never clips.
const PROGRESS_HINT_CELLS = 32

// Diagnostic instrumentation for the intermittent "scroll → blank screen,
// recovers after a few clicks" symptom. Logs are prefixed [si-term] so they
// can be filtered in DevTools. This is observation only — no behaviour
// change — so the cause can be pinned down before fixing.
//
// The blank symptom has only been seen on Windows (chrys/opencode sessions
// there), so every debug line carries a platform tag (win32 / darwin / linux)
// and a captured log stream is self-identifying. On Windows the likely root
// causes differ from Linux/macOS: WebGL2 repaint timing after wheel/HiDPI
// scale changes behaves differently, selection styling forces a canvas
// redraw that may not re-blit glyph-atlas rows, and ResizeObserver can
// briefly report a 0×0 content rect mid-scroll. The platform tag plus the
// existing scroll/resize/resize-zero-detected/selection-change lines let a
// recorded Windows-only repro reveal which path is the trigger.
//
// Auto-enable on Windows so a repro doesn't require typing anything first;
// other platforms still need localStorage.setItem('si-term-debug','1') to
// avoid spamming Linux/macOS users. To silence the Windows auto-enable,
// localStorage.setItem('si-term-debug','0').
//
// Best-effort platform tag. navigator.userAgentData is the modern source
// but absent from this lib.dom.dts; read via a shallow cast, fall back to UA
// sniff. Only used for labelling/gating debug logs, never for behaviour.
const TEMP_PLATFORM: string = (() => {
  if (typeof navigator === 'undefined') return 'unknown'
  const ua = navigator.userAgent || ''
  const aud = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData
  const low = (aud?.platform ?? '').toLowerCase()
  if (low === 'windows' || /windows/i.test(ua)) return 'win32'
  if (low === 'macos' || /mac/i.test(ua)) return 'darwin'
  if (low === 'linux' || /linux|X11/i.test(ua)) return 'linux'
  return ua || 'unknown'
})()
const TERM_DEBUG = (() => {
  if (typeof localStorage === 'undefined') return false
  const flag = localStorage.getItem('si-term-debug')
  if (flag === '1') return true
  if (flag === '0') return false
  return TEMP_PLATFORM === 'win32'
})()
// 跳转落点高亮的闪烁次数：localStorage.setItem('si-jump-flash-pulses', 'N') 可配，默认 2 次。
function getJumpFlashPulses(): number {
  if (typeof localStorage === 'undefined') return 2
  const n = parseInt(localStorage.getItem('si-jump-flash-pulses') ?? '', 10)
  return Number.isFinite(n) && n >= 1 && n <= 10 ? n : 2
}

// Match si-jump-flash keyframes peak (app.css). Used only when the OS asks
// for reduced motion so we can approximate the pulse without CSS animation.
const JUMP_FLASH_BG = 'rgba(37, 99, 235, 0.32)'

function prefersReducedMotion(): boolean {
  if (typeof matchMedia !== 'function') return false
  try {
    return matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

function dbg(tag: string, info?: Record<string, unknown>) {
  if (!TERM_DEBUG) return
  const t = (performance.now() / 1000).toFixed(3)
  const payload = { platform: TEMP_PLATFORM, ...(info ?? {}) }
  console.debug('[si-term]', t, tag, payload)
}

interface Props {
  sessionId: string
  agentType?: string
  folds?: FoldRange[]
  // Comma-separated message kinds that get an HH:MM:SS prefix (backend "ts"
  // render option). Changing it re-renders the terminal from scratch.
  tsKinds?: string
  // Live follow (tail -f): when true, content refreshes always pin the
  // viewport to the bottom even if the user was scrolled up. Only meaningful
  // for active sessions; ReplayView gates the toggle on isSessionLive.
  followOutput?: boolean
  // Invoked by the follow-pause button next to the hourglass decoration so
  // the user can stop following without reaching for the header toolbar.
  onFollowDisable?: () => void
  // One-shot buffer line to land on after the first write, used when
  // revisiting a session with follow off (the position the user left at).
  // Ignored when follow is on — the tail pin wins. Read once at mount.
  initialScrollLine?: number | null
  // Content-stable anchor (original logical line + wrap offset) to land on
  // after the first write. Wins over initialScrollLine: display rows drift
  // with fold state and re-wraps, logical lines do not. Read once at mount.
  initialViewportAnchor?: ViewportAnchor | null
  // Cleanup-time report of the final reading position, so the parent can
  // restore it across a full remount (analytics detour, session switch).
  // sessionId is echoed back so a switch can't misattribute the outgoing
  // session's anchor to the incoming one.
  onSaveViewportAnchor?: (sessionId: string, anchor: ViewportAnchor) => void
  // Initial-render streaming state for the header status chip: true from
  // mount until the first write completes (or fails).
  onLoadingChange?: (loading: boolean) => void
  onFoldChange?: () => void
  // Path-bearing fold headers (e.g. ◆ write … /path): open file menu instead
  // of only toggling the fold. foldKey is set so the menu can still expand.
  onFoldPathActivate?: (bufLine: number, meta: TerminalActivateMeta) => void
  onContextMenu?: (e: TerminalContextMenuEvent) => void
  onScrollMetrics?: (m: ScrollMetrics) => void
  onColsReady?: (cols: number) => void
  controlRef?: React.MutableRefObject<TerminalControl | null>
  // Cached positions.total_lines, when known, so scrollback can grow before
  // the first large write instead of after xterm has already trimmed the top.
  expectedLines?: number
  // User-message ranges (from positions API) to highlight with a background
  // decoration. Re-applied after every buffer rewrite / fold change so the
  // highlight tracks the rows as display rows shift.
  userPositions?: UserHighlightRange[]
  // Click handler for the sticky top user-message bar: jump back to the
  // user message that has been scrolled past. Receives original render rows
  // + logical start so the jump resolves through xterm's wrap state.
  onJumpToUserMessage?: (lineStart: number, logicalStart?: number) => void
}

async function waitForTerminalFont(fontFamily: string, fontSize: number) {
  if (!document.fonts?.load) return
  try {
    await Promise.race([
      document.fonts.load(`400 ${fontSize}px ${fontFamily}`).then(() => document.fonts.ready),
      new Promise<void>((resolve) => setTimeout(resolve, 2000)),
    ])
  } catch {
    // Ignore load failures; the fallback font stack will render immediately.
  }
}

type InteractionEntry = {
  matcher: TerminalLineMatcher<unknown>
  data: unknown
  matchIndex: number
  /** null means this match intentionally owns the whole row. */
  textRange: TerminalTextRange | null
  /** null means this match intentionally owns the whole row. */
  cellRange: TerminalCellRange | null
  /** Text the matcher was given: a soft-wrapped group joined into one line. */
  scannedText?: string
  /** Match range inside `scannedText`; spans display rows when the token wraps. */
  scannedRange?: TerminalTextRange
}
type XtermCoreWithMouse = {
  screenElement?: HTMLElement
  _mouseService?: {
    getCoords?: (
      event: MouseEvent,
      element: HTMLElement,
      colCount: number,
      rowCount: number,
      isSelection?: boolean,
    ) => [number, number] | undefined
  }
}

export default function TerminalPanel({ sessionId, agentType, folds, tsKinds = '', followOutput = false, onFollowDisable, initialScrollLine = null, initialViewportAnchor = null, onSaveViewportAnchor, onLoadingChange, onFoldChange, onFoldPathActivate, onContextMenu, onScrollMetrics, onColsReady, controlRef, expectedLines, userPositions, onJumpToUserMessage }: Props) {
  const { t } = useI18n()
  const translatorRef = useRef(t)
  const containerRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const onScrollMetricsRef = useRef(onScrollMetrics)
  onScrollMetricsRef.current = onScrollMetrics
  const onColsReadyRef = useRef(onColsReady)
  onColsReadyRef.current = onColsReady
  const onJumpToUserMessageRef = useRef(onJumpToUserMessage)
  onJumpToUserMessageRef.current = onJumpToUserMessage
  // userPositions is read inside the mount effect's closures (which run once
  // per sessionId) so a ref keeps the latest ranges without re-mounting.
  // A version token bumps whenever the value changes so the mount effect can
  // re-apply highlight decorations without a full buffer rewrite.
  const userPositionsRef = useRef<UserHighlightRange[]>(userPositions ?? [])
  const userPositionsVersionRef = useRef(0)
  const userPositionsPrevRef = useRef<UserHighlightRange[] | undefined>(userPositions)
  if (userPositions !== userPositionsPrevRef.current) {
    userPositionsPrevRef.current = userPositions
    userPositionsRef.current = userPositions ?? []
    userPositionsVersionRef.current++
  }
  const isDark = useIsDark()
  const terminalFont = useTerminalFont()
  const terminalFontSize = useTerminalFontSize()
  const terminalFontFamily = getTerminalFontStack(terminalFont)
  const isDarkRef = useRef(isDark)
  isDarkRef.current = isDark
  // WebGL renderer degraded to the DOM fallback (no hardware acceleration /
  // WebGL2 unavailable / context lost). The DOM renderer can't hold CJK
  // box-drawing borders in alignment (the terminal font has no CJK glyphs, so
  // Chinese falls back to a system font whose advance isn't exactly 2 cells),
  // so we surface a dismissible hint. WebGL users never see it.
  const [webglDegraded, setWebglDegraded] = useState(false)
  // Show the loading overlay until the selected session's first visible
  // terminal rows are painted, including on an in-place session switch.
  const [awaitingFirstPaint, setAwaitingFirstPaint] = useState(true)
  // Ref mirror read inside the mount effect's write callbacks (the state
  // itself would be stale there).
  const awaitingFirstPaintRef = useRef(true)
  const [warnDismissed, setWarnDismissed] = useState(
    () => localStorage.getItem('si-webgl-warn-dismissed') === '1',
  )
  const agentTypeRef = useRef(agentType)
  agentTypeRef.current = agentType
  const foldsRef = useRef<FoldRange[]>(folds ?? [])
  foldsRef.current = folds ?? []
  const onFoldChangeRef = useRef(onFoldChange)
  onFoldChangeRef.current = onFoldChange
  const onContextMenuRef = useRef(onContextMenu)
  onContextMenuRef.current = onContextMenu
  const onFoldPathActivateRef = useRef(onFoldPathActivate)
  onFoldPathActivateRef.current = onFoldPathActivate
  const onFollowDisableRef = useRef(onFollowDisable)
  onFollowDisableRef.current = onFollowDisable
  // Read once at mount (revisit restore); not a mount-effect dep.
  const initialScrollLineRef = useRef(initialScrollLine)
  initialScrollLineRef.current = initialScrollLine
  const initialViewportAnchorRef = useRef(initialViewportAnchor)
  initialViewportAnchorRef.current = initialViewportAnchor
  const onSaveViewportAnchorRef = useRef(onSaveViewportAnchor)
  onSaveViewportAnchorRef.current = onSaveViewportAnchor
  const onLoadingChangeRef = useRef(onLoadingChange)
  onLoadingChangeRef.current = onLoadingChange
  // Anchor captured by the previous mount's cleanup. Survives effect re-runs
  // (font family/size change) where the component instance — and this ref —
  // lives on; a full unmount (analytics detour) reports through
  // onSaveViewportAnchor instead.
  const remountAnchorRef = useRef<ViewportAnchor | null>(null)
  // Live follow is read from a ref inside refreshContent so toggling does not
  // remount the terminal; only the next live-tail poll needs the new value.
  const followOutputRef = useRef(followOutput)
  followOutputRef.current = followOutput
  const expectedLinesRef = useRef(expectedLines ?? 0)
  expectedLinesRef.current = expectedLines ?? 0
  // Assigned inside the mount effect; invoked on either follow edge: the
  // rising edge leaves open-at-top mode and jumps to the tail, and both
  // edges re-apply the follow-pause chip next to the hourglass (created on
  // rise, disposed on fall).
  const followWakeRef = useRef<((on: boolean) => void) | null>(null)
  const prevFollowRef = useRef(followOutput)
  useEffect(() => {
    if (followOutput !== prevFollowRef.current) followWakeRef.current?.(followOutput)
    prevFollowRef.current = followOutput
  }, [followOutput])
  // Assigned inside the mount effect once the terminal is live; the folds
  // prop effect below routes updated fold ranges into that closure.
  const applyFoldsRef = useRef<((folds: FoldRange[]) => void) | null>(null)
  // Same pattern for user-message highlights: the mount effect owns the
  // decoration closures; this ref lets the userPositions effect re-apply
  // them without re-mounting the terminal.
  const applyUserHighlightsRef = useRef<(() => void) | null>(null)
  const relocalizeTerminalRef = useRef<(() => void) | null>(null)
  // Latest sessionId prop for the mount effect (which no longer remounts on
  // session switch) and the in-place switch hook it installs.
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId
  const switchSessionRef = useRef<((nextSessionId: string) => void) | null>(null)

  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    // Session the live buffer/effect currently belongs to; updated in place by
    // switchSessionRef so a session switch keeps the terminal mounted.
    let activeSessionId = sessionIdRef.current

    const agent = agentTypeRef.current || ""
    // Grok native TUI is very compact; use denser line height only for it
    // (global changes to row height affect all agents, so keep agent-specific).
    const lineH = agent === "grok" ? 1.05 : 1.2
    const term = new Terminal({
      theme: terminalTheme(isDarkRef.current, agentTypeRef.current),
      fontFamily: terminalFontFamily,
      fontSize: terminalFontSize,
      lineHeight: lineH,
      allowProposedApi: true,
      scrollback: DEFAULT_TERMINAL_SCROLLBACK,
      convertEol: true,
      disableStdin: true,
      screenReaderMode: false,
      drawBoldTextInBrightColors: false,
    })
    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    // All-match decorations only (navigation never uses these). Keep the cap
    // low: each hit is a DOM marker and 8k+ line sessions thrash past ~50.
    const SEARCH_HIGHLIGHT_LIMIT = 50
    const searchAddon = new SearchAddon({ highlightLimit: SEARCH_HIGHLIGHT_LIMIT })
    term.loadAddon(searchAddon)
    termRef.current = term
    // Raise xterm scrollback before a write can overflow the ring buffer.
    // Minimap / positions use the full render's line count; if the buffer
    // trims the top, those two coordinate spaces drift and the viewport
    // indicator stops tracking.
    const growScrollback = (neededLines: number) => {
      ensureTerminalScrollback(term, Math.max(neededLines, expectedLinesRef.current))
    }

    // True when s carries characters the terminal will actually draw (ANSI
    // control sequences and whitespace don't paint anything visible). Built
    // through the RegExp constructor so lint's no-control-regex (regex
    // literals) does not fire.
    // String.fromCharCode(27) keeps the ESC byte out of a regex literal so
    // lint's no-control-regex rule (which also inspects RegExp constructor
    // calls with statically known patterns) stays quiet.
    const esc = String.fromCharCode(27)
    const ansiSequenceRe = new RegExp(esc + '\\[[0-9;?]*[a-zA-Z]', 'g')
    const hasVisibleText = (s: string) => /\S/.test(s.replace(ansiSequenceRe, ''))
    // Set when a write carried visible text; the overlay is dropped by the
    // NEXT onRender — i.e. only after xterm has actually painted that text —
    // so the buffer DOM can never be revealed blank.
    let visibleWritePending = false
    const dropFirstPaintOverlay = () => {
      visibleWritePending = false
      if (!awaitingFirstPaintRef.current) return
      awaitingFirstPaintRef.current = false
      setAwaitingFirstPaint(false)
    }

    let disposeOnFirstPaint: { dispose(): void } | null = null
    let disposeOnScroll: { dispose(): void } | null = null
    let disposeOnSelectionChange: { dispose(): void } | null = null
    // DPR-change watcher is created inside the font-ready then() but torn
    // down in the effect cleanup, so the handles live at effect scope.
    let dprWatcher: MediaQueryList | null = null
    let onDprChange: (() => void) | null = null
    let observer: ResizeObserver | null = null
    let metricsBatcher: ReturnType<typeof createFrameBatcher<ScrollMetrics>> | null = null
    let disposed = false
    let currentCols = 0
    let resizeDebounce: ReturnType<typeof setTimeout> | null = null
    let renderAbort: AbortController | null = null
    let renderGeneration = 0
    let initialLoadFrame: number | null = null
    // Safety-net timer for post-rewrite snapshot drop + force-repaint; cleared
    // on unmount so a disposed terminal is never stick/refreshed after switch.
    let finishPaintTimeout: ReturnType<typeof setTimeout> | null = null
    // Coalesces Windows WebGL hard reattach across rapid rewrites (open often
    // does content write then folds recompose within ~70ms — two reattaches
    // flash twice). Cleared on the next writeComposed / unmount.
    let hardRepaintTimer: ReturnType<typeof setTimeout> | null = null
    const HARD_REPAINT_DEBOUNCE_MS = 64
    // Bumps on every writeComposed so a lagging rAF/timeout from rewrite A
    // cannot drop rewrite B's snapshot or scroll a disposed/newer terminal.
    let repaintGeneration = 0

    // Line interaction state
    let lineMatchers: TerminalLineMatcher<unknown>[] = []
    const interactionMap = new Map<number, InteractionEntry[]>()
    // Per-row async validation results ('pending' while in flight) and
    // deduplicated validation promises; cleared on every buffer rescan or
    // session switch since row numbers shift across rewrites.
    const interactionValidity = new Map<InteractionEntry, 'pending' | boolean>()
    const interactionValidationPromises = new Map<InteractionEntry, Promise<boolean>>()
    const pendingClick = createTerminalPendingClickCoordinator({
      validityMap: interactionValidity,
      validationPromises: interactionValidationPromises,
    })

    // Fold state: raw ANSI is kept so collapsed tool-group bodies can be
    // recomposed out of the buffer (xterm has no hide-rows primitive; a fold
    // toggle is a full reset+rewrite, same as the initial load path).
    let rawAnsi = ''
    let foldRanges: FoldRange[] = foldsRef.current
    const collapsedKeys = new Set<string>()
    // Folds default to collapsed: group folds ("▼ Tools (n/m)") show just the
    // group header, tool folds hide each tool's input/output boxes behind the
    // compact header. defaultedKeys records which we've already auto-collapsed
    // so a user's manual expand sticks while folds that first appear (session
    // grew) still start collapsed.
    const defaultedKeys = new Set<string>()
    let foldView: FoldView | null = null
    const toDisplayLine = (n: number) => (foldView ? foldView.toDisplay(n) : n)
    const toOriginalLine = (n: number) => (foldView ? foldView.toOriginal(n) : n)
    // Buffer row of each composed logical line, rebuilt after every rewrite
    // from xterm's own isWrapped flags. Jump targets resolve through logical
    // lines: display-row prediction drifts once the spliced fold badge makes
    // collapsed headers soft-wrap, logical lines cannot.
    let logicalRows: number[] = []
    // Rebuild logicalRows from xterm's own isWrapped flags. Called by the
    // post-write buffer scan and by anchor capture (a cols change reflows the
    // buffer before the debounced re-render reads these rows).
    const refreshLogicalRows = () => {
      const buf = term.buffer.active
      const rows: number[] = []
      for (let i = 0; i < buf.length; i++) {
        if (!buf.getLine(i)?.isWrapped) rows.push(i)
      }
      logicalRows = rows
    }
    const logicalToDisplayLine = (orig: number): number => {
      const composed = foldView ? foldView.toComposedLogical(orig) : orig
      if (logicalRows.length === 0) return composed
      return logicalRows[Math.max(0, Math.min(composed, logicalRows.length - 1))]
    }

    // Viewport anchor capture/restore. Every rewrite trigger that would
    // otherwise park xterm at the tail — fold recompose from live growth,
    // cols-change re-render, font remount, analytics round-trip — captures
    // the reading position in original-logical space first and restores it
    // after the post-write buffer scan rebuilds logicalRows.
    const captureAnchor = (): ViewportAnchor | null => {
      if (!hasWrittenOnce) return null
      // Re-scan, don't reuse the last post-write logicalRows: xterm reflows
      // soft wraps the moment cols change, while the debounced re-render that
      // captures this anchor runs ~150ms later against the reflowed buffer.
      refreshLogicalRows()
      if (logicalRows.length === 0) return null
      const anchor = captureViewportAnchor(
        logicalRows,
        term.buffer.active.viewportY,
        (composed) => (foldView ? foldView.toOriginalLogical(composed) : composed),
      )
      dbg('anchor-capture', {
        ...anchor,
        viewportY: term.buffer.active.viewportY,
        logicalRowCount: logicalRows.length,
        rowText: term.buffer.active.getLine(term.buffer.active.viewportY)?.translateToString(true).slice(0, 30),
      })
      return anchor
    }
    const restoreAnchor = (anchor: ViewportAnchor) => {
      openAtTop = false
      const row = resolveViewportAnchor(
        anchor,
        logicalRows,
        term.buffer.active.length,
        (orig) => (foldView ? foldView.toComposedLogical(orig) : orig),
      )
      term.scrollToLine(row)
      dbg('anchor-restore', {
        ...anchor,
        row,
        viewportY: term.buffer.active.viewportY,
        logicalRowCount: logicalRows.length,
        rowText: term.buffer.active.getLine(row)?.translateToString(true).slice(0, 30),
      })
    }
    // True while the user is (or follow mode keeps them) pinned to the tail;
    // such rewrites re-pin the bottom instead of restoring a stale anchor.
    const isTailPinned = (): boolean =>
      !openAtTop
      && (followOutputRef.current || term.buffer.active.viewportY >= term.buffer.active.baseY)
    let tooltipEl: HTMLDivElement | null = null
    let hoverDecoration: IDecoration | null = null
    let hoverMarker: IMarker | null = null
    let activeHoverLine: number | null = null
    let activeHoverRangeKey: string | null = null

    // Jump-flash state (hoisted so the effect cleanup can dispose it)
    let flashMarkers: IMarker[] = []
    let flashDecorations: IDecoration[] = []
    let flashTimer: ReturnType<typeof setTimeout> | null = null
    // Reduced-motion path schedules hold/gap timers per decoration; clear with flash.
    let flashPulseTimers: ReturnType<typeof setTimeout>[] = []
    const clearFlash = () => {
      if (flashTimer) { clearTimeout(flashTimer); flashTimer = null }
      for (const t of flashPulseTimers) clearTimeout(t)
      flashPulseTimers = []
      flashDecorations.forEach(d => d.dispose())
      flashMarkers.forEach(m => m.dispose())
      flashDecorations = []
      flashMarkers = []
    }

    // Spinning hourglass over a shared "turn in progress" row. One decoration,
    // re-applied after every rewrite so it tracks
    // the row as the buffer changes; disposed when the marker text is gone.
    // A second decoration to its right carries the follow-pause button.
    // NOTE: term.reset() (every writeComposed) discards the buffer WITHOUT
    // disposing its markers, so any decoration anchored to a stale marker
    // keeps rendering over the rewritten content at its old row until
    // disposed — always clear these before a rewrite, not just after.
    let progressDecoration: IDecoration | null = null
    let progressHintDecoration: IDecoration | null = null
    let progressHintElement: HTMLElement | null = null
    let progressMarker: IMarker | null = null
    const disposeProgressHint = () => {
      progressHintDecoration?.dispose()
      progressHintDecoration = null
      progressHintElement = null
    }
    const clearProgress = () => {
      progressDecoration?.dispose()
      disposeProgressHint()
      progressMarker?.dispose()
      progressDecoration = null
      progressMarker = null
    }
    // Follow-pause chip anchored to the progress marker, to the right of the
    // hourglass. Created only while follow is on and disposed the moment it
    // turns off (no visibility hacks — xterm fully owns the element), so the
    // chip can never linger over unrelated rows.
    const applyProgressHint = () => {
      disposeProgressHint()
      if (!followOutputRef.current || !progressMarker || progressMarker.isDisposed) return
      let hintDecoration: IDecoration | undefined
      try {
        hintDecoration = term.registerDecoration({ marker: progressMarker, x: PROGRESS_HINT_X, width: PROGRESS_HINT_CELLS, height: 1, layer: 'top' })
      } catch {
        hintDecoration = undefined
      }
      if (!hintDecoration) return
      hintDecoration.onRender(element => {
        progressHintElement = element
        if (element.dataset.siFollowHint) return // onRender fires per xterm paint
        element.dataset.siFollowHint = '1'
        const bgIdle = 'color-mix(in srgb, var(--accent-green) 15%, transparent)'
        const bgHover = 'color-mix(in srgb, var(--accent-green) 30%, transparent)'
        element.style.pointerEvents = 'auto'
        element.style.cursor = 'pointer'
        element.style.whiteSpace = 'nowrap'
        element.style.borderRadius = '3px'
        element.style.padding = '0 4px'
        element.style.color = 'var(--accent-green)'
        element.style.background = bgIdle
        element.textContent = translatorRef.current('terminal.followingHint')
        element.title = translatorRef.current('terminal.pauseFollow')
        element.addEventListener('mouseenter', () => { element.style.background = bgHover })
        element.addEventListener('mouseleave', () => { element.style.background = bgIdle })
        element.addEventListener('click', e => {
          // Keep the click off the terminal's matcher hit-testing
          // (xterm MouseService would resolve this row/column).
          e.preventDefault()
          e.stopPropagation()
          // Instant feedback — React state (and the follow edge hook, which
          // disposes again) catches up within a frame.
          disposeProgressHint()
          onFollowDisableRef.current?.()
        })
      })
      progressHintDecoration = hintDecoration
    }

    // User-message highlight decorations: one per row of each user prompt
    // range. Re-applied after every rewrite (display rows shift when folds
    // toggle) and whenever userPositions changes (new positions poll).
    let userDecorations: IDecoration[] = []
    let userMarkers: IMarker[] = []
    const clearUserHighlights = () => {
      userDecorations.forEach(d => d.dispose())
      userMarkers.forEach(m => m.dispose())
      userDecorations = []
      userMarkers = []
    }
    // Resolve a user-message position to a buffer row. Prefer logical_start
    // (exact under fold badge wrap drift) but only when the logical line is
    // actually present in the xterm buffer — a live positions snapshot can
    // race ahead of the render, and logicalToDisplayLine clamps out-of-range
    // indices to the last entry, making every out-of-range highlight pile
    // up on the same row. Fall back to display-line mapping (toDisplayLine)
    // which at worst places the marker off-screen rather than on the wrong row.
    const resolveUserRow = (origLine: number, logical?: number): number => {
      if (typeof logical === 'number' && logical < logicalRows.length) {
        return logicalToDisplayLine(logical)
      }
      return toDisplayLine(origLine)
    }
    // Resolve the last buffer row of a user-message range. For the exclusive
    // logical_end supplied by the backend, the final wrapped row is the row
    // immediately before the next logical line (or the buffer tail if this is
    // the last logical line). Falls back to display-line mapping when logical
    // coordinates are unavailable or out of range.
    const resolveUserEndRow = (origLine: number, logical: number | undefined, buf: IBuffer): number => {
      if (typeof logical === 'number') {
        const composed = foldView ? foldView.toComposedLogical(logical) : logical
        if (composed < logicalRows.length) {
          return Math.max(0, logicalRows[composed] - 1)
        }
        return Math.max(0, buf.length - 1)
      }
      return toDisplayLine(origLine)
    }
    // Apply background decorations for every user-message range. Called after
    // scanBuffer/injectFoldRows in every rewrite path and on prop change.
    const injectUserHighlights = () => {
      clearUserHighlights()
      const ranges = userPositionsRef.current
      if (ranges.length === 0) return
      const buf = term.buffer.active
      for (const r of ranges) {
        const startRow = resolveUserRow(r.lineStart, r.logicalStart)
        // logical_end is exclusive on the backend; resolve to the final wrapped
        // buffer row of the user message. Fall back to a single-row highlight
        // when logical coordinates are unavailable.
        const endOrig = typeof r.lineEnd === 'number' ? r.lineEnd : r.lineStart
        const endLogical = typeof r.logicalEnd === 'number' ? r.logicalEnd : r.logicalStart
        const endRow = resolveUserEndRow(endOrig, endLogical, buf)
        const first = Math.max(0, Math.min(startRow, endRow))
        const last = Math.max(startRow, endRow)
        // Skip ranges entirely outside the buffer (e.g. not written yet)
        // so we don't paint a stray highlight at the buffer edge.
        if (first >= buf.length && last >= buf.length) continue
        for (let row = first; row <= last; row++) {
          if (row < 0 || row >= buf.length) continue
          const offset = getMarkerOffsetForBufferLine({
            bufferLine: row,
            baseY: buf.baseY,
            cursorY: buf.cursorY,
          })
          const marker = term.registerMarker(offset)
          if (!marker) continue
          let decoration: IDecoration | undefined
          try {
            decoration = term.registerDecoration({ marker, width: term.cols, height: 1, layer: 'top' })
          } catch {
            marker.dispose()
            continue
          }
          if (!decoration) { marker.dispose(); continue }
          decoration.onRender(element => {
            element.style.pointerEvents = 'none'
            element.style.left = '0'
            element.style.width = '100%'
            element.style.boxSizing = 'border-box'
            // Set background directly (not just via CSS class) so it survives
            // xterm's between-paint element resets. Semi-transparent so the
            // terminal text stays readable through the overlay.
            const bg = isDarkRef.current ? 'rgba(130, 130, 140, 0.18)' : 'rgba(100, 110, 130, 0.22)'
            element.style.background = bg
            element.classList.add('si-user-msg-highlight')
          })
          userMarkers.push(marker)
          userDecorations.push(decoration)
        }
      }
    }
    // Compute the most recent user message that has been fully scrolled past
    // the current viewport top. Returns null when none qualifies. Used by the
    // scroll handler to update the sticky top bar without re-rendering on
    // every pixel scroll — only when the resolved message key changes.
    const computeStickyUserMsg = (): UserHighlightRange | null => {
      const ranges = userPositionsRef.current
      if (ranges.length === 0) return null
      const buf = term.buffer.active
      const viewportTop = buf.viewportY
      // Find the last user range whose last row is strictly above viewportTop.
      // Equal-to-top means the message is still visible — don't sticky it.
      let sticky: UserHighlightRange | null = null
      for (const r of ranges) {
        const endOrig = typeof r.lineEnd === 'number' ? r.lineEnd : r.lineStart
        const endLogical = typeof r.logicalEnd === 'number' ? r.logicalEnd : r.logicalStart
        const endRow = resolveUserEndRow(endOrig, endLogical, buf)
        if (endRow < viewportTop) sticky = r
        else break
      }
      return sticky
    }
    // Sticky top bar: imperative DOM overlay at the top of the terminal
    // viewport showing the most recent user message scrolled past. Managed
    // imperatively (like tooltipEl) so it never conflicts with xterm's own
    // DOM children under container. Clicking it jumps back to that message.
    let stickyBarEl: HTMLDivElement | null = null
    let stickyLabelEl: HTMLSpanElement | null = null
    let stickyNextBarEl: HTMLDivElement | null = null
    let stickyNextLabelEl: HTMLSpanElement | null = null
    let stickyNextTextEl: HTMLSpanElement | null = null
    let stickyTextEl: HTMLSpanElement | null = null
    let currentTopUser: UserHighlightRange | null = null
    let currentNextUser: UserHighlightRange | null = null
    let currentNextBarVisible = false
    let stickyJumpState: StickyJumpAnchorState<UserHighlightRange> | null = null
    const getActiveProgressMarkerLine = (): number | null => {
      if (!progressMarker || progressMarker.isDisposed || progressMarker.line < 0) return null
      return progressMarker.line
    }
    const computeNextBarVisible = (nextUser: UserHighlightRange | null): boolean => {
      const buf = term.buffer.active
      return shouldShowBottomStickyNextBar({
        hasNextUser: nextUser !== null,
        viewportY: buf.viewportY,
        baseY: buf.baseY,
        rows: term.rows,
        progressMarkerLine: getActiveProgressMarkerLine(),
      })
    }
    const renderStickyBars = (
      topUser: UserHighlightRange | null,
      nextUser: UserHighlightRange | null,
      nextBarVisible = computeNextBarVisible(nextUser),
    ) => {
      currentTopUser = topUser
      currentNextUser = nextUser
      currentNextBarVisible = nextBarVisible
      if (!stickyBarEl) return
      stickyBarEl.style.display = topUser ? 'flex' : 'none'
      if (stickyLabelEl) {
        stickyLabelEl.textContent = topUser
          ? `↑ ${translatorRef.current('terminal.userMessage')}${typeof topUser.seq === 'number' ? ` #${topUser.seq}` : ''}`
          : ''
      }
      if (stickyTextEl) {
        const text = topUser?.text || ''
        stickyTextEl.textContent = text
        stickyTextEl.title = text
      }
      if (stickyNextBarEl) {
        stickyNextBarEl.style.display = nextBarVisible ? 'flex' : 'none'
      }
      if (stickyNextLabelEl) {
        stickyNextLabelEl.textContent = nextUser
          ? `↓ ${translatorRef.current('terminal.userMessage')}${typeof nextUser.seq === 'number' ? ` #${nextUser.seq}` : ''}`
          : ''
      }
      if (stickyNextTextEl) {
        const text = nextUser?.text || ''
        stickyNextTextEl.textContent = text
        stickyNextTextEl.title = text
      }
    }
    const updateStickyUserMsg = () => {
      if (disposed || !stickyBarEl) return
      const visibleSticky = computeStickyUserMsg()
      const resolved = resolveStickyUserBarTargets({
        ranges: userPositionsRef.current,
        visibleSticky,
        viewportY: term.buffer.active.viewportY,
        jumpState: stickyJumpState,
      })
      stickyJumpState = resolved.jumpState
      const nextBarVisible = computeNextBarVisible(resolved.nextUser)
      if (
        (resolved.topUser?.key ?? null) === (currentTopUser?.key ?? null)
        && (resolved.nextUser?.key ?? null) === (currentNextUser?.key ?? null)
        && nextBarVisible === currentNextBarVisible
        && (resolved.topUser?.seq ?? null) === (currentTopUser?.seq ?? null)
        && (resolved.nextUser?.seq ?? null) === (currentNextUser?.seq ?? null)
        && (resolved.topUser?.text ?? '') === (currentTopUser?.text ?? '')
        && (resolved.nextUser?.text ?? '') === (currentNextUser?.text ?? '')
      ) {
        return
      }
      renderStickyBars(resolved.topUser, resolved.nextUser, nextBarVisible)
    }
    let isJumpPending = () => false
    const executeStickyJump = (target: UserHighlightRange | null) => {
      if (!target) return
      const planned = planStickyBarJump(userPositionsRef.current, target)
      stickyJumpState = planned.jumpState
      // Update both bars before xterm emits its scroll event so repeated
      // clicks walk backward/forward cleanly even while settling.
      renderStickyBars(planned.topUser, planned.nextUser)
      onJumpToUserMessageRef.current?.(planned.jumpTarget.lineStart, planned.jumpTarget.logicalStart)
      if (!isJumpPending() && stickyJumpState?.anchor.key === planned.jumpTarget.key && stickyJumpState.viewportY === null) {
        stickyJumpState = { anchor: planned.jumpTarget, viewportY: term.buffer.active.viewportY }
      }
      updateStickyUserMsg()
    }
    const onStickyClick = () => {
      executeStickyJump(currentTopUser)
    }
    const onStickyNextClick = () => {
      executeStickyJump(currentNextUser)
    }
    let onStickyKeyDown: (e: KeyboardEvent) => void = () => {}
    let onStickyNextKeyDown: (e: KeyboardEvent) => void = () => {}

    let pointerPressState: TerminalPointerPressState | null = null
    let onMouseDown: ((e: MouseEvent) => void) | null = null
    let onMouseMove: ((e: MouseEvent) => void) | null = null
    let onMouseLeave: (() => void) | null = null
    let onClick: ((e: MouseEvent) => void) | null = null
    let onCtxMenu: ((e: MouseEvent) => void) | null = null

    // Anti-flicker for fold rewrites: reset+write repaints over several frames,
    // so a static snapshot of the current screen covers the terminal until the
    // rewrite (and its anchor scroll) has painted.
    let removeSnapshot: (() => void) | null = null
    let hasWrittenOnce = false
    // A loadRender fetch+write is in flight. A fold recompose must not race
    // it: recomposing mid-flight slices the old ANSI with the new fold ranges
    // and then supersedes the render's writeComposed callback (generation
    // check), silently dropping its anchor restore. applyFolds defers to
    // foldRecomposeDeferred instead; the next completed write flushes it.
    let renderInFlight = false
    let foldRecomposeDeferred = false
    // Reading position captured in the ResizeObserver BEFORE fit()'s lossy
    // reflow shifts viewportY; consumed by the cols-change re-render.
    let preResizeViewport: { anchor: ViewportAnchor | null; tailPinned: boolean } | null = null
    let lastObservedWidth = 0
    // Initial-render streaming state for the header status chip: set at mount,
    // cleared (idempotently) by the first completed or failed write.
    let initialLoadingFinished = false
    const finishInitialLoading = () => {
      if (initialLoadingFinished) return
      initialLoadingFinished = true
      onLoadingChangeRef.current?.(false)
    }
    onLoadingChangeRef.current?.(true)
    // Opening a session should land at the start (top). Cleared once the user
    // scrolls away, jumps, or live-follow pins the viewport to the bottom.
    // When follow is already on at mount (auto-follow for an active session),
    // start pinned to the tail instead; when revisiting with a saved view
    // (follow off), restore it after the first write. The content-stable
    // anchor (remount > parent-saved) wins over the legacy display-row line.
    let pendingInitialAnchor = followOutputRef.current
      ? null
      : (remountAnchorRef.current ?? initialViewportAnchorRef.current)
    remountAnchorRef.current = null
    let pendingInitialScrollLine = followOutputRef.current || pendingInitialAnchor
      ? null
      : initialScrollLineRef.current
    let openAtTop = !followOutputRef.current && pendingInitialAnchor == null && pendingInitialScrollLine == null
    // While rewriting, xterm briefly parks at the bottom; ignore those scrolls
    // so they don't cancel open-at-top before we re-anchor to line 0.
    let writingContent = false
    // Brief grace after each write: xterm/async fold rewrites can emit lagging
    // bottom-scroll events that would otherwise clear openAtTop too early.
    let openAtTopGraceUntil = 0
    let readingGestureGeneration = 0
    let disposeReadingGestures: (() => void) | undefined
    let disposeSearchResultsRef: { dispose(): void } | null = null
    let cancelSearchChromeRef: (() => void) | null = null

    waitForTerminalFont(terminalFontFamily, terminalFontSize).then(() => {
      if (disposed) return

      term.open(container)

      // WebGL renderer: rasterizes every glyph into a fixed grid cell, so CJK
      // (wide) characters occupy exactly the two cells xterm allocates them.
      // The default DOM renderer instead lays glyphs out as text and leans on
      // the font for cell width — but our terminal font (JetBrains Mono) has no
      // CJK glyphs, so Chinese falls back to a system font whose advance width
      // isn't exactly double, drifting box-drawing borders out of alignment on
      // rows with Chinese. Must load after open(). Any failure path (WebGL2
      // unavailable, addon throws, or a later context loss) reverts to the DOM
      // renderer and flags the degraded state so the hint banner can show.
      let webglOk = false
      // Kept so post-rewrite repaint can clearTextureAtlas / reattach when
      // refresh alone leaves a blank canvas on Windows (wheel scroll still worked).
      let webglAddon: WebglAddon | null = null
      // Shared by initial open() load and Windows post-rewrite reattach so
      // preserveDrawingBuffer / context-loss handling cannot drift apart.
      let recoveringWebgl = false
      let webglRecoveries = 0
      const MAX_WEBGL_RECOVERIES = 2
      const attachWebgl = (): boolean => {
        try {
          // preserveDrawingBuffer: true so the anti-flicker snapshot
          // (snapshotTerminal — drawImage of the live canvas) can read real
          // pixels. Without it WebGL clears the buffer outside its render loop,
          // the fold-rewrite cover snapshot comes out blank, and toggling a
          // fold flickers the terminal blank for a couple of frames.
          const webgl = new WebglAddon(true)
          webgl.onContextLoss(() => {
            dbg('webgl-context-loss')
            try { webgl.dispose() } catch { /* already torn down */ }
            if (webglAddon === webgl) webglAddon = null
            // A heavy search on a huge buffer can evict the GPU context.
            // Disposing without a refresh left a dead canvas (blank terminal).
            if (disposed) return
            if (recoveringWebgl || webglRecoveries >= MAX_WEBGL_RECOVERIES) {
              setWebglDegraded(true)
              try { term.refresh(0, Math.max(0, term.rows - 1)) } catch { /* */ }
              return
            }
            recoveringWebgl = true
            webglRecoveries++
            try {
              if (attachWebgl()) {
                fitAddon.fit()
                term.refresh(0, Math.max(0, term.rows - 1))
              } else {
                setWebglDegraded(true)
                term.refresh(0, Math.max(0, term.rows - 1))
              }
            } finally {
              recoveringWebgl = false
            }
          })
          term.loadAddon(webgl)
          webglAddon = webgl
          return true
        } catch {
          webglAddon = null
          return false
        }
      }
      try {
        webglOk = !!document.createElement('canvas').getContext('webgl2')
      } catch {
        // keep webglOk false when WebGL2 probe throws
      }
      if (webglOk) {
        if (attachWebgl()) {
          dbg('webgl-loaded', { cols: term.cols, rows: term.rows })
        } else {
          webglOk = false
        }
      }
      if (!webglOk) setWebglDegraded(true)

      fitAddon.fit()
      currentCols = term.cols
      dbg('initial-fit', { cols: term.cols, rows: term.rows, containerW: container.clientWidth, containerH: container.clientHeight })

      dbg('open-done', { webglDetected: webglOk, cols: term.cols, rows: term.rows })

      container.style.position = 'relative'

      tooltipEl = document.createElement('div')
      tooltipEl.dataset.testid = 'terminal-hover-tooltip'
      tooltipEl.style.cssText = [
        'position:fixed', 'padding:4px 10px',
        'background:var(--bg-surface)', 'color:var(--text-primary)',
        'border:1px solid var(--border-default)', 'border-radius:4px',
        'font-size:var(--text-nav-size)', 'font-family:system-ui,-apple-system,sans-serif',
        'pointer-events:none', 'z-index:var(--z-tooltip,9999)', 'display:none',
        // pre-wrap keeps intentional newlines (action + full URL) and allows
        // long http(s) destinations to wrap instead of overflowing the viewport.
        'white-space:pre-wrap', 'word-break:break-all',
        'max-width:min(560px, calc(100vw - 24px))',
        'box-shadow:var(--elev-md)',
        'line-height:1.35',
      ].join(';')
      document.body.appendChild(tooltipEl)

      // Sticky top user-message bar: imperative DOM overlay at the top of
      // the terminal viewport. Shows the most recent user message that has
      // been scrolled past; click jumps back to it. Created here (not via
      // React JSX) so it never conflicts with xterm's own children under
      // container — React reconciliation would otherwise risk removing
      // xterm's elements on re-render.
      stickyBarEl = document.createElement('div')
      stickyBarEl.className = 'si-sticky-user-msg'
      stickyBarEl.style.cssText = [
        'position:absolute', 'top:0', 'left:0', 'right:0',
        'display:none', 'align-items:center', 'gap:6px',
        'padding:4px 12px', 'z-index:10', 'cursor:pointer',
        `font-family:${terminalFontFamily}`,
        `font-size:${terminalFontSize}px`, 'line-height:1.4',
        'white-space:nowrap', 'overflow:hidden',
        'border-bottom:1px solid var(--border-default)',
      ].join(';')
      stickyBarEl.title = translatorRef.current('terminal.returnUserMessage')
      stickyBarEl.setAttribute('role', 'button')
      stickyBarEl.setAttribute('tabindex', '0')
      stickyBarEl.setAttribute('aria-label', translatorRef.current('terminal.returnUserMessageLabel'))
      onStickyKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onStickyClick()
        }
      }
      stickyBarEl.addEventListener('click', onStickyClick)
      stickyBarEl.addEventListener('keydown', onStickyKeyDown)
      stickyLabelEl = document.createElement('span')
      stickyLabelEl.textContent = `↑ ${translatorRef.current('terminal.userMessage')}`
      stickyLabelEl.style.cssText = [
        'flex-shrink:0', 'font-weight:600',
        'color:var(--accent-blue)',
      ].join(';')
      stickyNextBarEl = document.createElement('div')
      stickyNextBarEl.className = 'si-sticky-user-msg si-sticky-next-user-msg'
      stickyNextBarEl.style.cssText = [
        'position:absolute', 'bottom:0', 'left:0',
        `max-width:calc(100% - ${STICKY_NEXT_BAR_RIGHT_CLEARANCE_PX}px)`,
        'box-sizing:border-box',
        'display:none', 'align-items:center', 'gap:10px',
        'padding:4px 14px 4px 12px', 'z-index:10', 'cursor:pointer',
        `font-family:${terminalFontFamily}`,
        `font-size:${terminalFontSize}px`, 'line-height:1.4',
        'white-space:nowrap', 'overflow:hidden',
        'border-top:1px solid var(--border-default)',
        'border-right:1px solid var(--border-default)',
        'border-top-right-radius:6px',
      ].join(';')
      stickyNextBarEl.title = translatorRef.current('terminal.nextUserMessage')
      stickyNextBarEl.setAttribute('role', 'button')
      stickyNextBarEl.setAttribute('tabindex', '0')
      stickyNextBarEl.setAttribute('aria-label', translatorRef.current('terminal.nextUserMessageLabel'))
      onStickyNextKeyDown = (e: KeyboardEvent) => {
        if (e.key === ' ' || e.key === 'Enter') {
          e.preventDefault()
          onStickyNextClick()
        }
      }
      stickyNextBarEl.addEventListener('click', onStickyNextClick)
      stickyNextBarEl.addEventListener('keydown', onStickyNextKeyDown)
      stickyNextLabelEl = document.createElement('span')
      stickyNextLabelEl.style.cssText = [
        'flex-shrink:0', 'font-weight:600', 'color:var(--accent-blue)',
      ].join(';')
      stickyNextBarEl.appendChild(stickyNextLabelEl)
      stickyNextTextEl = document.createElement('span')
      stickyNextTextEl.style.cssText = [
        'min-width:0', 'flex:0 1 auto', 'overflow:hidden',
        'text-overflow:ellipsis', 'white-space:nowrap',
      ].join(';')
      stickyNextBarEl.appendChild(stickyNextTextEl)
      stickyTextEl = document.createElement('span')
      stickyTextEl.style.cssText = [
        'min-width:0', 'flex:1', 'margin-left:10px', 'overflow:hidden',
        'text-overflow:ellipsis', 'white-space:nowrap',
      ].join(';')
      stickyBarEl.appendChild(stickyLabelEl)
      stickyBarEl.appendChild(stickyTextEl)
      container.appendChild(stickyBarEl)
      container.appendChild(stickyNextBarEl)

      const xtermScreen = container.querySelector<HTMLElement>('.xterm-screen')
      const eventTarget = xtermScreen ?? container

      const getMousePosition = (e: MouseEvent): { bufferLine: number | null; cellColumn: number | null; textOffset: number | null } => {
        // Keep hit-testing in xterm's coordinate system. When the internal
        // MouseService is unavailable there is deliberately no DOM fallback:
        // a guessed row/column can activate the wrong ranged match.
        const core = (term as unknown as { _core?: XtermCoreWithMouse })._core
        const screenElement = core?.screenElement ?? xtermScreen ?? container
        const coords = core?._mouseService?.getCoords?.(e, screenElement, term.cols, term.rows, false)
        const xtermLine = getBufferLineFromXtermCoords(coords, term.buffer.active.viewportY)
        if (xtermLine === null || xtermLine < 0 || xtermLine >= term.buffer.active.length || !coords) {
          return { bufferLine: null, cellColumn: null, textOffset: null }
        }
        const cellColumn = coords[0] - 1
        const bufferLine = term.buffer.active.getLine(xtermLine)
        if (!bufferLine) return { bufferLine: null, cellColumn: null, textOffset: null }
        return {
          bufferLine: xtermLine,
          cellColumn,
          textOffset: terminalCellColumnToTextOffset(bufferLine, cellColumn, term.cols),
        }
      }

      const resolveInteractionAt = (
        bufferLine: number,
        cellColumn: number | null,
      ): { entry: InteractionEntry; cellRange: TerminalCellRange | null } | null => {
        const entries = interactionMap.get(bufferLine)
        if (!entries) return null
        for (const entry of entries) {
          if (entry.cellRange === null) return { entry, cellRange: null }
          if (cellColumn !== null && cellColumn >= entry.cellRange.start && cellColumn < entry.cellRange.end) {
            return { entry, cellRange: entry.cellRange }
          }
        }
        return null
      }

      const clearHoverDecoration = () => {
        hoverDecoration?.dispose()
        hoverMarker?.dispose()
        hoverDecoration = null
        hoverMarker = null
        activeHoverLine = null
        activeHoverRangeKey = null
      }

      const flashLines = (startLine: number, count = 2) => {
        clearFlash()
        const pulses = getJumpFlashPulses()
        const pulseMs = 900
        // Windows "Animation effects" off maps to prefers-reduced-motion.
        // Keep the original CSS keyframe path when motion is allowed so the
        // open-animation look is unchanged; only approximate when reduced.
        const reduceMotion = prefersReducedMotion()
        dbg('flash-start', { startLine, count, pulses, pulseMs, reduceMotion })
        // Keyframes hold solid through 40% then ease out; mirror hold/gap for JS.
        const holdMs = Math.round(pulseMs * 0.4)
        const gapMs = pulseMs - holdMs
        for (let i = 0; i < count; i++) {
          const offset = getMarkerOffsetForBufferLine({
            bufferLine: startLine + i,
            baseY: term.buffer.active.baseY,
            cursorY: term.buffer.active.cursorY,
          })
          const marker = term.registerMarker(offset)
          dbg('flash-marker', { startLine, i, offset, baseY: term.buffer.active.baseY, cursorY: term.buffer.active.cursorY, markerLine: marker?.line, disposed: marker?.isDisposed })
          if (!marker) continue
          let decoration: IDecoration | undefined
          try {
            decoration = term.registerDecoration({ marker, width: term.cols, height: 1, layer: 'top' })
          } catch (e) {
            dbg('flash-decoration-throw', { msg: String(e) })
            marker.dispose()
            continue
          }
          dbg('flash-decoration', { created: !!decoration })
          if (!decoration) { marker.dispose(); continue }
          decoration.onRender(element => {
            // onRender fires every xterm paint; init once so CSS animation is
            // not restarted every frame (would freeze the pulse at 0%).
            if (element.dataset.siFlash === '1') return
            element.dataset.siFlash = '1'
            dbg('flash-render', { y: element.getBoundingClientRect().top, reduceMotion })
            element.style.pointerEvents = 'none'
            element.style.left = '0'
            element.style.width = '100%'
            element.style.boxSizing = 'border-box'
            if (!reduceMotion) {
              // Original path — identical to pre-change behavior.
              element.style.animation = `si-jump-flash ${pulseMs}ms ease-out ${pulses}`
              return
            }
            // Reduced motion: timed solid / clear pulses (no CSS animation).
            const runPulse = (n: number) => {
              if (n >= pulses || element.dataset.siFlash !== '1') return
              element.style.backgroundColor = JUMP_FLASH_BG
              const tHold = setTimeout(() => {
                if (element.dataset.siFlash !== '1') return
                element.style.backgroundColor = 'transparent'
                const tGap = setTimeout(() => runPulse(n + 1), gapMs)
                flashPulseTimers.push(tGap)
              }, holdMs)
              flashPulseTimers.push(tHold)
            }
            runPulse(0)
          })
          flashMarkers.push(marker)
          flashDecorations.push(decoration)
        }
        flashTimer = setTimeout(clearFlash, pulses * pulseMs + 200)
      }

      const hideHover = () => {
        clearHoverDecoration()
        if (tooltipEl) tooltipEl.style.display = 'none'
        if (xtermScreen) xtermScreen.style.cursor = ''
      }

      const showHoverDecoration = (
        bufLine: number,
        cellRange: TerminalCellRange | null,
      ) => {
        const rangeKey = cellRange ? `${cellRange.start}:${cellRange.end}` : 'full-row'
        if (
          activeHoverLine === bufLine
          && activeHoverRangeKey === rangeKey
          && hoverDecoration
          && !hoverDecoration.isDisposed
        ) return
        clearHoverDecoration()

        const offset = getMarkerOffsetForBufferLine({
          bufferLine: bufLine,
          baseY: term.buffer.active.baseY,
          cursorY: term.buffer.active.cursorY,
        })
        const marker = term.registerMarker(offset)
        if (!marker) return

        let decoration: IDecoration | undefined
        try {
          decoration = term.registerDecoration({
            marker,
            x: cellRange?.start ?? 0,
            width: cellRange ? cellRange.end - cellRange.start : term.cols,
            height: 1,
            layer: 'top',
          })
        } catch {
          marker.dispose()
          return
        }
        if (!decoration) {
          marker.dispose()
          return
        }

        decoration.onRender(element => {
          element.style.pointerEvents = 'none'
          element.style.boxSizing = 'border-box'
          element.style.borderBottom = '1.5px solid rgba(124,58,237,0.65)'
          element.style.background = 'rgba(124,58,237,0.07)'
        })

        hoverMarker = marker
        hoverDecoration = decoration
        activeHoverLine = bufLine
        activeHoverRangeKey = rangeKey
      }

      // Deferred jump target: set when a panel jump arrives before the buffer
      // contains the target logical line (live positions race the render).
      // Flushed after every buffer scan; on expiry it falls back to the legacy
      // clamping resolution so the click is never silently dropped. The timer
      // guarantees the fallback fires even when no further buffer scan occurs.
      let pendingJump: { lineStart: number; logicalStart?: number; deadline: number } | null = null
      isJumpPending = () => pendingJump !== null
      let pendingJumpTimer: ReturnType<typeof setTimeout> | null = null
      const clearPendingJump = () => {
        pendingJump = null
        if (pendingJumpTimer) {
          clearTimeout(pendingJumpTimer)
          pendingJumpTimer = null
        }
      }
      const execJump = (lineStart: number, logicalStart: number | undefined, allowClamp: boolean): boolean => {
        let line: number
        if (typeof logicalStart === 'number') {
          // logicalStart is in ORIGINAL logical-line space, but logicalRows
          // indexes the COMPOSED buffer (collapsed folds drop lines) — the
          // bounds check must compare in composed space, or a target past a
          // collapsed fold defers forever and expires into a wrong-row clamp.
          const composed = foldView ? foldView.toComposedLogical(logicalStart) : logicalStart
          if (!allowClamp && (logicalRows.length === 0 || composed >= logicalRows.length)) return false
          line = logicalToDisplayLine(logicalStart)
        } else {
          line = Math.max(0, toDisplayLine(lineStart))
        }
        openAtTop = false
        term.scrollToLine(Math.max(0, line - Math.floor(term.rows / 2)))
        if (stickyJumpState && stickyJumpState.viewportY === null) {
          stickyJumpState = { anchor: stickyJumpState.anchor, viewportY: term.buffer.active.viewportY }
        }
        flashLines(line, 1)
        return true
      }
      const flushPendingJump = () => {
        if (!pendingJump) return
        const j = pendingJump
        if (Date.now() > j.deadline) {
          clearPendingJump()
          execJump(j.lineStart, j.logicalStart, true)
          return
        }
        if (execJump(j.lineStart, j.logicalStart, false)) clearPendingJump()
      }

      // Scan the xterm.js buffer for all registered matchers and populate interactionMap.
      // Called after every render so buffer lines are the source of truth (no Go lineStart dependency).
      const scanBuffer = () => {
        refreshLogicalRows()
        flushPendingJump()
        interactionMap.clear()
        pendingClick.clearValidationCache()
        if (lineMatchers.length === 0) return
        const buf = term.buffer.active
        const matchCounts = new Map<TerminalLineMatcher<unknown>, number>()
        // Scan soft-wrap groups instead of single display rows: a long token
        // (an agent's `file:///…` link, a deep path) is split across rows by
        // xterm, and per-row text would truncate it into a token that resolves
        // to nothing. Group membership comes from xterm's own isWrapped flags
        // (AGENTS.md: no hand-rolled row math). A ranged match is registered on
        // every row it touches, with that row's own text/cell range, so hover
        // and hit-testing stay in xterm's coordinate system.
        for (let groupStart = 0; groupStart < buf.length; groupStart++) {
          const startLine = buf.getLine(groupStart)
          if (!startLine || startLine.isWrapped) continue
          const groupRows: number[] = [groupStart]
          const groupTexts: string[] = [startLine.translateToString(true)]
          for (let row = groupStart + 1; row < buf.length; row++) {
            const wrappedLine = buf.getLine(row)
            if (!wrappedLine?.isWrapped) break
            groupRows.push(row)
            groupTexts.push(wrappedLine.translateToString(true))
          }
          const scannedText = groupTexts.join('')
          const entriesByRow = new Map<number, InteractionEntry[]>()
          const pushEntry = (row: number, entry: InteractionEntry) => {
            const rowEntries = entriesByRow.get(row)
            if (rowEntries) rowEntries.push(entry)
            else entriesByRow.set(row, [entry])
          }
          let groupOwnedByRowMatcher = false
          for (const matcher of lineMatchers) {
            if (groupOwnedByRowMatcher) break
            for (const matched of matcher.match(scannedText, groupStart)) {
              const idx = matchCounts.get(matcher) ?? 0
              matchCounts.set(matcher, idx + 1)
              const textRange = matched.textRange ?? null
              // A match without a range owns the complete row and preserves
              // the established matcher priority (edit/truncation/fold rows).
              if (textRange === null) {
                pushEntry(groupStart, {
                  matcher,
                  data: matched.data,
                  matchIndex: idx,
                  textRange: null,
                  cellRange: null,
                  scannedText,
                })
                groupOwnedByRowMatcher = true
                break
              }
              let rowTextStart = 0
              for (let k = 0; k < groupRows.length; k++) {
                const rowText = groupTexts[k]
                const rowTextEnd = rowTextStart + rowText.length
                const subStart = Math.max(textRange.start, rowTextStart)
                const subEnd = Math.min(textRange.end, rowTextEnd)
                if (subEnd > subStart) {
                  const line = buf.getLine(groupRows[k])
                  const rowRange = { start: subStart - rowTextStart, end: subEnd - rowTextStart }
                  const cellRange = line
                    ? terminalTextRangeToCellRange(line, rowRange, rowText.length, term.cols)
                    : null
                  // A malformed or zero-width ranged match cannot be interacted
                  // with; do not let it shadow another valid matcher on the row.
                  if (cellRange) {
                    pushEntry(groupRows[k], {
                      matcher,
                      data: matched.data,
                      matchIndex: idx,
                      textRange: rowRange,
                      cellRange,
                      scannedText,
                      scannedRange: textRange,
                    })
                  }
                }
                rowTextStart = rowTextEnd
              }
            }
          }
          for (const [row, rowEntries] of entriesByRow) {
            if (rowEntries.length > 0) interactionMap.set(row, rowEntries)
          }
          groupStart += groupRows.length - 1
        }
      }

      // Register collapsed/expanded tool-group headers as clickable rows.
      // Injected after every scanBuffer so a rewrite can't leave stale rows.
      //
      // Path-bearing headers (`◆ write (N 行) /path/file.md`) open the file
      // menu only when the click lands on the path token itself; every other
      // spot on the header — the ▶/▼ triangle, tool name, counts — toggles
      // the fold directly. Group headers like "▶ Tools (1/2)" carry slash
      // tokens ("1/2") that are not files, so routing the whole row to the
      // menu would make the triangle depend on opening the menu first.
      // Soft-wrapped rows are joined so a long path split across display
      // lines still counts.
      const joinWrappedLineText = (startRow: number): string => {
        const buf = term.buffer.active
        let text = buf.getLine(startRow)?.translateToString(true) ?? ''
        for (let r = startRow + 1; r < buf.length; r++) {
          const bl = buf.getLine(r)
          if (!bl || !bl.isWrapped) break
          text += bl.translateToString(true)
        }
        return text
      }
      // Walk back to the first non-wrapped row of a soft-wrap group.
      const wrapGroupStart = (row: number): number => {
        const buf = term.buffer.active
        let r = row
        while (r > 0) {
          const bl = buf.getLine(r)
          if (!bl?.isWrapped) break
          r--
        }
        return r
      }
      const makeFoldMatcher = (): TerminalLineMatcher<FoldRange> => ({
        match: () => [], // rows come from fold geometry, not text scanning
        tooltip: translatorRef.current('terminal.toggleContent'),
        onActivate: (bufLine, fold, _matchIndex, meta) => {
          const groupStart = wrapGroupStart(bufLine)
          const joined = joinWrappedLineText(groupStart)
          // Map the click to an index in the joined header text. meta.textOffset
          // is already a JavaScript string offset for the clicked row; a click
          // on a soft-wrapped continuation row is offset by preceding rows'
          // using their actual string lengths.
          let textOffset = meta?.textOffset ?? null
          if (textOffset !== null && bufLine > groupStart) {
            const buf = term.buffer.active
            for (let r = groupStart; r < bufLine; r++) {
              textOffset += buf.getLine(r)?.translateToString(true).length ?? 0
            }
          }
          // Only a hit on the path token itself opens the file menu (with
          // fold toggle); the rest of the row toggles the fold directly.
          // Text offset unknown → fall back to the old any-path-on-row routing.
          const hitPath = textOffset !== null
            ? pathAtTextOffset(joined, textOffset) !== null
            : extractPathsAt(joined, null, null).length > 0
          const selectedFile = textOffset !== null ? pathAtTextOffset(joined, textOffset) : null
          if (hitPath && meta && onFoldPathActivateRef.current) {
            onFoldPathActivateRef.current(bufLine, {
              clientX: meta.clientX,
              clientY: meta.clientY,
              cellColumn: meta.cellColumn,
              textOffset,
              lineText: joined,
              selectedFile: selectedFile ?? undefined,
              foldKey: fold.key,
            })
            return
          }
          toggleFold(fold)
        },
      })
      const injectFoldRows = () => {
        if (!foldRanges.length) return
        // Inject group folds last: when a group is collapsed, every tool
        // fold inside it also maps its header to the group header row (fold
        // bodies collapse to their header). If a tool fold were injected
        // after the group fold it would overwrite the interactionMap entry,
        // making the group header untoggable.
        const sorted = [...foldRanges].sort((a, b) =>
          a.level === 'group' ? 1 : b.level === 'group' ? -1 : 0)
        const buf = term.buffer.active
        const foldMatcher = makeFoldMatcher() as TerminalLineMatcher<unknown>
        for (const f of sorted) {
          const row = logicalToDisplayLine(f.headerLogical)
          const joined = joinWrappedLineText(row)
          const hasPath = extractPathsAt(joined, null, null).length > 0
          // Tooltip reflects the dual action when a path is present.
          const matcher: TerminalLineMatcher<unknown> = hasPath
            ? {
                ...foldMatcher,
                tooltip: translatorRef.current('terminal.fileMenuHint'),
              }
            : foldMatcher
          const entry: InteractionEntry = { matcher, data: f, matchIndex: 0, textRange: null, cellRange: null }
          interactionMap.set(row, [entry])
          // An untruncated header ("▶ • Name  <full summary>") can soft-wrap over
          // several display rows. Make every one clickable so a click on the
          // wrapped summary/badge toggles the fold too. isWrapped rides xterm's
          // own wrap state (AGENTS.md: no hand-rolled row math), so it also
          // covers the extra row the badge may add.
          for (let r = row + 1; r < buf.length; r++) {
            const bl = buf.getLine(r)
            if (!bl || !bl.isWrapped) break
            interactionMap.set(r, [entry])
          }
        }
      }

      // Overlay a spinning hourglass on the shared "推理中…" in-progress row. The
      // marker rides xterm's own viewport math (AGENTS.md: no hand-rolled DOM
      // row coordinates); the row sits near the tail, so scan from the bottom.
      const injectProgressRow = () => {
        clearProgress()
        const buf = term.buffer.active
        // The in-progress "推理中…" row only exists for a live session and sits
        // at the tail. Historical sessions have none, so scanning the whole
        // buffer bottom-to-top just to find nothing is pure waste — cap the scan
        // to the last rows.
        const scanFloor = Math.max(0, buf.length - PROGRESS_SCAN_ROWS)
        for (let i = buf.length - 1; i >= scanFloor; i--) {
          const line = buf.getLine(i)
          if (!line) continue
          if (!line.translateToString(true).includes(PROGRESS_ROW_TEXT)) continue
          const offset = getMarkerOffsetForBufferLine({ bufferLine: i, baseY: buf.baseY, cursorY: buf.cursorY })
          const marker = term.registerMarker(offset)
          if (!marker) break
          let decoration: IDecoration | undefined
          try {
            decoration = term.registerDecoration({ marker, x: 0, width: 2, height: 1, layer: 'top' })
          } catch {
            marker.dispose()
            break
          }
          if (!decoration) { marker.dispose(); break }
          decoration.onRender(element => {
            if (element.dataset.siProgress === '1') return // onRender fires per xterm paint
            element.dataset.siProgress = '1'
            element.style.pointerEvents = 'none'
            element.style.display = 'flex'
            element.style.alignItems = 'center'
            element.style.justifyContent = 'center'
            element.textContent = '⏳'
            element.animate(
              [{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }],
              { duration: 1600, iterations: Infinity, easing: 'linear' },
            )
          })
          progressMarker = marker
          progressDecoration = decoration
          // Follow-pause chip rides the same marker (only while follow is on).
          applyProgressHint()
          break
        }
      }

const snapshotTerminal = () => {
      removeSnapshot?.()
      removeSnapshot = null
      const screen = container.querySelector<HTMLElement>('.xterm')
      if (!screen) { dbg('snapshot-skip-no-screen'); return }
      const snapshotAppliedAt = performance.now()
      let snap: HTMLElement
      try {
        snap = screen.cloneNode(true) as HTMLElement
        // The clone only ever shows the container-sized window at the top of
        // the wrapper (overflow:hidden), so trim the cloned buffer rows to the
        // visible viewport plus a small margin: cloning a 20k+ row DOM buffer
        // stalls the main thread long enough to starve an in-flight render
        // stream. Canvas pixels (canvas/webgl renderers) don't survive
        // cloneNode; copy them explicitly. No-op under the DOM renderer.
        const snapRows = snap.querySelector('.xterm-rows')
        if (snapRows) {
          const keep = term.buffer.active.viewportY + term.rows + 40
          while (snapRows.childElementCount > keep) snapRows.lastElementChild?.remove()
        }
        snap.querySelector('.xterm-helper-textarea')?.remove()
        const srcCanvases = screen.querySelectorAll('canvas')
        const dstCanvases = snap.querySelectorAll('canvas')
        srcCanvases.forEach((src, i) => {
          const dst = dstCanvases[i]
          if (!dst) return
          dst.width = src.width
          dst.height = src.height
          dst.getContext('2d')?.drawImage(src, 0, 0)
        })
      } catch (e) {
        dbg('snapshot-clone-error', { msg: String(e) })
        return
      }
      const wrapper = document.createElement('div')
      const bg = term.options.theme?.background ?? '#1a1b26'
      wrapper.style.cssText = `position:absolute;inset:0;overflow:hidden;z-index:5;pointer-events:none;background:${bg}`
      wrapper.appendChild(snap)
      container.appendChild(wrapper)
      dbg('snapshot-applied', { appliedAt: snapshotAppliedAt })
      removeSnapshot = () => {
        const removedAt = performance.now()
        wrapper.remove()
        removeSnapshot = null
        dbg('snapshot-removed', { holdMs: Math.round(removedAt - snapshotAppliedAt) })
      }
    }

      const stickOpenAtTop = () => {
        if (!openAtTop || followOutputRef.current) return
        term.scrollToLine(0)
      }

      // Windows WebGL often leaves a cleared canvas after reset+large write
      // even though the buffer is full. term.refresh alone and even atlas
      // clear were not enough (logs: force-repaint with viewportY:0 still
      // blank; wheel scroll paints). Open-at-top keeps viewportY at 0, so a
      // scroll-only nudge is easy to miss when maxScroll is 0 (folded short
      // view).
      //
      // Hard path (finishPaint once per rewrite settle) uses ONE recovery
      // technique so open/switch does not flash twice:
      // - Windows + reattach: dispose/reload WebGL + fit + refresh
      // - else: resize bounce + atlas clear + refresh
      // Soft path: atlas clear + refresh only.
      const forceViewportRepaint = (
        reason: string,
        opts?: { reattachWebgl?: boolean; soft?: boolean },
      ) => {
        if (disposed || term.rows <= 0) return
        const soft = !!opts?.soft
        let resized = false
        let reattached = false
        try {
          if (soft) {
            webglAddon?.clearTextureAtlas()
            term.refresh(0, Math.max(0, term.rows - 1))
          } else if (opts?.reattachWebgl && webglAddon) {
            // Single hard step on Windows: reattach rebuilds the renderer.
            // Do not also resize-bounce or micro-scroll (that was a second flash).
            try {
              webglAddon.dispose()
            } catch {
              // dispose may throw if already torn down; still try reload
            }
            webglAddon = null
            if (attachWebgl()) {
              reattached = true
              fitAddon.fit()
              stickOpenAtTop()
              // Fresh addon has an empty atlas; refresh is enough.
              term.refresh(0, Math.max(0, term.rows - 1))
            } else {
              setWebglDegraded(true)
              // Fall back to resize bounce if reattach failed.
              const cols = term.cols
              const rows = term.rows
              if (cols > 0 && rows > 1) {
                term.resize(cols, rows - 1)
                term.resize(cols, rows)
                resized = true
              } else {
                fitAddon.fit()
                resized = true
              }
              term.refresh(0, Math.max(0, term.rows - 1))
            }
          } else {
            // Non-Windows / no-reattach hard path: one resize bounce.
            const cols = term.cols
            const rows = term.rows
            if (cols > 0 && rows > 1) {
              term.resize(cols, rows - 1)
              term.resize(cols, rows)
              resized = true
            } else {
              fitAddon.fit()
              resized = true
            }
            webglAddon?.clearTextureAtlas()
            stickOpenAtTop()
            term.refresh(0, Math.max(0, term.rows - 1))
          }
        } catch (e) {
          dbg('force-repaint-error', { reason, msg: String(e) })
          return
        }
        const canvas = container.querySelector<HTMLCanvasElement>('.xterm-screen canvas')
        dbg('force-repaint', {
          reason,
          soft,
          rows: term.rows,
          cols: term.cols,
          viewportY: term.buffer.active.viewportY,
          bufLen: term.buffer.active.length,
          maxScroll: Math.max(0, term.buffer.active.length - term.rows),
          resized,
          reattached,
          webgl: !!webglAddon,
          canvasW: canvas?.width,
          canvasH: canvas?.height,
        })
      }

      // Follow edge hook: on the rising edge leave open-at-top mode and jump
      // to the tail (follow already on at mount takes the openAtTop=false
      // init above and parks at the bottom on the initial write instead);
      // both edges create/dispose the follow-pause chip.
      followWakeRef.current = (on: boolean) => {
        if (on) {
          openAtTop = false
          if (hasWrittenOnce) term.scrollToBottom()
        }
        applyProgressHint()
      }
      // Replay a rising edge that fired while waitForTerminalFont was still
      // pending: the ref was null then, so the followOutput effect dropped
      // it and openAtTop would stay stuck true.
      if (followOutputRef.current) followWakeRef.current(true)

      const scheduleFinishPaint = (generation: number, reason: string) => {
        // Two frames then a short debounce: open often chains content write
        // + folds recompose (~70ms). Each used to hard-reattach → two flashes.
        // Keep the snapshot up and run one hard paint for the latest generation.
        let finishedInRaf = false
        const finishPaint = (paintReason: string) => {
          // Stale generation: pure no-op (do not clear the newer rewrite's
          // timeout or call its removeSnapshot).
          if (finishedInRaf || generation !== repaintGeneration) return
          finishedInRaf = true
          if (finishPaintTimeout) {
            clearTimeout(finishPaintTimeout)
            finishPaintTimeout = null
          }
          // Unmount / session switch can land between write and this rAF or
          // the 250ms safety net; forceViewportRepaint already no-ops, but
          // stickOpenAtTop would still call scrollToLine on a disposed term.
          if (disposed) {
            removeSnapshot?.()
            return
          }
          stickOpenAtTop()
          // Soft while cover is still up (or first paint with no snapshot).
          forceViewportRepaint(`${paintReason}-pre-hard`, { soft: true })
          // Coalesce hard reattach: newer content clears this timer.
          if (hardRepaintTimer) clearTimeout(hardRepaintTimer)
          const hardGeneration = generation
          hardRepaintTimer = setTimeout(() => {
            hardRepaintTimer = null
            if (disposed || hardGeneration !== repaintGeneration) return
            // Hard under snapshot cover, then one uncover (not blank→reattach).
            forceViewportRepaint(paintReason, { reattachWebgl: TEMP_PLATFORM === 'win32' })
            removeSnapshot?.()
            requestAnimationFrame(() => {
              if (disposed || hardGeneration !== repaintGeneration || term.rows <= 0) return
              try {
                term.refresh(0, term.rows - 1)
              } catch {
                // disposed mid-frame
              }
            })
          }, HARD_REPAINT_DEBOUNCE_MS)
        }
        requestAnimationFrame(() => {
          if (disposed || generation !== repaintGeneration) return
          stickOpenAtTop()
          requestAnimationFrame(() => finishPaint(reason))
        })
        // Safety net: if the double-RAF never fires (tab backgrounded,
        // rAF throttled by 0Hz display), drop the snapshot by the next
        // macrotask so it can't permanently mask the terminal.
        finishPaintTimeout = setTimeout(() => {
          finishPaintTimeout = null
          if (!finishedInRaf) {
            if (removeSnapshot) dbg('snapshot-timeout-remove')
            finishPaint(`${reason}-timeout`)
          }
        }, 250)
      }

      const writeComposed = (afterWrite?: () => void) => {
        const generation = ++repaintGeneration
        // Render generation this write belongs to: a superseded write's
        // callback may fire while a NEWER loadRender is in flight, and must
        // not lower that render's in-flight shield.
        const ownerRenderGeneration = renderGeneration
        // Supersede any pending finishPaint / coalesced hard from a prior
        // rewrite before we install a new snapshot.
        if (finishPaintTimeout) {
          clearTimeout(finishPaintTimeout)
          finishPaintTimeout = null
        }
        if (hardRepaintTimer) {
          clearTimeout(hardRepaintTimer)
          hardRepaintTimer = null
        }
        if (hasWrittenOnce) snapshotTerminal()
        pendingClick.invalidatePendingClick()
        clearHoverDecoration()
        // term.reset() below discards the buffer without disposing its
        // markers (xterm BufferSet.reset swaps in a fresh Buffer), leaving
        // decorations anchored to stale rows painted over the new content
        // until the post-write re-inject disposes them. Clear them up front
        // so the rewrite window never shows ghost overlays.
        clearProgress()
        clearUserHighlights()
        const rewriteStart = performance.now()
        const wroteText = foldView?.text ?? rawAnsi
        const wroteBytes = wroteText.length
        growScrollback(estimateRenderedLineCount(wroteText, term.cols))
        writingContent = true
        term.reset()
        term.write('\x1b[3J') // clear accumulated scrollback so buffer lines start at 0
        term.write(wroteText, () => {
          if (disposed || generation !== repaintGeneration) {
            // Superseded by a newer rewrite. Lower the render-in-flight
            // shield only when no newer render owns it — clearing blindly
            // here (while a newer loadRender's fetch/write is still pending)
            // would let a fold recompose race that render's anchor restore.
            if (renderGeneration === ownerRenderGeneration) renderInFlight = false
            return
          }
          hasWrittenOnce = true
          finishInitialLoading()
          if (hasVisibleText(wroteText)) visibleWritePending = true
          scanBuffer()
          injectFoldRows()
          injectProgressRow()
          injectUserHighlights()
          updateStickyUserMsg()
          queueMetrics()
          if (afterWrite) afterWrite()
          // Revisit restore (first write only): land on the line the user
          // left at. Runs while writingContent is still true and before the
          // grace window, so the scroll handlers don't fight it.
          if (pendingInitialAnchor) {
            restoreAnchor(pendingInitialAnchor)
            pendingInitialAnchor = null
          } else if (pendingInitialScrollLine != null) {
            openAtTop = false
            term.scrollToLine(pendingInitialScrollLine)
            pendingInitialScrollLine = null
          }
          // Always re-assert top when openAtTop is active (afterWrite may only
          // notify folds / restore an anchor). xterm parks at the bottom after
          // large writes; without this, session open lands at the end.
          stickOpenAtTop()
          // Soft refresh only: hard repaint (resize bounce / reattach) flashes
          // visibly; reserve it for finishPaint after the snapshot drops.
          // Still marks the viewport dirty so the first write seeds canvas
          // pixels for the next write's anti-flicker snapshot.
          forceViewportRepaint('rewrite-sync', { soft: true })
          openAtTopGraceUntil = performance.now() + 800
          writingContent = false
          scheduleFinishPaint(generation, 'post-rewrite')
          dbg('rewrite-done', { ms: Math.round(performance.now() - rewriteStart), bytes: wroteBytes, bufLen: term.buffer.active.length })
          // A fold update that arrived mid-render was deferred rather than
          // raced against term.reset(); the buffer is whole again, so the
          // recompose (with its own anchor capture) runs now.
          if (foldRecomposeDeferred) {
            foldRecomposeDeferred = false
            recomposePreservingViewport()
          }
        })
      }

      // Anchor-preserving fold recompose: live growth (new folds default to
      // collapsed) and deferred fold updates land here. Without the anchor
      // xterm parks at the tail and yanks a mid-history reader away — the
      // same contract as toggleFold / setFoldsCollapsed.
      const recomposePreservingViewport = () => {
        const tailPinned = isTailPinned()
        const anchor = openAtTop || tailPinned ? null : captureAnchor()
        recompose(() => {
          if (tailPinned) term.scrollToBottom()
          else if (anchor) restoreAnchor(anchor)
        })
      }

      const recompose = (afterWrite?: () => void) => {
        foldView = composeFoldView(rawAnsi, foldRanges, collapsedKeys, translatorRef.current('terminal.lines'))
        writeComposed(() => {
          afterWrite?.()
          onFoldChangeRef.current?.()
        })
      }

      relocalizeTerminalRef.current = () => {
        if (progressHintElement) {
          progressHintElement.textContent = translatorRef.current('terminal.followingHint')
          progressHintElement.title = translatorRef.current('terminal.pauseFollow')
        }
        if (stickyBarEl) {
          stickyBarEl.title = translatorRef.current('terminal.returnUserMessage')
          stickyBarEl.setAttribute('aria-label', translatorRef.current('terminal.returnUserMessageLabel'))
        }
        if (stickyNextBarEl) {
          stickyNextBarEl.title = translatorRef.current('terminal.nextUserMessage')
          stickyNextBarEl.setAttribute('aria-label', translatorRef.current('terminal.nextUserMessageLabel'))
        }
        renderStickyBars(currentTopUser, currentNextUser)
        if (foldView) {
          const anchorOriginal = toOriginalLine(term.buffer.active.viewportY)
          const viewportOffset = toDisplayLine(anchorOriginal) - term.buffer.active.viewportY
          foldView = composeFoldView(rawAnsi, foldRanges, collapsedKeys, translatorRef.current('terminal.lines'))
          writeComposed(() => {
            term.scrollToLine(Math.max(0, toDisplayLine(anchorOriginal) - viewportOffset))
            onFoldChangeRef.current?.()
          })
        } else {
          scanBuffer()
          injectFoldRows()
        }
      }

      const toggleFold = (fold: FoldRange) => {
        if (!rawAnsi) return
        openAtTop = false
        // Keep the toggled header at the same on-screen row across the rewrite.
        const beforeRow = toDisplayLine(fold.headerDisplay)
        const viewportOffset = beforeRow - term.buffer.active.viewportY
        if (collapsedKeys.has(fold.key)) collapsedKeys.delete(fold.key)
        else collapsedKeys.add(fold.key)
        recompose(() => {
          const afterRow = toDisplayLine(fold.headerDisplay)
          term.scrollToLine(Math.max(0, afterRow - viewportOffset))
        })
      }

      const setFoldsCollapsed = (
        keys: string[],
        collapsed: boolean,
        anchorOriginalRow?: number | null,
        afterApply?: () => void,
      ) => {
        if (!rawAnsi || !foldRanges.length) {
          afterApply?.()
          return
        }
        const valid = new Set(foldRanges.map(f => f.key))
        let changed = false
        for (const k of keys) {
          if (!valid.has(k)) continue
          if (collapsed && !collapsedKeys.has(k)) { collapsedKeys.add(k); changed = true }
          if (!collapsed && collapsedKeys.has(k)) { collapsedKeys.delete(k); changed = true }
        }
        if (!changed) {
          afterApply?.()
          return
        }
        openAtTop = false
        const anchor = anchorOriginalRow ?? toOriginalLine(term.buffer.active.viewportY)
        const viewportOffset = toDisplayLine(anchor) - term.buffer.active.viewportY
        recompose(() => {
          term.scrollToLine(Math.max(0, toDisplayLine(anchor) - viewportOffset))
          afterApply?.()
        })
      }

      applyFoldsRef.current = (next: FoldRange[]) => {
        const prev = foldRanges
        // A positions rebuild (202 → null → refetch, e.g. right after a cols
        // change) transiently reports zero folds. Treating that as "all folds
        // gone" wipes the collapse state and the remap predecessors, so keep
        // the current view until real ranges arrive.
        if (next.length === 0 && prev.length > 0) {
          dbg('apply-folds-skip-empty', { prevCount: prev.length })
          return
        }
        foldRanges = next
        // Fold keys embed display rows, so a cols-change re-render renames
        // every fold. Remap both state sets through the content-stable
        // successor identity (same turn, same ordinal) — otherwise every
        // resize/font change silently resets the user's collapse state to
        // all-collapsed, and only folds that truly vanished count as dropped.
        const successors = foldSuccessorKeys(prev, next)
        const valid = new Set(next.map(f => f.key))
        let dropped = false
        const collapsedBeforeRemap = collapsedKeys.size
        for (const k of [...collapsedKeys]) {
          if (valid.has(k)) continue
          collapsedKeys.delete(k)
          const renamed = successors.get(k)
          if (renamed) collapsedKeys.add(renamed)
          else dropped = true
        }
        for (const k of [...defaultedKeys]) {
          if (valid.has(k)) continue
          defaultedKeys.delete(k)
          const renamed = successors.get(k)
          if (renamed) defaultedKeys.add(renamed)
        }
        // Default every newly-seen fold to collapsed (group, tool, rollback).
        let addedDefault = false
        for (const f of next) {
          if (!defaultedKeys.has(f.key)) {
            defaultedKeys.add(f.key)
            collapsedKeys.add(f.key)
            addedDefault = true
          }
        }
        // Open race: mount applies folds before loadRender fills rawAnsi.
        // Keep fold state only; loadRender composes with collapsedKeys on first write.
        if (!rawAnsi) return
        // Do not recompose on every folds effect re-fire: `collapsedKeys.size > 0
        // || foldView` was always true after the first collapse and forced a
        // second full rewrite (and hard reattach) right after open.
        const foldSig = (rs: FoldRange[]) =>
          rs.map(f => `${f.key}:${f.headerLogical}:${f.logicalStart}:${f.logicalEnd}:${f.displayStart}:${f.displayEnd}`).join('|')
        const rangesChanged = foldSig(prev) !== foldSig(next)
        dbg('apply-folds', {
          prevCount: prev.length, nextCount: next.length,
          collapsedBeforeRemap, collapsedAfterRemap: collapsedKeys.size,
          successorCount: successors.size, dropped, rangesChanged,
          hasRawAnsi: Boolean(rawAnsi),
        })
        if (dropped || addedDefault || rangesChanged) {
          if (collapsedKeys.size > 0 || foldView || addedDefault || dropped) {
            if (writingContent || renderInFlight) {
              // A render rewrite owns the buffer right now; its completion
              // recomposes with the ranges/state we just updated. Racing it
              // would slice the old ANSI with the new ranges and supersede
              // the render's anchor restore.
              foldRecomposeDeferred = true
            } else {
              recomposePreservingViewport()
            }
          } else {
            injectFoldRows()
            injectProgressRow()
            injectUserHighlights()
            updateStickyUserMsg()
          }
        } else {
          injectFoldRows()
          injectProgressRow()
          injectUserHighlights()
          updateStickyUserMsg()
        }
      }

      // Re-apply user-message highlights when the prop changes without a
      // rewrite (e.g. positions poll landed while folds stayed the same).
      // Also refreshes the sticky bar in case the resolved message changed.
      applyUserHighlightsRef.current = () => {
        if (!hasWrittenOnce) return
        injectUserHighlights()
        updateStickyUserMsg()
      }

      const showHoverFor = (
        bl: number,
        entry: InteractionEntry,
        cellRange: TerminalCellRange | null,
        clientX: number,
        clientY: number,
      ) => {
        showHoverDecoration(bl, cellRange)
        if (tooltipEl) {
          const tip = resolveMatcherTooltip(entry.matcher.tooltip, entry.data)
          tooltipEl.textContent = tip
          if (!tip) {
            tooltipEl.style.display = 'none'
          } else {
            // Place first so getBoundingClientRect reflects multi-line size
            // (action label + full URL), then pin near the cursor without
            // leaving the viewport.
            tooltipEl.style.display = 'block'
            tooltipEl.style.left = '0px'
            tooltipEl.style.top = '0px'
            const rect = tooltipEl.getBoundingClientRect()
            let left = clientX + 14
            let top = clientY - rect.height - 10
            if (top < 4) top = clientY + 16
            if (top + rect.height > window.innerHeight - 4) {
              top = Math.max(4, window.innerHeight - rect.height - 4)
            }
            if (left + rect.width > window.innerWidth - 8) {
              left = Math.max(8, window.innerWidth - rect.width - 8)
            }
            if (left < 4) left = 4
            tooltipEl.style.left = left + 'px'
            tooltipEl.style.top = top + 'px'
          }
        }
        if (xtermScreen) xtermScreen.style.cursor = 'pointer'
      }

      let lastHover: { bl: number; cellColumn: number | null; clientX: number; clientY: number } | null = null

      const handleValidationSettled = (bl: number, entry: InteractionEntry, ok: boolean) => {
        if (disposed) return
        if (!ok) {
          const entries = interactionMap.get(bl)
          if (entries) {
            const remainingEntries = entries.filter(candidate => candidate !== entry)
            if (remainingEntries.length > 0) interactionMap.set(bl, remainingEntries)
            else interactionMap.delete(bl)
          }
          return
        }
        if (lastHover?.bl === bl) {
          const currentInteraction = resolveInteractionAt(bl, lastHover.cellColumn)
          if (currentInteraction?.entry === entry) {
            showHoverFor(bl, entry, currentInteraction.cellRange, lastHover.clientX, lastHover.clientY)
          }
        }
      }

      const ensureEntryValidation = (bl: number, entry: InteractionEntry, lineText: string): Promise<boolean> => {
        const validate = entry.matcher.validate
        if (!validate) return Promise.resolve(true)
        return pendingClick.ensureValidation(
          entry,
          () => validate(lineText, entry.data),
          ok => handleValidationSettled(bl, entry, ok),
        )
      }

      onMouseDown = (e: MouseEvent) => {
        if (e.button !== 0) return
        pointerPressState = beginTerminalPointerPress(
          e.clientX,
          e.clientY,
          captureTerminalSelectionSnapshot(term),
        )
      }

      onMouseMove = (e: MouseEvent) => {
        if (pointerPressState) {
          if ((e.buttons & 1) === 0) {
            pointerPressState = null
          } else {
            const movedPx = recordTerminalPointerMove(pointerPressState, e.clientX, e.clientY)
            if (movedPx > TERMINAL_CLICK_DRAG_THRESHOLD_PX) {
              hideHover()
              return
            }
          }
        }
        if (!interactionMap.size) { hideHover(); return }
        const { bufferLine: bl, cellColumn } = getMousePosition(e)
        if (bl === null) { hideHover(); lastHover = null; return }
        const interaction = resolveInteractionAt(bl, cellColumn)
        lastHover = { bl, cellColumn, clientX: e.clientX, clientY: e.clientY }
        if (!interaction) { hideHover(); return }
        const { entry, cellRange } = interaction

        // Rows with a validator only get the affordance once it confirms
        // (e.g. the detected path really exists). The mouse may sit still
        // while the check resolves, so completion re-shows from lastHover.
        if (entry.matcher.validate) {
          const state = interactionValidity.get(entry)
          if (state === undefined || state === 'pending') {
            hideHover()
            const text = entry.scannedText
              ?? term.buffer.active.getLine(bl)?.translateToString(true)
              ?? ''
            void ensureEntryValidation(bl, entry, text)
            return
          }
          if (state !== true) { hideHover(); return }
        }
        showHoverFor(bl, entry, cellRange, e.clientX, e.clientY)
      }

      onMouseLeave = () => {
        lastHover = null
        hideHover()
      }

      onClick = (e: MouseEvent) => {
        if (e.button !== 0) return
        pendingClick.invalidatePendingClick()
        const press = pointerPressState
        pointerPressState = null
        if (
          shouldSuppressTerminalClick({
            press,
            clientX: e.clientX,
            clientY: e.clientY,
            selectionAfter: captureTerminalSelectionSnapshot(term),
          })
        ) {
          return
        }
        const { bufferLine: bl, cellColumn, textOffset } = getMousePosition(e)
        if (bl === null) return
        const interaction = resolveInteractionAt(bl, cellColumn)
        if (!interaction) return
        const { entry } = interaction
        // Wrapped matches report the text and range the matcher scanned,
        // so handlers that re-derive a token from `lineText` see the
        // complete token instead of one display row of it.
        const lineText = entry.scannedText
          ?? term.buffer.active.getLine(bl)?.translateToString(true)
          ?? ''
        const meta: TerminalActivateMeta = {
          clientX: e.clientX,
          clientY: e.clientY,
          cellColumn,
          textOffset: entry.scannedRange?.start ?? entry.textRange?.start ?? textOffset,
          lineText,
          textRange: entry.textRange ?? undefined,
        }
        if (entry.matcher.validate) {
          const state = interactionValidity.get(entry)
          if (state === false) return
          if (state === undefined || state === 'pending') {
            const validate = entry.matcher.validate
            void pendingClick.activateAfterValidation({
              entry,
              validate: () => validate(lineText, entry.data),
              onSettled: ok => handleValidationSettled(bl, entry, ok),
              onActivate: () => {
                if (disposed) return
                entry.matcher.onActivate(bl, entry.data, entry.matchIndex, meta)
              },
            })
            return
          }
        }
        e.preventDefault()
        e.stopPropagation()
        entry.matcher.onActivate(bl, entry.data, entry.matchIndex, meta)
      }

      onCtxMenu = (e: MouseEvent) => {
        e.preventDefault()
        pendingClick.invalidatePendingClick()
        const { bufferLine: bl, cellColumn, textOffset: rowTextOffset } = getMousePosition(e)
        // Cell and text offsets come from the same xterm MouseService call.
        // Join soft-wrapped rows so right-click on a long path (write header)
        // still resolves the full token for "打开文件".
        let lineText = ''
        let textOffset = rowTextOffset
        if (bl !== null) {
          const start = wrapGroupStart(bl)
          lineText = joinWrappedLineText(start)
          if (textOffset !== null && bl > start) {
            const buf = term.buffer.active
            for (let r = start; r < bl; r++) {
              textOffset += buf.getLine(r)?.translateToString(true).length ?? 0
            }
          }
        }
        onContextMenuRef.current?.({
          clientX: e.clientX,
          clientY: e.clientY,
          originalRow: bl !== null ? toOriginalLine(bl) : null,
          cellColumn,
          textOffset,
          lineText,
          selectionText: term.getSelection(),
          collapsedFoldKeys: [...collapsedKeys],
        })
      }

      eventTarget.addEventListener('mousedown', onMouseDown, true)
      eventTarget.addEventListener('mousemove', onMouseMove)
      eventTarget.addEventListener('mouseleave', onMouseLeave)
      eventTarget.addEventListener('click', onClick)
      // The custom menu replaces the browser one across the whole terminal
      // area (container, not just the text screen).
      container.addEventListener('contextmenu', onCtxMenu)

      const getMetrics = (): ScrollMetrics => ({
        scrollTop: term.buffer.active.viewportY * TERMINAL_LINE_HEIGHT,
        scrollHeight: term.buffer.active.length * TERMINAL_LINE_HEIGHT,
        clientHeight: term.rows * TERMINAL_LINE_HEIGHT,
      })
      const publishBufferSize = () => {
        container.dataset.bufferLines = String(term.buffer.active.length)
        container.dataset.scrollback = String(term.options.scrollback ?? '')
        // Test/diagnostic observability: the DOM scroller's scrollTop does not
        // reflect xterm's buffer viewport, so publish the source of truth.
        container.dataset.viewportY = String(term.buffer.active.viewportY)
      }
      let lastMetrics: ScrollMetrics | undefined
      metricsBatcher = createFrameBatcher(metrics => {
        if (
          lastMetrics
          && lastMetrics.scrollTop === metrics.scrollTop
          && lastMetrics.scrollHeight === metrics.scrollHeight
          && lastMetrics.clientHeight === metrics.clientHeight
        ) {
          return
        }
        lastMetrics = metrics
        publishBufferSize()
        onScrollMetricsRef.current?.(metrics)
      })
      const queueMetrics = () => metricsBatcher?.push(getMetrics())

      const writeChunk = (chunk: string) => new Promise<void>(resolve => term.write(chunk, resolve))

      const finalizeInitialStream = (generation: number) => {
        hasWrittenOnce = true
        finishInitialLoading()
        dropFirstPaintOverlay()
        scanBuffer()
        injectFoldRows()
        injectProgressRow()
        injectUserHighlights()
        updateStickyUserMsg()
        queueMetrics()
        if (pendingInitialAnchor) {
          restoreAnchor(pendingInitialAnchor)
          pendingInitialAnchor = null
        } else if (pendingInitialScrollLine != null) {
          openAtTop = false
          term.scrollToLine(pendingInitialScrollLine)
          pendingInitialScrollLine = null
        }
        stickOpenAtTop()
        forceViewportRepaint('initial-stream-done', { soft: true })
        openAtTopGraceUntil = performance.now() + 800
        writingContent = false
        scheduleFinishPaint(generation, 'post-initial-stream')
      }

      const loadRender = async (cols: number) => {
        renderAbort?.abort()
        const controller = new AbortController()
        renderAbort = controller
        const generation = ++renderGeneration
        const isCurrent = () => !disposed && !controller.signal.aborted && generation === renderGeneration
        renderInFlight = true

        try {
          if (!hasWrittenOnce) {
            const streamStartedAt = performance.now()
            const streamRepaintGeneration = ++repaintGeneration
            if (finishPaintTimeout) {
              clearTimeout(finishPaintTimeout)
              finishPaintTimeout = null
            }
            if (hardRepaintTimer) {
              clearTimeout(hardRepaintTimer)
              hardRepaintTimer = null
            }
            let firstChunk = true
            writingContent = true
            rawAnsi = ''
            foldView = null
            let streamedLineEstimate = 0
            growScrollback(expectedLinesRef.current)
            pendingClick.clearValidationCache()
            term.reset()
            await writeChunk('\x1b[3J')
            const ansi = await streamRenderANSI(activeSessionId, cols, tsKinds, async chunk => {
              if (!isCurrent()) return
              streamedLineEstimate += estimateRenderedLineCount(chunk, cols)
              growScrollback(streamedLineEstimate)
              if (awaitingFirstPaintRef.current && hasVisibleText(chunk)) {
                visibleWritePending = true
              }
              await writeChunk(chunk)
              if (!isCurrent()) return
              queueMetrics()
              if (firstChunk) {
                firstChunk = false
                dbg('initial-stream-first-chunk', {
                  ms: Math.round(performance.now() - streamStartedAt),
                  bytes: chunk.length,
                  cols,
                })
              }
              // xterm parks at the tail while large writes arrive. Keep the
              // first screen visible so streaming improves perceived load.
              if (openAtTop) term.scrollToLine(0)
            }, controller.signal)
            if (!isCurrent()) return
            rawAnsi = ansi
            dbg('initial-stream-done', {
              ms: Math.round(performance.now() - streamStartedAt),
              bytes: ansi.length,
              cols,
            })
            if (collapsedKeys.size > 0) {
              writingContent = false
              foldView = composeFoldView(rawAnsi, foldRanges, collapsedKeys, translatorRef.current('terminal.lines'))
              writeComposed(() => {
                renderInFlight = false
                onFoldChangeRef.current?.()
              })
            } else {
              renderInFlight = false
              finalizeInitialStream(streamRepaintGeneration)
            }
            return
          }

          // Cols-change re-render (panel/window resize): the re-wrapped buffer
          // bears no row relation to the old one, and xterm would park at the
          // tail. The anchor comes from the ResizeObserver's pre-reflow
          // capture when available (fit() already shifted viewportY by the
          // time this debounced render runs); live capture is the fallback.
          const preResize = preResizeViewport
          preResizeViewport = null
          const tailPinned = preResize ? preResize.tailPinned : isTailPinned()
          const anchor = preResize ? preResize.anchor : (openAtTop || tailPinned ? null : captureAnchor())
          const ansi = await fetchRenderANSI(activeSessionId, cols, tsKinds, controller.signal)
          if (!isCurrent()) return
          rawAnsi = ansi
          foldView = collapsedKeys.size > 0 ? composeFoldView(rawAnsi, foldRanges, collapsedKeys, translatorRef.current('terminal.lines')) : null
          writeComposed(() => {
            renderInFlight = false
            if (foldView) onFoldChangeRef.current?.()
            if (tailPinned) term.scrollToBottom()
            else if (anchor) restoreAnchor(anchor)
          })
        } catch (err) {
          if (!isCurrent()) return
          writingContent = false
          renderInFlight = false
          finishInitialLoading()
          dropFirstPaintOverlay()
          removeSnapshot?.()
          const message = err instanceof Error ? err.message : String(err)
          term.write(`\x1b[31mError loading render: ${message}\x1b[0m`)
        }
      }

      const scheduleRender = (cols: number, delay: number) => {
        if (resizeDebounce) clearTimeout(resizeDebounce)
        resizeDebounce = setTimeout(() => {
          resizeDebounce = null
          if (disposed || cols !== currentCols) return
          onColsReadyRef.current?.(cols)
          void loadRender(cols)
        }, delay)
      }

      // Search strategy (long sessions — 8k+ buffer lines):
      // 1) Navigate with NO decorations (selection only) — stays snappy.
      // 2) n/m via time-sliced counter when highlight-all is off.
      // 3) Optional all-match decorations only when highlight-all is on,
      //    deferred so typing/stepping never waits on DOM marker creation.
      // Visual styling for decorations lives in app.css.
      const applyHighlightAllClass = (on: boolean) => {
        container.classList.toggle('si-search-active-only', !on)
      }
      const baseSearchOpts = (o: Pick<TerminalSearchOptions, 'caseSensitive' | 'wholeWord' | 'regex'>) => ({
        caseSensitive: o.caseSensitive,
        wholeWord: o.wholeWord,
        regex: o.regex,
      })
      const decorationSearchOpts = (o: Pick<TerminalSearchOptions, 'caseSensitive' | 'wholeWord' | 'regex'>) => ({
        ...baseSearchOpts(o),
        decorations: {
          matchOverviewRuler: '#facc15',
          // The inline outline this sets is the only DOM marker of the
          // active match in addon-search 0.16 (see app.css); the visible
          // outline itself is suppressed there in favor of a background.
          activeMatchBorder: '#f59e0b',
          activeMatchColorOverviewRuler: '#f59e0b',
        },
      })
      // addon-search 0.16 overwrites lastSearchOptions before diffing them,
      // so an option change alone never refreshes the all-match highlight;
      // clearing the cached term forces the next find to re-highlight.
      let lastSearchOptsKey = ''
      const invalidateSearchOnOptionChange = (o: Pick<TerminalSearchOptions, 'caseSensitive' | 'wholeWord' | 'regex'>) => {
        const key = `${o.caseSensitive}|${o.wholeWord}|${o.regex}`
        if (key !== lastSearchOptsKey) {
          lastSearchOptsKey = key
          searchAddon.clearDecorations()
        }
      }
      let searchResultsCb: ((index: number, count: number) => void) | null = null
      let lastSearchQuery = ''
      let lastSearchOpts: TerminalSearchOptions = {
        caseSensitive: false, wholeWord: false, regex: false, highlightAll: false,
      }
      // Stable n/m for the current query. Count is computed once per query+opts;
      // stepping only adjusts index so the counter does not thrash.
      let lastCountKey = ''
      let lastKnownCount = 0
      let lastKnownIndex = -1
      // When first/last jumps before the async count finishes, prefer the
      // edge over a stale selection-mapped index from the previous pass.
      let searchIndexHint: 'first' | 'last' | null = null
      let searchNavGen = 0
      let searchChromeGen = 0
      let searchChromeTimer: ReturnType<typeof setTimeout> | null = null
      const countKeyOf = (query: string, o: Pick<TerminalSearchOptions, 'caseSensitive' | 'wholeWord' | 'regex'>) =>
        `${query}\0${o.caseSensitive}|${o.wholeWord}|${o.regex}`
      // Runtime clearDecorations(retainCachedSearchTerm) — typings omit the arg.
      const clearSearchDecorations = (retainCachedTerm: boolean) => {
        ;(searchAddon as { clearDecorations(retain?: boolean): void }).clearDecorations(retainCachedTerm)
      }
      const cancelSearchChrome = () => {
        searchChromeGen++
        if (searchChromeTimer !== null) {
          clearTimeout(searchChromeTimer)
          searchChromeTimer = null
        }
      }
      cancelSearchChromeRef = cancelSearchChrome
      const reportSearchResults = (index: number, count: number) => {
        lastKnownIndex = index
        lastKnownCount = count
        searchResultsCb?.(index, count)
      }
      // After a decoration-free navigate, rebuild all-match highlights without
      // advancing: clearDecorations drops the cached term so the next findNext
      // with decorations re-selects the current match and paints markers.
      const runHighlightPass = (query: string, o: TerminalSearchOptions) => {
        if (!query || disposed) return
        try {
          // Must drop cached term so findNext re-selects the current hit.
          clearSearchDecorations(false)
          searchAddon.findNext(query, decorationSearchOpts(o))
        } catch { /* invalid regex */ }
      }
      const runCountPass = (query: string, o: TerminalSearchOptions, gen: number, key: string) => {
        void countTerminalMatches(term, query, baseSearchOpts(o), {
          maxCount: 9999,
          linesPerSlice: 500,
          isCancelled: () => disposed || gen !== searchChromeGen || lastSearchQuery !== query || lastCountKey !== key,
          // No per-slice onProgress: short terms (e.g. "AV") yield thousands of
          // hits and would thrash the n/m display for seconds.
        }).then((r) => {
          if (disposed || gen !== searchChromeGen || lastSearchQuery !== query || lastCountKey !== key) return
          const hint = searchIndexHint
          searchIndexHint = null
          // Prefer an explicit first/last jump, then selection mapping, then
          // the last stepped index.
          const index = hint === 'first'
            ? 0
            : hint === 'last' && r.count > 0
              ? r.count - 1
              : r.index >= 0 ? r.index : (lastKnownIndex >= 0 ? lastKnownIndex : 0)
          reportSearchResults(index, r.count)
        })
      }
      /** Decorations and/or a one-shot count after navigate. Never wipe the
       *  addon search-term cache when only dropping markers — that broke Enter
       *  stepping (same match re-selected forever). */
      const scheduleSearchChrome = (
        query: string,
        o: TerminalSearchOptions,
        chrome: { recount: boolean },
      ) => {
        cancelSearchChrome()
        const gen = searchChromeGen
        const key = countKeyOf(query, o)
        // Defer so the current frame paints the selection before heavy work.
        searchChromeTimer = setTimeout(() => {
          searchChromeTimer = null
          if (disposed || gen !== searchChromeGen || lastSearchQuery !== query) return
          if (o.highlightAll) {
            runHighlightPass(query, o)
            // Decorations path fires onDidChangeResults (capped at highlightLimit).
          }
          // HL off: do NOT clearDecorations here. Even retainCachedTerm=true still
          // tears down result-tracker state and was observed to leave Enter unable
          // to move the real selection while the n/m counter kept incrementing.
          if (chrome.recount) {
            lastCountKey = key
            runCountPass(query, o, gen, key)
          }
        }, 0)
      }
      const disposeSearchResults = searchAddon.onDidChangeResults(r => {
        // Only surface addon counts while highlight-all decorations are active;
        // otherwise the async counter owns n/m.
        if (lastSearchOpts.highlightAll) {
          reportSearchResults(r.resultIndex, r.resultCount)
        }
      })
      disposeSearchResultsRef = disposeSearchResults

      type SearchNavKind = 'next' | 'prev' | 'first' | 'last'
      const reportAfterNavigate = (
        kind: SearchNavKind,
        isNewQuery: boolean,
        key: string,
        query: string,
        opts: TerminalSearchOptions,
        moved: boolean,
      ) => {
        const jumpToEdge = kind === 'first' || kind === 'last'
        if (isNewQuery || (jumpToEdge && lastKnownCount === 0)) {
          searchIndexHint = kind === 'first' ? 'first' : kind === 'last' ? 'last' : null
          lastCountKey = key
          lastKnownIndex = kind === 'last' ? -1 : 0
          lastKnownCount = 0
          searchResultsCb?.(-1, -1)
          scheduleSearchChrome(query, opts, { recount: true })
        } else if (jumpToEdge) {
          searchIndexHint = null
          reportSearchResults(kind === 'first' ? 0 : lastKnownCount - 1, lastKnownCount)
          if (opts.highlightAll) {
            scheduleSearchChrome(query, opts, { recount: false })
          }
        } else {
          searchIndexHint = null
          if (moved && lastKnownCount > 0) {
            if (kind === 'next') {
              const nextIdx = lastKnownIndex < 0 ? 0 : (lastKnownIndex + 1) % lastKnownCount
              reportSearchResults(nextIdx, lastKnownCount)
            } else {
              const prevIdx = lastKnownIndex < 0
                ? lastKnownCount - 1
                : (lastKnownIndex - 1 + lastKnownCount) % lastKnownCount
              reportSearchResults(prevIdx, lastKnownCount)
            }
          } else if (lastKnownCount > 0) {
            reportSearchResults(lastKnownIndex < 0 ? 0 : lastKnownIndex, lastKnownCount)
          }
          if (opts.highlightAll) {
            scheduleSearchChrome(query, opts, { recount: false })
          }
        }
      }
      const runSearchNavigate = (query: string, opts: TerminalSearchOptions, kind: SearchNavKind): boolean => {
        invalidateSearchOnOptionChange(opts)
        applyHighlightAllClass(opts.highlightAll)
        const key = countKeyOf(query, opts)
        const isNewQuery = key !== lastCountKey
        lastSearchQuery = query
        lastSearchOpts = opts
        const gen = ++searchNavGen
        try {
          const jumpToEdge = kind === 'first' || kind === 'last'
          const before = term.getSelectionPosition()
          // Backspace/edit: if the current hit still contains the new query,
          // keep it. A sync addon-search walk of a 7k-message buffer froze the
          // input on every keystroke.
          if (
            !jumpToEdge
            && isNewQuery
            && selectionTextMatchesQuery(term.getSelection(), query, baseSearchOpts(opts))
          ) {
            reportAfterNavigate(kind, true, key, query, opts, false)
            return true
          }
          const bufLen = term.buffer.active.length
          const start = (() => {
            if (kind === 'first') {
              return { direction: 'next' as const, startRow: 0, startCol: 0, inclusive: true, wrap: false }
            }
            if (kind === 'last') {
              return {
                direction: 'prev' as const,
                startRow: Math.max(0, bufLen - 1),
                startCol: term.cols,
                inclusive: true,
                wrap: false,
              }
            }
            if (before) {
              if (kind === 'next') {
                return isNewQuery
                  ? { direction: 'next' as const, startRow: before.start.y, startCol: before.start.x, inclusive: true, wrap: true }
                  : { direction: 'next' as const, startRow: before.end.y, startCol: before.end.x, inclusive: true, wrap: true }
              }
              return {
                direction: 'prev' as const,
                startRow: before.start.y,
                startCol: before.start.x,
                inclusive: false,
                wrap: true,
              }
            }
            if (kind === 'prev') {
              return {
                direction: 'prev' as const,
                startRow: Math.max(0, bufLen - 1),
                startCol: term.cols,
                inclusive: true,
                wrap: true,
              }
            }
            return { direction: 'next' as const, startRow: 0, startCol: 0, inclusive: true, wrap: true }
          })()
          void findTerminalMatch(term, query, baseSearchOpts(opts), {
            ...start,
            linesPerSlice: 400,
            isCancelled: () => disposed || gen !== searchNavGen || lastSearchQuery !== query,
          }).then(found => {
            if (disposed || gen !== searchNavGen || lastSearchQuery !== query) return
            if (!found) {
              cancelSearchChrome()
              clearSearchDecorations(false)
              lastCountKey = ''
              reportSearchResults(-1, 0)
              return
            }
            const bufLen = term.buffer.active.length
            const row = Math.max(0, Math.min(found.row, Math.max(0, bufLen - 1)))
            const col = Math.max(0, Math.min(found.col, Math.max(0, term.cols - 1)))
            term.select(col, row, Math.max(1, found.length))
            openAtTop = false
            term.scrollToLine(Math.max(0, row - Math.floor(term.rows / 2)))
            forceViewportRepaint('search-select', { soft: true })
            const after = term.getSelectionPosition()
            const moved = !!after && (
              !before
              || before.start.y !== after.start.y
              || before.start.x !== after.start.x
              || before.end.y !== after.end.y
              || before.end.x !== after.end.x
            )
            reportAfterNavigate(kind, isNewQuery, key, query, opts, moved)
          }).catch(() => {
            if (gen !== searchNavGen) return
            // invalid regex mid-typing
          })
          return true
        } catch {
          return false
        }
      }

      if (controlRef) {
        controlRef.current = {
          scrollToLine: (line) => {
            if (line > 0) openAtTop = false
            term.scrollToLine(line)
          },
          scrollToLineCentered: (line) => {
            openAtTop = false
            term.scrollToLine(Math.max(0, line - Math.floor(term.rows / 2)))
          },
          getMetrics,
          getSelectionText: () => term.getSelection(),
          getViewportTopLine: () => term.buffer.active.viewportY,
          setLineMatchers: (matchers) => {
            lineMatchers = matchers
            if (term.buffer.active.length > 1) {
              scanBuffer()
              injectFoldRows()
              injectProgressRow()
              injectUserHighlights()
              updateStickyUserMsg()
            }
          },
          flashLines,
          flashSearchMatch: (query) => {
            if (!query || !hasWrittenOnce) return false
            try {
              // Navigation-only — never pay for all-match decorations here.
              cancelSearchChrome()
              clearSearchDecorations(false)
              const found = searchAddon.findNext(query, baseSearchOpts({
                caseSensitive: false,
                wholeWord: false,
                regex: false,
              }))
              const selection = term.getSelectionPosition()
              if (found && selection) {
                openAtTop = false
                const line = selection.start.y
                term.scrollToLine(Math.max(0, line - Math.floor(term.rows / 2)))
                flashLines(line, 1)
              }
              return found
            } catch {
              return false
            }
          },
          flashSearchOccurrence: async (query, rowRanges, context, isCancelled) => {
            if (!hasWrittenOnce || writingContent || rowRanges.length === 0) return false
            const originalGeneration = repaintGeneration
            const originalCols = term.cols
            const originalBufferLength = term.buffer.active.length
            const searchIsCancelled = () => disposed || isCancelled() || writingContent
              || repaintGeneration !== originalGeneration || term.cols !== originalCols
              || term.buffer.active.length !== originalBufferLength
            // Compare nearby source text on the same line. Terminal headers,
            // prefixes and neighboring source lines can differ from the index.
            const beforeLines = context.before.replace(/^…/, '').toLowerCase().split('\n')
            const before = beforeLines[beforeLines.length - 1]!
            const after = context.after.replace(/…$/, '').split('\n')[0]!.toLowerCase()
            const hasContext = Boolean(before.trim() || after.trim())
            const match = await findTerminalMatch(term, query, {
              caseSensitive: false, wholeWord: false, regex: false,
            }, {
              direction: 'next',
              startRow: rowRanges[0]!.start,
              startCol: 0,
              inclusive: true,
              wrap: false,
              rowRanges,
              matchesContext: (text, span) => {
                if (!hasContext) return text.trim().toLowerCase() === query.toLowerCase()
                const end = span.offset + span.length
                return text.slice(0, span.offset).toLowerCase().endsWith(before)
                  && text.slice(end).toLowerCase().startsWith(after)
              },
              isCancelled: searchIsCancelled,
            })
            if (!match || searchIsCancelled()) return false
            searchNavGen++
            openAtTop = false
            term.select(match.col, match.row, Math.max(1, match.length))
            if (searchResultsCb && lastSearchQuery) {
              cancelSearchChrome()
              searchIndexHint = null
              const countKey = countKeyOf(lastSearchQuery, lastSearchOpts)
              lastCountKey = countKey
              void runCountPass(lastSearchQuery, lastSearchOpts, searchChromeGen, countKey)
            }
            term.scrollToLine(Math.max(0, match.row - Math.floor(term.rows / 2)))
            forceViewportRepaint('search-select', { soft: true })
            flashLines(match.row, 1)
            return true
          },
          toDisplayLine,
          logicalToDisplayLine,
          toOriginalLine,
          getViewportAnchor: () => {
            if (disposed) return null
            try {
              const buf = term.buffer.active
              const center = buf.viewportY + Math.floor(term.rows / 2)
              return toOriginalLine(center)
            } catch {
              return null
            }
          },
          jumpToPosition: (lineStart, logicalStart) => {
            if (execJump(lineStart, logicalStart, false)) {
              // Immediate success supersedes any older deferred jump — without
              // this the stale request would fire on the next buffer scan and
              // drag the user away from where they just landed.
              clearPendingJump()
              return
            }
            clearPendingJump()
            pendingJump = { lineStart, logicalStart, deadline: Date.now() + 15000 }
            pendingJumpTimer = setTimeout(() => {
              pendingJumpTimer = null
              if (disposed || !pendingJump) return
              const j = pendingJump
              pendingJump = null
              execJump(j.lineStart, j.logicalStart, true)
            }, 15000)
          },
          hiddenLineCount: () => foldView?.hiddenTotal ?? 0,
          captureViewportAnchor: () => captureAnchor(),
          setFoldsCollapsed,
          getCollapsedFoldKeys: () => [...collapsedKeys],
          searchNext: (query, opts) => runSearchNavigate(query, opts, 'next'),
          searchPrev: (query, opts) => runSearchNavigate(query, opts, 'prev'),
          searchFirst: (query, opts) => runSearchNavigate(query, opts, 'first'),
          searchLast: (query, opts) => runSearchNavigate(query, opts, 'last'),
          searchClear: () => {
            searchNavGen++
            cancelSearchChrome()
            lastSearchQuery = ''
            lastCountKey = ''
            searchIndexHint = null
            clearSearchDecorations(false)
            term.clearSelection() // the active match is selection-backed
            reportSearchResults(-1, 0)
            forceViewportRepaint('search-clear', { soft: true })
          },
          setSearchHighlightAll: (on) => {
            applyHighlightAllClass(on)
            lastSearchOpts = { ...lastSearchOpts, highlightAll: on }
            if (!lastSearchQuery) return
            if (on) {
              // Rebuild decorations for the current query without advancing.
              scheduleSearchChrome(lastSearchQuery, lastSearchOpts, { recount: false })
            } else {
              // Keep cached term so ↑/↓ still step; drop markers only.
              clearSearchDecorations(true)
              // Re-count with uncapped async counter if we only had the
              // decoration-capped total from HL-on.
              const key = countKeyOf(lastSearchQuery, lastSearchOpts)
              lastCountKey = key
              const gen = ++searchChromeGen
              runCountPass(lastSearchQuery, lastSearchOpts, gen, key)
            }
          },
          refreshContent: async () => {
            if (!hasWrittenOnce || currentCols === 0) return 'unchanged'
            const requestedSessionId = activeSessionId
            const requestedGeneration = renderGeneration
            const ansi = await fetchRenderANSI(requestedSessionId, currentCols, tsKinds)
            if (disposed || requestedSessionId !== activeSessionId || requestedGeneration !== renderGeneration || ansi === rawAnsi) return 'unchanged'
            const buf = term.buffer.active
            // Pin to bottom when already there, or when live-follow is on
            // (explicit tail -f mode for active sessions).
            // Explicit follow-output always pins bottom. The openAtTop guard
            // only blocks the "already at bottom" heuristic so a post-write
            // park does not defeat open-at-top on first load.
            const pinBottom = followOutputRef.current || (!openAtTop && buf.viewportY >= buf.baseY)
            const gestureGeneration = readingGestureGeneration
            if (pinBottom) openAtTop = false

            // Pure append: rendering is deterministic, so as long as nothing
            // structural changed upstream (an in-progress group header's n/m
            // counter, a collapsed fold), the old ANSI is a strict prefix and
            // the delta streams straight into the buffer.
            if (collapsedKeys.size === 0 && !foldView && ansi.startsWith(rawAnsi)) {
              const suffix = ansi.slice(rawAnsi.length)
              rawAnsi = ansi
              growScrollback(term.buffer.active.length + estimateRenderedLineCount(suffix, currentCols))
              await new Promise<void>(resolve => term.write(suffix, () => {
                scanBuffer()
                injectFoldRows()
                injectProgressRow()
                injectUserHighlights()
                updateStickyUserMsg()
                queueMetrics()
                resolve()
              }))
              if (gestureGeneration === readingGestureGeneration) {
                if (pinBottom) term.scrollToBottom()
                else if (openAtTop) term.scrollToLine(0)
              }
              return 'appended'
            }

            const keepRow = buf.viewportY
            const anchor = captureAnchor()
            rawAnsi = ansi
            foldView = collapsedKeys.size > 0 ? composeFoldView(rawAnsi, foldRanges, collapsedKeys, translatorRef.current('terminal.lines')) : null
            await new Promise<void>(resolve => writeComposed(() => {
              if (gestureGeneration !== readingGestureGeneration) {
                resolve()
                return
              }
              if (pinBottom) {
                openAtTop = false
                term.scrollToBottom()
              } else if (openAtTop) {
                term.scrollToLine(0)
              } else if (anchor) {
                // Structural live rewrite: restore the reading position in
                // logical space; the old display row (keepRow) can point at
                // different content once upstream counters/folds shifted.
                restoreAnchor(anchor)
              } else {
                term.scrollToLine(keepRow)
              }
              resolve()
            }))
            // Unconditional: even without a fold-shape change the rewrite
            // shifted rows, so the search bar's n/m and highlights re-run.
            onFoldChangeRef.current?.()
            return 'rewritten'
          },
          setSearchResultsListener: (cb) => { searchResultsCb = cb },
        }
      }

      disposeOnFirstPaint = term.onRender(({ start, end }) => {
        if (visibleWritePending) {
          dropFirstPaintOverlay()
          return
        }
        // Watchdog: any render that actually painted visible buffer rows
        // means the terminal is showing content, whatever the write-chunk
        // accounting said — never keep the overlay up over a working
        // terminal.
        if (!awaitingFirstPaintRef.current || !hasWrittenOnce) return
        const buf = term.buffer.active
        const scanEnd = Math.min(end, start + 60)
        for (let row = Math.max(0, start); row <= scanEnd; row++) {
          const line = buf.getLine(row)
          if (line && /\S/.test(line.translateToString(true))) {
            dropFirstPaintOverlay()
            return
          }
        }
      })

      // Release the initial top pin before xterm processes a reading gesture.
      // Scrolling upward also pauses live follow so the next update cannot
      // pull the reader back to the tail.
      const releaseInitialPosition = () => {
        readingGestureGeneration++
        openAtTop = false
        pendingInitialAnchor = null
        pendingInitialScrollLine = null
        removeSnapshot?.()
      }
      const pauseFollowForReading = () => {
        if (!followOutputRef.current) return
        followOutputRef.current = false
        onFollowDisableRef.current?.()
      }
      const onReadingWheel = (event: WheelEvent) => {
        if (event.deltaY === 0 || event.ctrlKey) return
        releaseInitialPosition()
        if (event.deltaY < 0) pauseFollowForReading()
      }
      const onReadingPointer = (event: PointerEvent) => {
        if (!(event.target instanceof Element) || !event.target.closest('.scrollbar, .xterm-viewport')) return
        releaseInitialPosition()
        pauseFollowForReading()
      }
      const onReadingKey = (event: KeyboardEvent) => {
        if (!event.shiftKey || !['PageUp', 'PageDown', 'Home', 'End'].includes(event.key)) return
        releaseInitialPosition()
        if (event.key === 'PageUp' || event.key === 'Home') pauseFollowForReading()
      }
      container.addEventListener('wheel', onReadingWheel, { capture: true, passive: true })
      container.addEventListener('pointerdown', onReadingPointer, true)
      container.addEventListener('keydown', onReadingKey, true)
      disposeReadingGestures = () => {
        container.removeEventListener('wheel', onReadingWheel, true)
        container.removeEventListener('pointerdown', onReadingPointer, true)
        container.removeEventListener('keydown', onReadingKey, true)
      }

      disposeOnScroll = term.onScroll(() => {
        // User (or intentional programmatic) scroll away from the top ends
        // open-at-top mode. Ignore mid-rewrite scrolls and the short grace
        // after writes (xterm's bottom park / lagging scroll events).
        if (
          !writingContent
          && openAtTop
          && performance.now() >= openAtTopGraceUntil
          && term.buffer.active.viewportY > 0
        ) {
          openAtTop = false
        } else if (
          openAtTop
          && !followOutputRef.current
          && term.buffer.active.viewportY > 0
        ) {
          // During rewrite/grace, pull back to the top if something nudged us.
          term.scrollToLine(0)
        }
        pendingClick.invalidatePendingClick()
        clearHoverDecoration()
        if (tooltipEl) tooltipEl.style.display = 'none'
        if (xtermScreen) xtermScreen.style.cursor = ''
        queueMetrics()
        updateStickyUserMsg()
        // Diagnose scroll→blank: coalesce leading-edge samples into a
        // single debug line per animation frame so we don't spam.
        if (TERM_DEBUG) {
          const buf = term.buffer.active
          const c = container.querySelector<HTMLElement>('.xterm-screen canvas')
          dbg('scroll', {
            viewportY: buf.viewportY, baseY: buf.baseY, bufLen: buf.length, rows: term.rows,
            canvasW: c?.clientWidth, canvasH: c?.clientHeight,
            snapshotActive: removeSnapshot !== null,
          })
        }
      })

      disposeOnSelectionChange = term.onSelectionChange(() => {
        recordTerminalSelectionMutation(pointerPressState)
        // Selecting text is another reported trigger for the white-screen
        // symptom. xterm redraws the viewport glpyhs to overlay selection
        // styling; if the WebGL renderer's glyph atlas is stale or its
        // canvas was concurrently resized, this redraw may paint the buffer
        // clear and only a later click (force-repaint) restores it. Log the
        // selection's buffer span plus the live canvas dimensions so a
        // capture of logs around a real blank reveal what the renderer
        // thinks the screen looks like at that instant.
        if (!TERM_DEBUG) return
        const sel = term.getSelection() // returns '' when selection cleared
        const c = container.querySelector<HTMLElement>('.xterm-screen canvas')
        dbg('selection-change', {
          len: sel.length, snapshotActive: removeSnapshot !== null,
          canvasW: c?.clientWidth, canvasH: c?.clientHeight,
          cols: term.cols, rows: term.rows, webglDegraded,
        })
      })

      observer = new ResizeObserver(entries => {
        // 0×0 or out-of-view containers are the most likely scroll→blank
        // trigger: xterm's fit() can clamp cols/rows to 0 while a parent
        // scroll container briefly reports zero height, after which the
        // WebGL renderer holds a cleared buffer until something forces a
        // repaint (a click → focus does). Log the observed content rect so
        // we can confirm or rule it out.
        const er = entries[0]?.contentRect
        dbg('resize', { w: er?.width, h: er?.height, containerW: container.clientWidth, containerH: container.clientHeight })
        // fit() reflows soft wraps and shifts viewportY by a row or more —
        // that reflow is lossy, so the reading position must be captured
        // BEFORE it. Only width changes can alter cols, and only the first
        // pre-reflow capture of a resize burst is content-accurate.
        if (hasWrittenOnce && er && er.width > 0 && er.width !== lastObservedWidth && !preResizeViewport) {
          preResizeViewport = {
            anchor: openAtTop ? null : captureAnchor(),
            tailPinned: isTailPinned(),
          }
        }
        lastObservedWidth = er?.width ?? lastObservedWidth
        fitAddon.fit()
        queueMetrics()
        updateStickyUserMsg()
        const newCols = term.cols
        if (er && (er.width === 0 || er.height === 0)) dbg('resize-zero-detected', { colsAfterFit: term.cols, rowsAfterFit: term.rows })
        if (newCols !== currentCols) {
          currentCols = newCols
          // Invalidate immediately; waiting for the resize debounce can let a
          // fast stale response finish downloading even though it will never
          // be displayed. The debounce only delays starting the replacement.
          renderAbort?.abort()
          renderGeneration++
          scheduleRender(newCols, 150)
        } else {
          // Height-only resize: no re-render follows, so the pre-reflow
          // capture would go stale. Drop it.
          preResizeViewport = null
        }
      })
      observer.observe(container)

      // Windows-only signal: devicePixelRatio changes when the session
      // window is dragged between monitors of different HiDPI scale (very
      // common on Windows multi-monitor setups) or when the OS scale slider
      // moves. xterm's WebGL renderer reallocates its atlas on DPR change
      // and a mid-scroll change can leave the canvas cleared; this is a
      // prime suspect for the Windows-only blank. matchMedia('(resolution:
      // …dppx)') change fires reliably across DPR transitions.
      let dprOld = window.devicePixelRatio || 1
      if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
        dprWatcher = window.matchMedia(`(resolution: ${dprOld}dppx)`)
        onDprChange = () => {
          const now = window.devicePixelRatio || 1
          dbg('dpr-change', { from: dprOld, to: now, snapshotActive: removeSnapshot !== null, webglDegraded })
          dprOld = now
        }
        // addEventListener is the modern path; older Safari needs the
        // legacy addListener fallback.
        if (typeof dprWatcher.addEventListener === 'function') {
          dprWatcher.addEventListener('change', onDprChange)
        } else if (typeof dprWatcher.addListener === 'function') {
          dprWatcher.addListener(onDprChange)
        }
      }

      // Keep the terminal mounted on session switches and reveal the new
      // transcript as soon as its first visible rows are painted.
      switchSessionRef.current = (nextSessionId: string) => {
        if (disposed || nextSessionId === activeSessionId) return
        // Preserve the outgoing session's viewport anchor before resetting
        // the buffer (previously handled by the mount-effect cleanup).
        if (hasWrittenOnce) {
          const exitAnchor = captureAnchor()
          if (exitAnchor) {
            onSaveViewportAnchorRef.current?.(activeSessionId, exitAnchor)
          }
        }
        activeSessionId = nextSessionId
        // Update agent-specific line height when switching between Grok and
        // non-Grok sessions in place.
        const nextLineH = (agentTypeRef.current || '') === 'grok' ? 1.05 : 1.2
        if (term.options.lineHeight !== nextLineH) {
          term.options.lineHeight = nextLineH
        }
        renderAbort?.abort()
        renderGeneration++
        if (resizeDebounce) {
          clearTimeout(resizeDebounce)
          resizeDebounce = null
        }
        if (finishPaintTimeout) {
          clearTimeout(finishPaintTimeout)
          finishPaintTimeout = null
        }
        if (hardRepaintTimer) {
          clearTimeout(hardRepaintTimer)
          hardRepaintTimer = null
        }
        if (pendingJumpTimer) {
          clearTimeout(pendingJumpTimer)
          pendingJumpTimer = null
        }
        pendingJump = null
        renderInFlight = false
        foldRecomposeDeferred = false
        visibleWritePending = false
        removeSnapshot?.()
        awaitingFirstPaintRef.current = true
        setAwaitingFirstPaint(true)
        rawAnsi = ''
        foldView = null
        foldRanges = []
        collapsedKeys.clear()
        defaultedKeys.clear()
        hasWrittenOnce = false
        writingContent = false
        preResizeViewport = null
        cancelSearchChrome()
        clearSearchDecorations(false)
        lastSearchQuery = ''
        lastCountKey = ''
        lastKnownCount = 0
        lastKnownIndex = -1
        searchIndexHint = null
        reportSearchResults(-1, 0)
        clearProgress()
        clearUserHighlights()
        clearHoverDecoration()
        pointerPressState = null
        stickyJumpState = null
        renderStickyBars(null, null)
        interactionMap.clear()
        pendingClick.clearValidationCache()
        initialLoadingFinished = false
        onLoadingChangeRef.current?.(true)
        pendingInitialAnchor = followOutputRef.current ? null : initialViewportAnchorRef.current
        pendingInitialScrollLine = followOutputRef.current || pendingInitialAnchor ? null : initialScrollLineRef.current
        openAtTop = !followOutputRef.current && pendingInitialAnchor == null && pendingInitialScrollLine == null
        openAtTopGraceUntil = 0
        term.reset()
        term.write('\x1b[3J')
        if (currentCols > 0) scheduleRender(currentCols, 0)
      }

      // ResizeObserver runs before the next paint. Scheduling the initial
      // request there gives it a chance to publish the final fitted cols; if
      // layout changes later, scheduleRender aborts the stale request.
      initialLoadFrame = requestAnimationFrame(() => {
        initialLoadFrame = null
        scheduleRender(currentCols, 0)
      })
      if (foldsRef.current.length) applyFoldsRef.current?.(foldsRef.current)
    })

    return () => {
      disposed = true
      pendingClick.dispose()
      // Hand the final reading position to the next mount: remountAnchorRef
      // covers effect re-runs (font family/size change, same component
      // instance); the parent callback covers full unmounts (analytics
      // detour, session switch) where this ref dies with the component.
      const exitAnchor = captureAnchor()
      if (exitAnchor) {
        remountAnchorRef.current = exitAnchor
        onSaveViewportAnchorRef.current?.(activeSessionId, exitAnchor)
      }
      if (!initialLoadingFinished) onLoadingChangeRef.current?.(false)
      renderAbort?.abort()
      if (initialLoadFrame !== null) cancelAnimationFrame(initialLoadFrame)
      if (resizeDebounce) clearTimeout(resizeDebounce)
      if (finishPaintTimeout) clearTimeout(finishPaintTimeout)
      if (hardRepaintTimer) clearTimeout(hardRepaintTimer)
      observer?.disconnect()
      disposeReadingGestures?.()
      disposeOnFirstPaint?.dispose()
      disposeOnScroll?.dispose()
      disposeOnSelectionChange?.dispose()
      if (dprWatcher && onDprChange) {
        dprWatcher.removeEventListener('change', onDprChange)
      }
      metricsBatcher?.cancel()
      const eventTarget = container.querySelector<HTMLElement>('.xterm-screen') ?? container
      if (onMouseDown) eventTarget.removeEventListener('mousedown', onMouseDown, true)
      if (onMouseMove) eventTarget.removeEventListener('mousemove', onMouseMove)
      if (onMouseLeave) eventTarget.removeEventListener('mouseleave', onMouseLeave)
      if (onClick) eventTarget.removeEventListener('click', onClick)
      if (onCtxMenu) container.removeEventListener('contextmenu', onCtxMenu)
      cancelSearchChromeRef?.()
      disposeSearchResultsRef?.dispose()
      removeSnapshot?.()
      hoverDecoration?.dispose()
      hoverMarker?.dispose()
      clearFlash()
      clearProgress()
      clearUserHighlights()
      tooltipEl?.remove()
      if (stickyBarEl) {
        stickyBarEl.removeEventListener('click', onStickyClick)
        stickyBarEl.removeEventListener('keydown', onStickyKeyDown)
        stickyNextBarEl?.removeEventListener('click', onStickyNextClick)
        stickyNextBarEl?.removeEventListener('keydown', onStickyNextKeyDown)
        stickyNextBarEl?.remove()
        stickyBarEl.remove()
        stickyBarEl = null
        stickyLabelEl = null
        stickyNextBarEl = null
        stickyNextLabelEl = null
        stickyNextTextEl = null
        stickyTextEl = null
      }
      if (controlRef) controlRef.current = null
      applyFoldsRef.current = null
      applyUserHighlightsRef.current = null
      followWakeRef.current = null
      relocalizeTerminalRef.current = null
      switchSessionRef.current = null
      termRef.current = null
      term.dispose()
    }
  }, [tsKinds, terminalFont, terminalFontFamily, terminalFontSize])

  // Session switch: reuse the mounted terminal instead of tearing it down.
  useEffect(() => {
    switchSessionRef.current?.(sessionId)
  }, [sessionId])

  useEffect(() => {
    translatorRef.current = t
    relocalizeTerminalRef.current?.()
  }, [t])

  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = terminalTheme(isDark, agentType)
    }
  }, [isDark, agentType])

  useEffect(() => {
    return onBannerColorChange(() => {
      if (termRef.current) {
        termRef.current.options.theme = terminalTheme(isDark, agentType)
      }
    })
  }, [isDark, agentType])

  useEffect(() => {
    applyFoldsRef.current?.(folds ?? [])
  }, [folds])

  useEffect(() => {
    if (!termRef.current || !expectedLines) return
    ensureTerminalScrollback(termRef.current, expectedLines)
  }, [expectedLines])

  // Re-apply user-message highlight decorations when the prop changes. The
  // mount effect owns the decoration closures; this just routes the new
  // ranges in via the ref. Version token avoids a no-op call when the
  // mount effect itself already refreshed (e.g. after a rewrite).
  useEffect(() => {
    void userPositionsVersionRef.current
    applyUserHighlightsRef.current?.()
  }, [userPositions])

  const dismissWebglWarn = () => {
    localStorage.setItem('si-webgl-warn-dismissed', '1')
    setWarnDismissed(true)
  }

  return (
    <div style={{ flex: 1, overflow: 'hidden', background: terminalTheme(isDark).background, display: 'flex', flexDirection: 'column', position: 'relative' }}>
      {awaitingFirstPaint && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            zIndex: 6,
            pointerEvents: 'none',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 10,
            background: terminalTheme(isDark).background,
            color: terminalTheme(isDark).foreground,
          }}
          data-testid="terminal-loading-overlay"
        >
          <span
            className="animate-spin"
            style={{
              width: 16,
              height: 16,
              borderRadius: '50%',
              border: '2px solid currentColor',
              borderTopColor: 'transparent',
            }}
            aria-hidden="true"
          />
          <span style={{ fontSize: 'var(--text-nav-size)' }}>{t('replay.statusLoading')}</span>
        </div>
      )}
      {webglDegraded && !warnDismissed && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '5px 10px',
            fontSize: 'var(--text-nav-size)',
            lineHeight: 1.4,
            fontFamily: 'system-ui, -apple-system, sans-serif',
            color: isDark ? '#fde68a' : '#854d0e',
            background: isDark ? 'rgba(234,179,8,0.14)' : '#fef9c3',
            borderBottom: `1px solid ${isDark ? 'rgba(234,179,8,0.30)' : '#fde68a'}`,
          }}
        >
          <span style={{ flex: 1 }}>
            ⚠ {t('terminal.webglWarning')}
          </span>
          <button
            onClick={dismissWebglWarn}
            title={t('terminal.dismissWarning')}
            style={{
              flexShrink: 0,
              border: 'none',
              background: 'transparent',
              color: 'inherit',
              cursor: 'pointer',
              fontSize: 15,
              lineHeight: 1,
              padding: '0 2px',
              opacity: 0.7,
            }}
          >
            ×
          </button>
        </div>
      )}
      <div ref={containerRef} style={{ flex: 1, overflow: 'hidden' }} />
    </div>
  )
}
