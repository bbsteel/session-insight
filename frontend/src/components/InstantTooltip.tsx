import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  computeTooltipPosition,
  resolveFocusTooltipAnchor,
  toOverlayRect,
  type OverlayPosition,
  type TooltipAnchor,
  type TooltipPlacement,
} from '../overlayPosition'

interface InstantTooltipProps {
  /** Empty/undefined text disables the tooltip and renders children as-is. */
  text?: string
  /** Structured content for tooltips that need deliberate visual hierarchy. */
  content?: ReactNode
  children: ReactNode
  className?: string
  placement?: TooltipPlacement
  /** Max width for long notes. */
  maxWidth?: number
  /** Keep compact metric tooltips on one line. */
  nowrap?: boolean
  /** Keep structured content open while the pointer moves into it. */
  interactive?: boolean
  /** Handle a click anywhere inside interactive structured content. */
  onContentClick?: () => void
}

/**
 * Custom hover tooltip with no browser delay (native `title` waits ~1s).
 * Use for bookmark notes and other hover copy that must appear immediately.
 */
export default function InstantTooltip({
  text,
  content,
  children,
  className,
  placement = 'top',
  maxWidth = 280,
  nowrap = false,
  interactive = false,
  onContentClick,
}: InstantTooltipProps) {
  const [anchor, setAnchor] = useState<TooltipAnchor | null>(null)
  const [coords, setCoords] = useState<OverlayPosition | null>(null)
  const wrapRef = useRef<HTMLSpanElement>(null)
  const tooltipRef = useRef<HTMLDivElement>(null)
  const hideTimerRef = useRef<number | null>(null)
  const tip = text?.trim() ?? ''
  const tooltipContent = content ?? tip

  useEffect(() => () => {
    if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current)
  }, [])

  useLayoutEffect(() => {
    if (!anchor) return
    const el = tooltipRef.current
    if (!el) return

    const updatePosition = () => {
      const rect = el.getBoundingClientRect()
      const next = computeTooltipPosition({
        anchor,
        tooltipSize: { width: rect.width, height: rect.height },
        viewport: { innerWidth: window.innerWidth, innerHeight: window.innerHeight },
        placement,
      })
      setCoords(prev => (
        prev && Math.abs(prev.left - next.left) < 0.5 && Math.abs(prev.top - next.top) < 0.5
          ? prev
          : { left: next.left, top: next.top }
      ))
    }

    updatePosition()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => updatePosition())
    observer.observe(el)
    return () => observer.disconnect()
  }, [anchor, tooltipContent, placement, maxWidth, nowrap])

  if (!tip && content == null) {
    return <span className={className}>{children}</span>
  }

  const readWrapRect = () => {
    const r = wrapRef.current?.getBoundingClientRect()
    return r ? toOverlayRect(r) : null
  }

  const showFromPointer = (clientX: number, clientY: number) => {
    const wrapRect = readWrapRect()
    if (placement === 'cursor' || placement === 'cursor-left') {
      setAnchor({ kind: 'pointer', point: { x: clientX, y: clientY }, anchorRect: wrapRect })
      return
    }
    if (wrapRect) {
      setAnchor({ kind: 'rect', rect: wrapRect })
      return
    }
    setAnchor({ kind: 'pointer', point: { x: clientX, y: clientY } })
  }

  const showFromFocus = (target: EventTarget | null) => {
    const wrapRect = readWrapRect()
    const fallbackRect = target instanceof Element ? toOverlayRect(target.getBoundingClientRect()) : null
    const focusAnchor = resolveFocusTooltipAnchor(wrapRect, fallbackRect)
    if (!focusAnchor) return
    setAnchor(focusAnchor)
  }

  const closeTooltip = () => {
    setAnchor(null)
    setCoords(null)
  }

  const cancelHide = () => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current)
      hideTimerRef.current = null
    }
  }

  const hide = () => {
    cancelHide()
    if (!interactive) {
      closeTooltip()
      return
    }
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null
      closeTooltip()
    }, 160)
  }

  const handleContentClick = () => {
    onContentClick?.()
    cancelHide()
    closeTooltip()
  }

  return (
    <span
      ref={wrapRef}
      className={className ?? 'inline-flex max-w-full'}
      onMouseEnter={e => {
        cancelHide()
        showFromPointer(e.clientX, e.clientY)
      }}
      onMouseMove={
        placement === 'cursor' || placement === 'cursor-left'
          ? e => showFromPointer(e.clientX, e.clientY)
          : undefined
      }
      onMouseLeave={hide}
      onFocus={e => {
        cancelHide()
        showFromFocus(e.target)
      }}
      onBlur={e => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) closeTooltip()
      }}
    >
      {children}
      {anchor && createPortal(
        <div
          ref={tooltipRef}
          role={interactive ? 'button' : 'tooltip'}
          className={`fixed z-[var(--z-tooltip)] rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] px-2 py-1.5 text-helper text-[var(--text-primary)] shadow-md ${interactive ? 'pointer-events-auto cursor-pointer' : 'pointer-events-none'} ${nowrap ? 'whitespace-nowrap' : 'whitespace-pre-wrap break-words'}`}
          onMouseEnter={interactive ? cancelHide : undefined}
          onMouseLeave={interactive ? hide : undefined}
          onClick={interactive ? handleContentClick : undefined}
          style={{
            left: coords?.left ?? 0,
            top: coords?.top ?? 0,
            width: 'max-content',
            maxWidth: nowrap ? 'calc(100vw - 16px)' : `min(${maxWidth}px, calc(100vw - 16px))`,
            visibility: coords ? 'visible' : 'hidden',
          }}
        >
          {tooltipContent}
        </div>,
        document.body,
      )}
    </span>
  )
}
