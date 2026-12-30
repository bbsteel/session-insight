import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react'
import { CloseIcon, CollapseAllIcon, ExpandAllIcon, NarrowIcon, PinIcon, WidenIcon } from './icons'
import {
  NAV_PANEL_MAX_WIDTH,
  NAV_PANEL_MIN_WIDTH,
  NAV_PANEL_STANDARD_WIDTH,
  clampNavPanelWidth,
  computeResizedNavPanelWidth,
  isNavPanelWide,
  readNavPanelWidth,
  toggleNavPanelPresetWidth,
  writeNavPanelWidth,
} from '../dockPanelLayout'

const KEYBOARD_RESIZE_STEP_PX = 20

/**
 * Shared width + Widen/Standard state backed by `localStorage` via `dockPanelLayout`.
 */
export function useNavPanelWidth(widthStorageKey: string, legacyWideStorageKey: string) {
  const [panelWidth, setPanelWidth] = useState(() =>
    readNavPanelWidth(widthStorageKey, { legacyWideKey: legacyWideStorageKey }),
  )
  const wide = isNavPanelWide(panelWidth)

  const setLiveWidth = useCallback((nextWidth: number) => {
    setPanelWidth(clampNavPanelWidth(nextWidth))
  }, [])

  const commitWidth = useCallback((nextWidth: number) => {
    const saved = writeNavPanelWidth(widthStorageKey, nextWidth, {
      legacyWideKey: legacyWideStorageKey,
    })
    setPanelWidth(saved)
  }, [widthStorageKey, legacyWideStorageKey])

  const toggleWide = useCallback(() => {
    const next = toggleNavPanelPresetWidth(panelWidth)
    const saved = writeNavPanelWidth(widthStorageKey, next, {
      legacyWideKey: legacyWideStorageKey,
    })
    setPanelWidth(saved)
  }, [panelWidth, widthStorageKey, legacyWideStorageKey])

  const resetWidth = useCallback(() => {
    const saved = writeNavPanelWidth(widthStorageKey, NAV_PANEL_STANDARD_WIDTH, {
      legacyWideKey: legacyWideStorageKey,
    })
    setPanelWidth(saved)
  }, [widthStorageKey, legacyWideStorageKey])

  return { panelWidth, wide, setLiveWidth, commitWidth, toggleWide, resetWidth }
}

interface NavigationPanelResizerProps {
  panelRef: RefObject<HTMLElement | null>
  width: number
  onWidthChange: (width: number) => void
  onWidthCommit: (width: number) => void
  onResetWidth: () => void
  label: string
}

/**
 * Left-edge resize handle for right-side navigation panels (both docked and floating).
 */
export function NavigationPanelResizer({
  panelRef,
  width,
  onWidthChange,
  onWidthCommit,
  onResetWidth,
  label,
}: NavigationPanelResizerProps) {
  const [dragging, setDragging] = useState(false)
  const cleanupDragRef = useRef<(() => void) | null>(null)

  useEffect(() => () => {
    cleanupDragRef.current?.()
  }, [])

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()

    cleanupDragRef.current?.()

    const handleEl = event.currentTarget
    const pointerId = event.pointerId
    const startX = event.clientX
    const measured = panelRef.current?.getBoundingClientRect().width
    const startWidth = measured && measured > 0 ? measured : width
    let latestWidth = clampNavPanelWidth(startWidth)

    const prevCursor = document.body.style.cursor
    const prevUserSelect = document.body.style.userSelect
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    setDragging(true)

    try {
      handleEl.setPointerCapture(pointerId)
    } catch {
      // Synthetic pointer events may not support capture; window listeners still track drag.
    }

    const handleMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return
      latestWidth = computeResizedNavPanelWidth(startWidth, startX, moveEvent.clientX)
      onWidthChange(latestWidth)
    }

    const teardown = () => {
      window.removeEventListener('pointermove', handleMove)
      window.removeEventListener('pointerup', handleEnd)
      window.removeEventListener('pointercancel', handleEnd)
      document.body.style.cursor = prevCursor
      document.body.style.userSelect = prevUserSelect
      try {
        if (handleEl.hasPointerCapture(pointerId)) {
          handleEl.releasePointerCapture(pointerId)
        }
      } catch {
        // Ignore capture release errors on detached or synthetic handles.
      }
      setDragging(false)
      cleanupDragRef.current = null
    }

    const handleEnd = (endEvent: PointerEvent) => {
      if (endEvent.pointerId !== pointerId) return
      teardown()
      onWidthCommit(latestWidth)
    }

    cleanupDragRef.current = teardown
    window.addEventListener('pointermove', handleMove)
    window.addEventListener('pointerup', handleEnd)
    window.addEventListener('pointercancel', handleEnd)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      onWidthCommit(clampNavPanelWidth(width + KEYBOARD_RESIZE_STEP_PX))
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      onWidthCommit(clampNavPanelWidth(width - KEYBOARD_RESIZE_STEP_PX))
    } else if (event.key === 'Home') {
      event.preventDefault()
      onWidthCommit(NAV_PANEL_MIN_WIDTH)
    } else if (event.key === 'End') {
      event.preventDefault()
      onWidthCommit(NAV_PANEL_MAX_WIDTH)
    }
  }

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={NAV_PANEL_MIN_WIDTH}
      aria-valuemax={NAV_PANEL_MAX_WIDTH}
      aria-valuenow={Math.round(width)}
      tabIndex={0}
      data-testid="nav-panel-resizer"
      title={label}
      onPointerDown={handlePointerDown}
      onDoubleClick={onResetWidth}
      onKeyDown={handleKeyDown}
      className={`absolute inset-y-0 left-0 z-20 w-1.5 cursor-col-resize touch-none transition-colors hover:bg-[var(--accent-blue)]/30 focus-visible:bg-[var(--accent-blue)]/40 focus-visible:outline-hidden ${
        dragging ? 'bg-[var(--accent-blue)]/40' : ''
      }`}
    />
  )
}

