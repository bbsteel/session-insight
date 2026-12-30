import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { APIError, fetchResumePlan, fetchSessionTerminal, focusSessionTerminal, resumeSession } from '../api'
import type { ResumePlan, SessionDetail, SessionTerminalStatus } from '../types'
import { useI18n } from '../i18n'
import {
  isSessionWriting,
  presentResumeControl,
  presentResumeMenu,
  resumeBindingLabelKey,
  type ResumeMenuActionKind,
} from '../resumePresentation'
interface Props {
  session: SessionDetail
  onNotice?: (kind: 'success' | 'info' | 'error', message: string) => void
}

function terminalLabel(status: SessionTerminalStatus, t: (key: string, vars?: Record<string, string | number>) => string): string {
  if (!status.terminal_name) return ''
  return status.tab_id ? t('resume.tabLabel', { terminal: status.terminal_name, tab: status.tab_id }) : status.terminal_name
}

const actionTestId: Record<ResumeMenuActionKind, string> = {
  focus: 'resume-menu-focus',
  continue: 'resume-menu-continue',
  copy: 'resume-menu-copy',
  unsafe: 'resume-menu-unsafe',
}

// How long success/info feedback stays visible before fading; errors persist
// until the next action instead.
const FEEDBACK_TIMEOUT_MS = 6000

