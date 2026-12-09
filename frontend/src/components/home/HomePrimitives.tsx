import type { ReactNode } from 'react'

export function BentoCard({
  children,
  className = '',
  testId,
}: {
  children: ReactNode
  className?: string
  testId?: string
}) {
  return (
    <section
      data-testid={testId}
      className={`rounded-xl border border-[var(--border-muted)] bg-[var(--bg-surface)] shadow-[var(--elev-sm)] ${className}`}
    >
      {children}
    </section>
  )
}

export function CardHeader({
  title,
  badge,
  mark,
  action,
  subtitle,
}: {
  title: string
  badge?: ReactNode
  mark?: string
  action?: ReactNode
  subtitle?: string
}) {
  return (
    <div className="flex items-start justify-between gap-3 border-b border-[var(--border-muted)] px-4 py-3">
      <div className="min-w-0">
        <div className="flex items-center gap-1.5">
          <h3 className="truncate text-body font-semibold tracking-tight text-[var(--text-primary)]">
            {title}
          </h3>
          {mark && <CoverageMark text={mark} />}
          {badge}
        </div>
        {subtitle && (
          <p className="mt-0.5 truncate text-meta text-[var(--text-muted)]">{subtitle}</p>
        )}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  )
}

export function CoverageMark({ text }: { text: string }) {
  return (
    <span
      className="ml-1 inline-flex h-4 w-4 shrink-0 cursor-help items-center justify-center rounded-full bg-[var(--warning)]/15 text-[10px] font-bold leading-none text-[var(--warning)] transition-colors hover:bg-[var(--warning)]/25"
      title={text}
      aria-label={text}
    >
      !
    </span>
  )
}

export function KpiCard({
  label,
  icon,
  accentClass,
  value,
  valueTitle,
  mark,
  meta,
}: {
  label: string
  icon: ReactNode
  accentClass: string
  value: ReactNode
  valueTitle?: string
  mark?: string
  meta: ReactNode
}) {
  return (
    <div className="group flex flex-col justify-between rounded-xl border border-[var(--border-muted)] bg-[var(--bg-surface)] px-4 py-3.5 shadow-[var(--elev-sm)] transition-colors hover:border-[var(--border-default)]">
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex min-w-0 items-center text-helper font-medium text-[var(--text-secondary)]">
          <span className="truncate">{label}</span>
          {mark && <CoverageMark text={mark} />}
        </span>
        <span className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md ${accentClass}`}>
          {icon}
        </span>
      </div>
      <div
        className="mt-2 truncate text-[22px] font-semibold leading-tight tracking-tight text-[var(--text-primary)] tabular-nums"
        title={valueTitle}
      >
        {value}
      </div>
      <div className="mt-2 truncate border-t border-[var(--border-muted)] pt-2 text-meta text-[var(--text-muted)] tabular-nums">
        {meta}
      </div>
    </div>
  )
}

export function HomeLoadingSkeleton() {
  return (
    <div className="space-y-4" aria-busy="true">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[0, 1, 2, 3].map(i => (
          <div
            key={i}
            className="h-[108px] animate-pulse rounded-xl border border-[var(--border-muted)] bg-[var(--bg-surface)] p-4"
          >
            <div className="h-3 w-20 rounded bg-[var(--bg-inset)]" />
            <div className="mt-3 h-7 w-24 rounded bg-[var(--bg-inset)]" />
            <div className="mt-3 h-2.5 w-32 rounded bg-[var(--bg-inset)]" />
          </div>
        ))}
      </div>
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_360px] 2xl:grid-cols-[minmax(0,1fr)_400px]">
        <div className="min-w-0 space-y-4">
          <div className="h-[272px] animate-pulse rounded-xl border border-[var(--border-muted)] bg-[var(--bg-surface)] p-4">
            <div className="h-4 w-28 rounded bg-[var(--bg-inset)]" />
            <div className="mt-6 h-[176px] rounded-lg bg-[var(--bg-inset)]" />
          </div>
          <div className="h-[320px] animate-pulse rounded-xl border border-[var(--border-muted)] bg-[var(--bg-surface)] p-4">
            <div className="h-4 w-36 rounded bg-[var(--bg-inset)]" />
            <div className="mt-4 space-y-2.5">
              {[0, 1, 2, 3, 4].map(i => (
                <div key={i} className="h-11 rounded-lg bg-[var(--bg-inset)]" />
              ))}
            </div>
          </div>
        </div>
        <div className="min-w-0 space-y-4">
          <div className="h-[180px] animate-pulse rounded-xl border border-[var(--border-muted)] bg-[var(--bg-surface)] p-4" />
          <div className="h-[168px] animate-pulse rounded-xl border border-[var(--border-muted)] bg-[var(--bg-surface)] p-4" />
          <div className="h-[224px] animate-pulse rounded-xl border border-[var(--border-muted)] bg-[var(--bg-surface)] p-4" />
        </div>
      </div>
    </div>
  )
}