interface ExpandAllAction {
  expanded: boolean
  onToggle: () => void
  expandLabel: string
  collapseLabel: string
}

interface NavigationPanelHeaderProps {
  title: string
  count: ReactNode
  pinned: boolean
  wide: boolean
  onPinnedChange?: (pinned: boolean) => void
  onToggleWide: () => void
  onClose: () => void
  pinLabel: string
  pinnedLabel: string
  pinTitle: string
  unpinTitle: string
  widenLabel: string
  standardLabel: string
  widenTitle: string
  restoreWidthTitle: string
  closeLabel: string
  expandAll?: ExpandAllAction
}

const headerButtonClass = 'inline-flex h-6 shrink-0 items-center gap-1 rounded px-1.5 text-nav focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]'

/** Shared title/action row for the three replay navigation panels. */
export default function NavigationPanelHeader({
  title,
  count,
  pinned,
  wide,
  onPinnedChange,
  onToggleWide,
  onClose,
  pinLabel,
  pinnedLabel,
  pinTitle,
  unpinTitle,
  widenLabel,
  standardLabel,
  widenTitle,
  restoreWidthTitle,
  closeLabel,
  expandAll,
}: NavigationPanelHeaderProps) {
  return (
    <div className="flex h-9 min-w-0 flex-shrink-0 items-center gap-2 border-b border-[var(--border-muted)] px-3">
      <span className="min-w-0 flex-1 truncate text-nav font-medium text-[var(--text-primary)]">{title}</span>
      <span className="flex-shrink-0 text-meta text-[var(--text-muted)]">{count}</span>
      <div className="flex flex-shrink-0 items-center gap-1">
        <button
          type="button"
          onClick={() => onPinnedChange?.(!pinned)}
          className={`${headerButtonClass} ${
            pinned
              ? 'bg-[var(--accent-blue)]/10 text-[var(--accent-blue)]'
              : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
          }`}
          title={pinned ? unpinTitle : pinTitle}
          aria-pressed={pinned}
          aria-label={pinned ? unpinTitle : pinTitle}
        >
          <PinIcon filled={pinned} />
          {pinned ? pinnedLabel : pinLabel}
        </button>
        <button
          type="button"
          onClick={onToggleWide}
          className={`${headerButtonClass} text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]`}
          title={wide ? restoreWidthTitle : widenTitle}
          aria-label={wide ? restoreWidthTitle : widenTitle}
        >
          {wide ? <NarrowIcon /> : <WidenIcon />}
          {wide ? standardLabel : widenLabel}
        </button>
        {expandAll && (
          <button
            type="button"
            onClick={expandAll.onToggle}
            className={`${headerButtonClass} text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]`}
            title={expandAll.expanded ? expandAll.collapseLabel : expandAll.expandLabel}
            aria-label={expandAll.expanded ? expandAll.collapseLabel : expandAll.expandLabel}
            aria-pressed={expandAll.expanded}
          >
            {expandAll.expanded ? <CollapseAllIcon /> : <ExpandAllIcon />}
            {expandAll.expanded ? expandAll.collapseLabel : expandAll.expandLabel}
          </button>
        )}
        <button
          type="button"
          onClick={onClose}
          className={`${headerButtonClass} h-6 w-6 justify-center px-0 text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]`}
          title={closeLabel}
          aria-label={closeLabel}
        >
          <CloseIcon />
        </button>
      </div>
    </div>
  )
}
