import { useState } from 'react'
import type { HomeCount } from '../../api'
import { formatNumber, useI18n } from '../../i18n'
import { BentoCard, CardHeader } from './HomePrimitives'

interface HomeCapabilitiesRowProps {
  tools: HomeCount[]
  skills: HomeCount[]
  selectedKind: '' | 'health' | 'tool' | 'skill'
  selectedValue: string
  skillCoverageMark: string
  onToggleFocus: (kind: 'tool' | 'skill', name: string) => void
}

const DEFAULT_VISIBLE_ITEMS = 12

export default function HomeCapabilitiesRow({
  tools,
  skills,
  selectedKind,
  selectedValue,
  skillCoverageMark,
  onToggleFocus,
}: HomeCapabilitiesRowProps) {
  const { t } = useI18n()
  const [toolsExpanded, setToolsExpanded] = useState(false)
  const [skillsExpanded, setSkillsExpanded] = useState(false)

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <RankedGridCard
        testId="home-tools"
        title={t('home.tools')}
        rows={tools}
        emptyText={t('home.noTools')}
        expanded={toolsExpanded}
        onToggleExpand={() => setToolsExpanded(value => !value)}
        selected={selectedKind === 'tool' ? selectedValue : ''}
        onPick={name => onToggleFocus('tool', name)}
        barClass="bg-[var(--accent-blue)]/10 group-hover:bg-[var(--accent-blue)]/16"
        selectedBarClass="bg-[var(--accent-blue)]/18"
      />
      <RankedGridCard
        testId="home-skills"
        title={t('home.skills')}
        rows={skills}
        emptyText={t('home.noSkills')}
        expanded={skillsExpanded}
        onToggleExpand={() => setSkillsExpanded(value => !value)}
        selected={selectedKind === 'skill' ? selectedValue : ''}
        onPick={name => onToggleFocus('skill', name)}
        mark={skillCoverageMark}
        barClass="bg-[var(--accent-indigo)]/10 group-hover:bg-[var(--accent-indigo)]/16"
        selectedBarClass="bg-[var(--accent-indigo)]/18"
      />
    </div>
  )
}

function RankedGridCard({
  testId,
  title,
  rows,
  emptyText,
  expanded,
  onToggleExpand,
  selected,
  onPick,
  mark,
  barClass,
  selectedBarClass,
}: {
  testId: string
  title: string
  rows: HomeCount[]
  emptyText: string
  expanded: boolean
  onToggleExpand: () => void
  selected: string
  onPick: (name: string) => void
  mark?: string
  barClass: string
  selectedBarClass: string
}) {
  const { t, locale } = useI18n()
  const visible = expanded ? rows : rows.slice(0, DEFAULT_VISIBLE_ITEMS)
  const maxCount = Math.max(1, ...rows.map(row => row.count))

  return (
    <BentoCard testId={testId} className="overflow-hidden">
      <CardHeader
        title={title}
        mark={mark}
        badge={
          rows.length > 0 ? (
            <span className="rounded-full bg-[var(--bg-inset)] px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--text-secondary)] tabular-nums">
              {formatNumber(locale, rows.length)}
            </span>
          ) : undefined
        }
        action={
          rows.length > DEFAULT_VISIBLE_ITEMS ? (
            <button
              type="button"
              onClick={onToggleExpand}
              className="rounded-md px-2 py-1 text-meta font-medium text-[var(--accent-blue)] transition-colors hover:bg-[var(--accent-blue)]/10"
            >
              {expanded ? t('home.showLess') : t('home.showAll', { count: rows.length })}
            </button>
          ) : undefined
        }
      />

      <div className="p-3">
        {rows.length === 0 ? (
          <p className="py-5 text-center text-helper text-[var(--text-muted)]">{emptyText}</p>
        ) : (
          <ul className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 2xl:grid-cols-3 min-[2100px]:grid-cols-4">
            {visible.map(row => {
              const isSelected = selected === row.name
              const pct = Math.max(5, Math.round((row.count / maxCount) * 100))
              return (
                <li key={row.name}>
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => onPick(row.name)}
                    className={`group relative flex w-full items-center justify-between gap-2 overflow-hidden rounded-lg border px-2.5 py-1.5 text-left transition-colors focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-[var(--accent-blue)] ${
                      isSelected
                        ? 'border-[var(--accent-blue)] bg-[var(--accent-blue)]/6 text-[var(--accent-blue)]'
                        : 'border-[var(--border-muted)] bg-[var(--bg-inset)]/30 hover:border-[var(--border-default)]'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`pointer-events-none absolute inset-y-0 left-0 transition-all ${
                        isSelected ? selectedBarClass : barClass
                      }`}
                      style={{ width: `${pct}%` }}
                    />
                    <span
                      className={`relative truncate font-mono text-meta ${
                        isSelected
                          ? 'font-semibold text-[var(--accent-blue)]'
                          : 'font-medium text-[var(--text-primary)]'
                      }`}
                      title={row.name}
                    >
                      {row.name}
                    </span>
                    <span
                      className={`relative shrink-0 font-mono text-meta tabular-nums ${
                        isSelected ? 'font-semibold text-[var(--accent-blue)]' : 'text-[var(--text-secondary)]'
                      }`}
                    >
                      {formatNumber(locale, row.count)}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </BentoCard>
  )
}
