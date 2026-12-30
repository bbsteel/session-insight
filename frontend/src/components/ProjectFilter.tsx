import { useEffect, useMemo, useRef, useState } from 'react'
import { useI18n } from '../i18n'
import {
  getProjectSortPref,
  setProjectSortPref,
  sortProjects,
  type ProjectEntry,
  type ProjectSortKey,
  type ProjectSortPref,
} from '../projectSort'
import SortControls from './SortControls'
import { useAnchoredPanelRect } from './useAnchoredPanelRect'

export type { ProjectEntry }

interface ProjectFilterProps {
  projects: ProjectEntry[]
  selected: string
  onSelect: (project: string) => void
  compact?: boolean
}

const SORT_KEYS: ProjectSortKey[] = ['name', 'sessions', 'recent']

/** Widest panel the flat project grid opens at; clamped to the viewport. */
const PANEL_MAX_WIDTH = 720

function FolderIcon({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
    </svg>
  )
}

export default function ProjectFilter({ projects, selected, onSelect, compact = false }: ProjectFilterProps) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [currentSortPref, setCurrentSortPref] = useState<ProjectSortPref>(() => getProjectSortPref())
  const containerRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const panelRect = useAnchoredPanelRect(open, containerRef, PANEL_MAX_WIDTH)

  const total = projects.reduce((n, p) => n + p.session_count, 0)
  const selectedEntry = selected ? projects.find(p => p.name === selected) : undefined
  const label = selectedEntry?.name ?? t('filter.allProjects')
  const count = selectedEntry?.session_count ?? total

  useEffect(() => {
    if (!open) {
      setSearch('')
      return
    }
    setTimeout(() => searchRef.current?.focus(), 0)
    const onClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    const onEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onClickOutside)
    window.addEventListener('keydown', onEscape)
    return () => {
      document.removeEventListener('mousedown', onClickOutside)
      window.removeEventListener('keydown', onEscape)
    }
  }, [open])

  const pick = (name: string) => {
    onSelect(name)
    setOpen(false)
  }

  const applySort = (newSortPref: ProjectSortPref) => {
    setCurrentSortPref(newSortPref)
    setProjectSortPref(newSortPref)
  }

  const sortedProjects = useMemo(
    () => sortProjects(projects, currentSortPref.key, currentSortPref.order),
    [projects, currentSortPref.key, currentSortPref.order],
  )

  const visible = search.trim()
    ? sortedProjects.filter(p => p.name.toLowerCase().includes(search.toLowerCase()))
    : sortedProjects

  if (projects.length === 0) return null

  const content = (
    <div ref={containerRef} className={compact ? 'relative min-w-0 flex-1' : 'relative'}>
      {compact ? (
        <div
          className={`flex h-7 w-full min-w-0 items-center rounded-md border transition-colors duration-fast ${
            selected
              ? 'border-[var(--accent-blue)]/40 bg-[var(--accent-blue)]/10 text-[var(--accent-blue)]'
              : 'border-[var(--border-default)] bg-[var(--bg-inset)] text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]'
          }`}
        >
          <button
            type="button"
            onClick={() => setOpen(v => !v)}
            aria-expanded={open}
            aria-haspopup="listbox"
            title={`${label} (${count})`}
            data-testid="project-filter-trigger"
            className={`flex h-full min-w-0 flex-1 items-center gap-1.5 px-2 text-left text-helper transition-colors duration-fast focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-blue)] ${
              selected ? 'rounded-l-md hover:bg-[var(--accent-blue)]/10' : 'rounded-md'
            }`}
          >
            <span className={`flex-shrink-0 ${selected ? 'text-[var(--accent-blue)]' : 'text-[var(--text-muted)]'}`}>
              <FolderIcon size={13} />
            </span>
            <span className={`min-w-0 flex-1 truncate ${selected ? 'font-medium text-[var(--accent-blue)]' : 'text-[var(--text-primary)]'}`}>
              {label}
            </span>
            {!selected && (
              <svg
                className={`w-3 h-3 text-[var(--text-muted)] flex-shrink-0 transition-transform duration-fast ${open ? 'rotate-180' : ''}`}
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <polyline points="6 9 12 15 18 9" />
              </svg>
            )}
          </button>
          {selected && (
            <button
              type="button"
              onClick={() => {
                onSelect('')
                setOpen(false)
              }}
              aria-label={t('filter.clearProject')}
              title={t('filter.clearProject')}
              data-testid="project-filter-clear"
              className="flex h-full w-5 flex-shrink-0 items-center justify-center rounded-r-md text-[var(--accent-blue)]/80 hover:bg-[var(--accent-blue)]/15 hover:text-[var(--accent-blue)] transition-colors duration-fast focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent-blue)]"
            >
              &times;
            </button>
          )}
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setOpen(v => !v)}
          aria-expanded={open}
          aria-haspopup="listbox"
          data-testid="project-filter-trigger"
          className="w-full h-9 px-2.5 rounded-md border border-[var(--border-default)] bg-[var(--bg-inset)] text-body text-[var(--text-primary)] flex items-center gap-2 transition-colors duration-fast hover:bg-[var(--bg-surface-hover)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)]"
        >
          <span className={`flex-shrink-0 ${selected ? 'text-[var(--accent-blue)]' : 'text-[var(--text-muted)]'}`}>
            <FolderIcon size={16} />
          </span>
          <span className="truncate">{label}</span>
          <span className="ml-auto text-helper text-[var(--text-muted)] flex-shrink-0 tabular-nums">
            {count}
          </span>
          <svg
            className={`w-3.5 h-3.5 text-[var(--text-muted)] flex-shrink-0 transition-transform duration-fast ${open ? 'rotate-180' : ''}`}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <polyline points="6 9 12 15 18 9" />
          </svg>
        </button>
      )}

      {open && panelRect && (
        <div
          role="listbox"
          aria-label={t('filter.projectsLabel')}
          style={{ position: 'fixed', left: panelRect.left, top: panelRect.top, width: panelRect.width, maxHeight: panelRect.maxHeight }}
          className="z-[var(--z-dropdown)] flex flex-col rounded-md border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-lg"
        >
          {/* Search box */}
          <div className="p-1.5 border-b border-[var(--border-default)]">
            <div className="relative">
              <svg className="absolute left-2 top-1/2 -translate-y-1/2 w-3 h-3 text-[var(--text-muted)] pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="11" cy="11" r="8" /><line x1="21" y1="21" x2="16.65" y2="16.65" />
              </svg>
              <input
                ref={searchRef}
                type="text"
                placeholder={t('filter.searchProjects')}
                value={search}
                onChange={e => setSearch(e.target.value)}
                className="w-full h-7 rounded border border-[var(--border-default)] bg-[var(--bg-inset)] pl-6 pr-2 text-helper text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-blue)] focus:outline-hidden focus:ring-1 focus:ring-[var(--accent-blue)]/30"
              />
            </div>
          </div>

          <SortControls
            keys={SORT_KEYS}
            nameKey="name"
            currentSortPref={currentSortPref}
            onSortPrefChange={applySort}
            groupLabel={t('filter.sort.label')}
          />

          {/* Options: flat grid so the full project list is visible at a glance */}
          <div className="min-h-0 flex-1 overflow-y-auto py-1">
            {!search.trim() && (
              <button
                type="button"
                role="option"
                aria-selected={selected === ''}
                onClick={() => pick('')}
                className={`w-full px-2.5 py-2 flex items-center gap-2 text-left transition-colors duration-fast ${
                  selected === '' ? 'bg-[var(--bg-surface-selected)]' : 'hover:bg-[var(--bg-surface-hover)]'
                }`}
              >
                <span className="text-[var(--text-muted)] flex-shrink-0"><FolderIcon size={16} /></span>
                <span className="text-body text-[var(--text-primary)] truncate">{t('filter.allProjects')}</span>
                <span className="ml-auto text-helper text-[var(--text-muted)] flex-shrink-0 tabular-nums">{total}</span>
              </button>
            )}

            <div className="grid gap-0.5 px-1" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))' }}>
              {visible.map(p => (
                <button
                  key={p.name}
                  type="button"
                  role="option"
                  aria-selected={selected === p.name}
                  onClick={() => pick(p.name)}
                  className={`px-2.5 py-2 flex items-center gap-2 text-left rounded transition-colors duration-fast ${
                    selected === p.name ? 'bg-[var(--bg-surface-selected)]' : 'hover:bg-[var(--bg-surface-hover)]'
                  }`}
                >
                  <span className="text-[var(--accent-blue)] flex-shrink-0"><FolderIcon size={16} /></span>
                  <span className="min-w-0 flex-1 text-body text-[var(--text-primary)] truncate" title={p.name}>{p.name}</span>
                  <span className="ml-auto text-helper text-[var(--text-muted)] flex-shrink-0 tabular-nums">{p.session_count}</span>
                </button>
              ))}
            </div>

            {visible.length === 0 && (
              <div className="px-2.5 py-3 text-center text-helper text-[var(--text-muted)]">{t('filter.noProjects')}</div>
            )}
          </div>
        </div>
      )}
    </div>
  )

  if (compact) return content

  return (
    <div className="px-4 pb-2 flex-shrink-0">
      {content}
    </div>
  )
}