export default function ResumeTerminalControl({ session, onNotice }: Props) {
  const { t } = useI18n()
  const onNoticeRef = useRef(onNotice)
  onNoticeRef.current = onNotice
  const [plan, setPlan] = useState<ResumePlan | null>(null)
  const [terminal, setTerminal] = useState<SessionTerminalStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [confirmUnsafe, setConfirmUnsafe] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [error, setError] = useState('')
  const [menuPosition, setMenuPosition] = useState({ left: 0, top: 0 })
  const [now, setNow] = useState(() => Date.now())
  const rootRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuButtonRef = useRef<HTMLButtonElement>(null)

  const clearFeedback = useCallback(() => setFeedback(''), [])
  const reportFeedback = useCallback((message: string, kind: 'success' | 'info' = 'success') => {
    setFeedback(message)
    if (message) onNoticeRef.current?.(kind, message)
  }, [])
  const reportError = useCallback((message: string) => {
    setError(message)
    if (message) onNoticeRef.current?.('error', message)
  }, [])

  const positionMenu = useCallback(() => {
    const rect = rootRef.current?.getBoundingClientRect()
    if (rect) setMenuPosition({ left: rect.left, top: rect.bottom + 4 })
  }, [])

  const closeMenu = useCallback((restoreFocus: boolean) => {
    setMenuOpen(false)
    setConfirmUnsafe(false)
    if (restoreFocus) window.requestAnimationFrame(() => menuButtonRef.current?.focus())
  }, [])

  const refresh = useCallback(async () => {
    const next = await fetchResumePlan(session.id, session.agent_type)
    setPlan(next)
    setTerminal(next.terminal)
    return next
  }, [session.agent_type, session.id])

  const openMenu = useCallback(() => {
    positionMenu()
    setMenuOpen(true)
    void refresh().catch(err => reportError(errorMessage(err, t)))
  }, [positionMenu, refresh, reportError, t])

  useEffect(() => {
    let cancelled = false
    setPlan(null)
    setTerminal(null)
    clearFeedback()
    setError('')
    void fetchResumePlan(session.id, session.agent_type)
      .then(next => {
        if (cancelled) return
        setPlan(next)
        setTerminal(next.terminal)
      })
      .catch(err => {
        if (!cancelled) setError(errorMessage(err, t))
      })
    return () => { cancelled = true }
  }, [session.agent_type, session.id, t, clearFeedback])

  useEffect(() => {
    if (!isSessionWriting(session.updated_at, Date.now())) return
    setNow(Date.now())
    const timer = window.setInterval(() => {
      const current = Date.now()
      setNow(current)
      if (!isSessionWriting(session.updated_at, current)) window.clearInterval(timer)
    }, 1000)
    return () => window.clearInterval(timer)
  }, [session.updated_at])

  useEffect(() => {
    if (terminal?.state !== 'launching') return
    const timer = window.setInterval(() => {
      void fetchSessionTerminal(session.id, session.agent_type)
        .then(next => {
          setTerminal(next)
          if (next.state === 'active') reportFeedback(t('resume.verified'), 'success')
          if (next.state === 'stopped') reportError(t('resume.notVerified'))
        })
        .catch(() => {})
    }, 1200)
    return () => window.clearInterval(timer)
  }, [reportError, reportFeedback, session.agent_type, session.id, t, terminal?.state])

  // Success/info feedback fades after a short dwell; errors stay until the
  // next action so a failed resume never silently reverts to "Continue work".
  useEffect(() => {
    if (!feedback) return
    const timer = window.setTimeout(clearFeedback, FEEDBACK_TIMEOUT_MS)
    return () => window.clearTimeout(timer)
  }, [feedback, clearFeedback])

  useEffect(() => {
    if (!menuOpen) return
    const closeOutside = (event: MouseEvent) => {
      const target = event.target as Node
      if (!rootRef.current?.contains(target) && !menuRef.current?.contains(target)) {
        closeMenu(true)
      }
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      closeMenu(true)
    }
    const reposition = () => positionMenu()
    document.addEventListener('mousedown', closeOutside)
    document.addEventListener('keydown', closeOnEscape)
    window.addEventListener('resize', reposition)
    window.addEventListener('scroll', reposition, true)
    return () => {
      document.removeEventListener('mousedown', closeOutside)
      document.removeEventListener('keydown', closeOnEscape)
      window.removeEventListener('resize', reposition)
      window.removeEventListener('scroll', reposition, true)
    }
  }, [closeMenu, menuOpen, positionMenu])

  const presentation = presentResumeControl(plan, terminal, busy, {
    emitting: isSessionWriting(session.updated_at, now),
  })
  const { state, canFocus, canLaunch, emitting } = presentation
  const knownTerminalRunning = state === 'active'
  const menuActions = presentResumeMenu(plan, presentation)
  const primaryLabel = presentation.preferTerminalLabel && terminal
    ? terminalLabel(terminal, t) || t(presentation.primaryLabelKey, presentation.primaryLabelVars)
    : t(presentation.primaryLabelKey, presentation.primaryLabelVars)

  const launch = async (unsafe: boolean) => {
    if (!canLaunch) return
    setBusy(true)
    setError('')
    reportFeedback(t('resume.starting'), 'info')
    closeMenu(false)
    try {
      const result = await resumeSession(session.id, session.agent_type, unsafe)
      setTerminal(result.terminal)
      reportFeedback(t('resume.terminalOpened', { terminal: result.terminal.terminal_name || t('resume.terminal') }), 'info')
      const next = await refresh().catch(() => null)
      if (next && (next.terminal.state === 'active' || next.terminal.state === 'active_unknown')) {
        // Verification can land before the launching-state poll observes it.
        reportFeedback(t('resume.verified'), 'success')
      } else if (next && next.terminal.state === 'stopped') {
        // A binding already observed stopped right after launch means the agent
        // exited before verification — the launching-state poll never starts,
        // so surface the failure here instead of reverting silently.
        clearFeedback()
        reportError(t('resume.notVerified'))
      }
    } catch (err) {
      clearFeedback()
      reportError(errorMessage(err, t))
    } finally {
      setBusy(false)
    }
  }

  const focus = async () => {
    setBusy(true)
    setError('')
    try {
      const result = await focusSessionTerminal(session.id, session.agent_type)
      reportFeedback(result.foreground ? t('resume.focused') : t('resume.tabSelected'), result.foreground ? 'success' : 'info')
    } catch (err) {
      reportError(errorMessage(err, t))
    } finally {
      setBusy(false)
    }
  }

  const copyCommand = async () => {
    try {
      const current = plan ?? await refresh()
      if (!current.command) throw new Error('command unavailable')
      await navigator.clipboard.writeText(current.command)
      reportFeedback(t('resume.commandCopied'), 'success')
      closeMenu(false)
    } catch (err) {
      reportError(errorMessage(err, t))
    }
  }

  const runAction = (kind: ResumeMenuActionKind) => {
    if (kind === 'focus') void focus()
    else if (kind === 'continue') void launch(false)
    else if (kind === 'copy') void copyCommand()
    else setConfirmUnsafe(true)
  }

  const actionLabel = (kind: ResumeMenuActionKind): ReactNode => {
    if (kind === 'focus') return t('resume.returnTerminal')
    if (kind === 'continue') return t('resume.continue')
    if (kind === 'copy') return t('resume.copyCommand')
    return (
      <>
        {t('resume.continueUnsafe')}
        <span className="ml-1.5 text-meta text-[var(--warning)]">{t('sidebar.unsafe')}</span>
      </>
    )
  }

  const primary = () => {
    if (canFocus) void focus()
    else if (canLaunch) void launch(false)
    else openMenu()
  }

  const statusDot = state === 'launching' || (emitting && !knownTerminalRunning)
    ? 'animate-pulse bg-[var(--accent-blue)]'
    : knownTerminalRunning
      ? 'bg-[var(--accent-green)]'
      : canLaunch
        ? 'bg-[var(--text-muted)]'
        : 'bg-[var(--warning)]'

  return (
    <div ref={rootRef} className="relative inline-flex items-center" data-testid="resume-terminal-control">
      <button
        type="button"
        onClick={primary}
        disabled={busy || !plan}
        className={`h-7 rounded-l-md border border-r-0 px-2 inline-flex max-w-[13rem] items-center gap-1.5 text-nav focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)] disabled:opacity-50 ${
          knownTerminalRunning
            ? 'border-[color-mix(in_srgb,var(--accent-green)_45%,var(--border-default))] bg-[color-mix(in_srgb,var(--accent-green)_12%,transparent)] text-[var(--accent-green)]'
            : 'border-[var(--border-default)] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
        }`}
        title={error || feedback || primaryLabel}
        data-testid="resume-primary-button"
      >
        <span className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${statusDot}`} />
        <span className="truncate">{primaryLabel}</span>
      </button>
      <button
        ref={menuButtonRef}
        type="button"
        onClick={() => {
          if (menuOpen) closeMenu(false)
          else openMenu()
          setConfirmUnsafe(false)
        }}
        disabled={!plan}
        className="h-7 w-6 rounded-r-md border border-[var(--border-default)] text-meta text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent-blue)] disabled:opacity-50"
        aria-label={t('resume.actions')}
        aria-expanded={menuOpen}
        data-testid="resume-menu-button"
      >
        ▾
      </button>
      {!onNotice && !menuOpen && (error || feedback) && (
        <div
          role={error ? 'alert' : 'status'}
          aria-live={error ? 'assertive' : 'polite'}
          data-testid="resume-feedback"
          title={error || feedback}
          className={`pointer-events-none absolute left-0 top-full z-[var(--z-dropdown)] mt-1 max-w-[18rem] truncate rounded-md border bg-[var(--bg-surface)] px-2.5 py-1 text-meta shadow-md ${
            error
              ? 'border-[var(--error)]/40 text-[var(--error)]'
              : 'border-[var(--accent-green)]/40 text-[var(--accent-green)]'
          }`}
        >
          {error || feedback}
        </div>
      )}
      {menuOpen && plan && createPortal(
        <div
          ref={menuRef}
          className="fixed z-[10000] w-80 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] py-1.5 shadow-xl"
          style={menuPosition}
          role="menu"
          data-testid="resume-menu"
        >
          <div className="px-2.5 pb-2 pt-1 select-none" data-testid="resume-menu-status">
            <div className="text-meta text-[var(--text-muted)]">{t('resume.sectionStatus')}</div>
            <div className="mt-1 text-nav text-[var(--text-secondary)]" data-testid="resume-menu-status-title">
              {terminal?.terminal_name ? terminalLabel(terminal, t) : t('resume.terminalUnknown')}
            </div>
            <div className="mt-0.5 truncate text-meta text-[var(--text-muted)]" title={plan.cwd}>{plan.cwd || t('resume.noWorkspace')}</div>
            <div className="mt-1 text-meta text-[var(--text-muted)]">{t(resumeBindingLabelKey(terminal))}</div>
          </div>
          <div className="my-1 border-t border-[var(--border-default)]" role="separator" data-testid="resume-menu-separator" />
          {(error || feedback) && (
            <div className={`mx-2 my-1 rounded px-2 py-1 text-meta ${error ? 'bg-[color-mix(in_srgb,var(--error)_12%,transparent)] text-[var(--error)]' : 'bg-[color-mix(in_srgb,var(--accent-green)_12%,transparent)] text-[var(--accent-green)]'}`} role="status">
              {error || feedback}
            </div>
          )}
          {!canLaunch && presentation.continueBlockedReasonKey && (
            <div
              className="mx-2 my-1 rounded bg-[var(--bg-inset)] px-2 py-1 text-meta text-[var(--text-muted)]"
              role="note"
              data-testid="resume-menu-blocked"
            >
              {t(presentation.continueBlockedReasonKey)}
            </div>
          )}
          {(!canLaunch && presentation.continueBlockedReasonKey) || error || feedback ? (
            <div className="my-1 border-t border-[var(--border-default)]" role="separator" data-testid="resume-menu-separator" />
          ) : null}
          <div className="px-2.5 pb-0.5 pt-1.5 text-meta text-[var(--text-muted)] select-none" data-testid="resume-menu-actions-label">
            {t('resume.sectionActions')}
          </div>
          {menuActions.map(action => {
            if (action.kind === 'unsafe' && confirmUnsafe) return null
            return (
              <div key={action.kind}>
                {action.kind === 'unsafe' && (
                  <div className="my-1 border-t border-[var(--border-default)]" role="separator" data-testid="resume-menu-separator" />
                )}
                <button
                  type="button"
                  role="menuitem"
                  disabled={!action.enabled}
                  onClick={() => { if (action.enabled) runAction(action.kind) }}
                  data-testid={actionTestId[action.kind]}
                  aria-disabled={!action.enabled}
                  className={`mx-1 w-[calc(100%-0.5rem)] rounded px-2 py-1.5 text-left text-nav ${
                    action.enabled
                      ? 'text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)]'
                      : 'cursor-not-allowed text-[var(--text-muted)]'
                  }`}
                >
                  {actionLabel(action.kind)}
                </button>
              </div>
            )
          })}
          {confirmUnsafe && (
            <div className="mx-2 mt-1 rounded border border-[color-mix(in_srgb,var(--warning)_45%,var(--border-default))] bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] p-2">
              <p className="text-meta text-[var(--warning)]">{t('resume.unsafeWarning')}</p>
              <div className="mt-2 flex justify-end gap-2">
                <button type="button" onClick={() => setConfirmUnsafe(false)} className="rounded px-2 py-1 text-meta text-[var(--text-secondary)]">{t('common.cancel')}</button>
                <button type="button" onClick={() => void launch(true)} className="rounded bg-[var(--warning)] px-2 py-1 text-meta text-black">{t('resume.confirmUnsafe')}</button>
              </div>
            </div>
          )}
        </div>,
        document.body,
      )}
    </div>
  )
}

function errorMessage(error: unknown, t: (key: string, vars?: Record<string, string | number>) => string): string {
  if (error instanceof APIError) {
    const localized = t(`error.${error.code}`)
    return localized === `error.${error.code}` ? t('resume.failed') : localized
  }
  return t('resume.failed')
}
