import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import {
  filterAndGroupCommands,
  nextCommandIndex,
  type CommandGroupId,
  type CommandPaletteItem,
} from '../commandPaletteModel'
import { useI18n } from '../i18n'
import { CloseIcon, SearchIcon } from './icons'

interface CommandPaletteProps {
  open: boolean
  items: readonly CommandPaletteItem[]
  onClose: () => void
}

const GROUP_LABEL_KEYS: Record<CommandGroupId, string> = {
  session: 'command.group.session',
  split: 'command.group.split',
  workspace: 'command.group.workspace',
}

export default function CommandPalette({ open, items, onClose }: CommandPaletteProps) {
  const { t } = useI18n()
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([])
  const previousFocusRef = useRef<HTMLElement | null>(null)

  const filtered = useMemo(() => filterAndGroupCommands(items, query), [items, query])
  const { groups, flatItems } = filtered

  // Reset search query & capture focus target when opening; restore focus on close.
  useEffect(() => {
    if (!open) return
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setQuery('')
    setActiveIndex(0)
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    return () => {
      window.cancelAnimationFrame(frame)
      previousFocusRef.current?.focus()
      previousFocusRef.current = null
    }
  }, [open])

  // Keep activeIndex pointing at a valid enabled item whenever filtered results change.
  useEffect(() => {
    if (!open) return
    if (flatItems.length === 0) {
      setActiveIndex(-1)
      return
    }
    setActiveIndex(prev => {
      if (prev >= 0 && prev < flatItems.length && !flatItems[prev].disabled) return prev
      return nextCommandIndex(flatItems, -1, 'Home')
    })
  }, [open, flatItems])

  // Ensure the active row stays scrolled into view during keyboard navigation.
  useEffect(() => {
    if (!open || activeIndex < 0) return
    itemRefs.current[activeIndex]?.scrollIntoView({ block: 'nearest' })
  }, [open, activeIndex])

  // Capture-phase Escape closes the palette even if focus moved inside the dialog.
  useEffect(() => {
    if (!open) return
    const onGlobalKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      onClose()
    }
    document.addEventListener('keydown', onGlobalKey, true)
    return () => document.removeEventListener('keydown', onGlobalKey, true)
  }, [open, onClose])

  if (!open) return null

  const executeItem = (item: CommandPaletteItem | undefined) => {
    if (!item || item.disabled) return
    onClose()
    item.onSelect()
  }

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onClose()
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      const next = nextCommandIndex(flatItems, activeIndex, event.key)
      if (next >= 0) setActiveIndex(next)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const candidate = activeIndex >= 0 ? flatItems[activeIndex] : flatItems.find(item => !item.disabled)
      executeItem(candidate)
    }
  }

  const activeOptionId = activeIndex >= 0 && flatItems[activeIndex]
    ? `command-palette-option-${flatItems[activeIndex].id}`
    : undefined

  let runningIndex = 0

  return createPortal(
    <div
      className="fixed inset-0 z-[10050] flex items-start justify-center bg-[rgba(0,0,0,var(--opacity-overlay))] px-4 pt-[12vh]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('command.title')}
        data-testid="command-palette"
        className="flex w-full max-w-[560px] flex-col overflow-hidden rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-2xl"
      >
        <div className="flex items-center gap-2 border-b border-[var(--border-default)] px-3 py-2.5">
          <SearchIcon className="h-4 w-4 shrink-0 text-[var(--text-muted)]" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded={true}
            aria-controls="command-palette-list"
            aria-activedescendant={activeOptionId}
            aria-label={t('command.placeholder')}
            placeholder={t('command.placeholder')}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              setActiveIndex(0)
            }}
            onKeyDown={handleInputKeyDown}
            data-testid="command-palette-input"
            className="min-w-0 flex-1 bg-transparent text-body text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-hidden"
          />
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common.close')}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
          >
            <CloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>

        <div
          id="command-palette-list"
          role="listbox"
          aria-label={t('command.title')}
          className="max-h-[55vh] overflow-y-auto py-1.5"
        >
          {groups.length === 0 ? (
            <div
              role="status"
              data-testid="command-palette-empty"
              className="px-4 py-8 text-center text-helper text-[var(--text-muted)]"
            >
              {t('command.empty')}
            </div>
          ) : (
            groups.map((group) => (
              <div key={group.id} className="mb-1 last:mb-0">
                <div
                  data-testid="command-palette-group"
                  data-group={group.id}
                  className="px-3 py-1 text-meta font-medium uppercase tracking-wide text-[var(--text-muted)]"
                >
                  {t(GROUP_LABEL_KEYS[group.id])}
                </div>
                {group.items.map((item) => {
                  const idx = runningIndex++
                  const isActive = idx === activeIndex
                  return (
                    <button
                      key={item.id}
                      id={`command-palette-option-${item.id}`}
                      ref={(el) => { itemRefs.current[idx] = el }}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      disabled={item.disabled}
                      data-testid="command-palette-item"
                      data-command-id={item.id}
                      onMouseEnter={() => {
                        if (!item.disabled) setActiveIndex(idx)
                      }}
                      onClick={() => executeItem(item)}
                      className={`flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-helper transition-colors duration-fast focus:outline-hidden ${
                        item.disabled
                          ? 'cursor-not-allowed text-[var(--text-muted)] opacity-50'
                          : isActive
                            ? 'bg-[var(--accent-blue)]/15 text-[var(--text-primary)]'
                            : 'text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]'
                      }`}
                    >
                      <span className="min-w-0 flex-1 truncate">
                        <span className="font-medium">{item.label}</span>
                        {item.description && (
                          <span className="ml-2 text-meta text-[var(--text-muted)]">
                            {item.description}
                          </span>
                        )}
                      </span>
                      {item.shortcut && (
                        <kbd className="shrink-0 rounded-sm border border-[var(--border-default)] bg-[var(--bg-inset)] px-1.5 py-0.5 text-meta font-mono text-[var(--text-secondary)]">
                          {item.shortcut}
                        </kbd>
                      )}
                    </button>
                  )
                })}
              </div>
            ))
          )}
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-[var(--border-default)] bg-[var(--bg-inset)] px-3 py-1.5 text-meta text-[var(--text-muted)]">
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded-sm border border-[var(--border-default)] bg-[var(--bg-surface)] px-1 py-0.5 font-mono text-[10px]">↑↓</kbd>
              <span>{t('command.hintNavigate')}</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded-sm border border-[var(--border-default)] bg-[var(--bg-surface)] px-1 py-0.5 font-mono text-[10px]">↵</kbd>
              <span>{t('command.hintExecute')}</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded-sm border border-[var(--border-default)] bg-[var(--bg-surface)] px-1 py-0.5 font-mono text-[10px]">Esc</kbd>
              <span>{t('command.hintClose')}</span>
            </span>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}
