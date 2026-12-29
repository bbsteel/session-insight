import { useLayoutEffect, useEffect, useMemo, useRef, useState } from 'react'
import InstantTooltip from './InstantTooltip'
import { useI18n } from '../i18n'
import { clampContextMenuPosition } from '../overlayPosition'
import { nextEnabledMenuIndex, type MenuNavKey } from '../toolbarState'

// Sectioned context menu for the terminal area. Sections render in order with
// a separator between them; an empty section shows its emptyText placeholder
// so the frame stays visible while a section has no actions yet.

export interface TerminalMenuItem {
  label: string
  shortcut?: string
  disabled?: boolean
  /** Instant hover tooltip (no native title delay). */
  tooltip?: string
  onClick: () => void
}

export interface TerminalMenuSection {
  title: string
  items: TerminalMenuItem[]
  emptyText?: string
}

interface Props {
  x: number
  y: number
  sections: TerminalMenuSection[]
  onClose: () => void
}

export default function TerminalContextMenu({ x, y, sections, onClose }: Props) {
  const { t } = useI18n()
  const menuRef = useRef<HTMLDivElement>(null)
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([])
  const [pos, setPos] = useState({ left: x, top: y })
  const [activeIndex, setActiveIndex] = useState(-1)
  const activeIndexRef = useRef(activeIndex)
  activeIndexRef.current = activeIndex

  const flatItems = useMemo(
    () => sections.flatMap(section => section.items),
    [sections],
  )
  const flatItemsRef = useRef(flatItems)
  flatItemsRef.current = flatItems

  useEffect(() => {
    setActiveIndex(prev => {
      if (prev < 0 || prev >= flatItems.length) return -1
      return flatItems[prev].disabled ? -1 : prev
    })
  }, [flatItems])

  // Clamp into the viewport once the menu has a measurable size (and re-clamp
  // when async item resolution updates the menu dimensions).
  useLayoutEffect(() => {
    const el = menuRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    setPos(clampContextMenuPosition(
      { x, y },
      { width: rect.width, height: rect.height },
      { innerWidth: window.innerWidth, innerHeight: window.innerHeight },
    ))
  }, [x, y, sections])

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) onClose()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
        return
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
        e.preventDefault()
        e.stopPropagation()
        const nextIdx = nextEnabledMenuIndex(flatItemsRef.current, activeIndexRef.current, e.key as MenuNavKey)
        if (nextIdx >= 0) {
          activeIndexRef.current = nextIdx
          setActiveIndex(nextIdx)
          itemRefs.current[nextIdx]?.focus()
        }
        return
      }
      if (e.key === 'Enter' && activeIndexRef.current >= 0) {
        const item = flatItemsRef.current[activeIndexRef.current]
        if (item && !item.disabled) {
          e.preventDefault()
          e.stopPropagation()
          item.onClick()
        }
      }
    }
    const close = () => onClose()
    document.addEventListener('mousedown', onMouseDown, true)
    // Capture phase: focus sits in xterm's helper textarea, which stops
    // keydown propagation before it bubbles back to document.
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('wheel', close, { capture: true, passive: true })
    window.addEventListener('resize', close)
    window.addEventListener('blur', close)
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('wheel', close, true)
      window.removeEventListener('resize', close)
      window.removeEventListener('blur', close)
    }
  }, [onClose])

  let runningIndex = 0

  return (
    <div
      ref={menuRef}
      role="menu"
      data-testid="terminal-context-menu"
      className="fixed z-50 min-w-[220px] rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] py-1 shadow-md"
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={e => e.preventDefault()}
    >
      {sections.map((section, si) => (
        <div key={section.title} data-testid="terminal-context-menu-section">
          {si > 0 && <div className="my-1 border-t border-[var(--border-muted)]" role="separator" />}
          <div className="px-2.5 pb-0.5 pt-1 text-meta font-medium text-[var(--text-muted)] select-none">{section.title}</div>
          {section.items.length === 0 ? (
            <div className="px-2.5 py-1 text-meta text-[var(--text-muted)] italic select-none">
              {section.emptyText ?? t('menu.noActions')}
            </div>
          ) : (
            section.items.map(item => {
              const itemIdx = runningIndex++
              const isActive = itemIdx === activeIndex
              const button = (
                <button
                  ref={el => { itemRefs.current[itemIdx] = el }}
                  type="button"
                  role="menuitem"
                  tabIndex={isActive ? 0 : -1}
                  disabled={item.disabled}
                  onMouseEnter={() => { if (!item.disabled) setActiveIndex(itemIdx) }}
                  onClick={() => { if (!item.disabled) item.onClick() }}
                  className={`flex w-full items-center justify-between gap-4 px-2.5 py-1 text-left text-helper focus-visible:outline-hidden ${
                    item.disabled
                      ? 'cursor-default text-[var(--text-muted)]'
                      : isActive
                        ? 'bg-[var(--bg-surface-hover)] text-[var(--text-primary)]'
                        : 'text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]'
                  }`}
                >
                  <span className="truncate">{item.label}</span>
                  {item.shortcut && (
                    <kbd
                      data-testid="menu-item-shortcut"
                      className="ml-auto shrink-0 font-mono text-meta text-[var(--text-muted)]"
                    >
                      {item.shortcut}
                    </kbd>
                  )}
                </button>
              )
              if (!item.tooltip) return <div key={item.label}>{button}</div>
              return (
                <InstantTooltip key={item.label} text={item.tooltip} placement="cursor" className="block w-full">
                  {button}
                </InstantTooltip>
              )
            })
          )}
        </div>
      ))}
    </div>
  )
}
