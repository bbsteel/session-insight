/**
 * Sub-session target links (pure; no React/DOM/fetch).
 *
 * Codex collaboration tool boxes print the recipient as `target: <name>`
 * (for example `target: tags_second` or `target: /root`). This module turns
 * those rows into clickable links: it builds a directory from the frozen
 * collaboration graph (child display names / role labels mapped to their
 * backing sessions) and locates target tokens in rendered terminal rows.
 *
 * Resolution is contract-driven: only invocations that carry a
 * `backing_session` become links, and `/root` resolves only when a parent
 * root session is actually navigable (the child-session view).
 */

import { childInvocations } from './dockState.js'
import type { CollaborationGraphDTO } from './types.js'

export interface ChildTarget {
  sessionId: string
  agentType: string
  label: string
}

export interface TargetDirectory {
  /** Normalised target token → backing child session. */
  children: Map<string, ChildTarget>
  /** True when `/root` resolves to a navigable root session. */
  hasRoot: boolean
}

export type TargetResolution =
  | { kind: 'child'; sessionId: string; agentType: string; label: string }
  | { kind: 'root' }

export interface TargetTokenMatch {
  token: string
  start: number
  end: number
  resolution: TargetResolution
}

/** Normalise a printed target token (`/root/name` → `name`, `/root` → `root`). */
export function normalizeTargetToken(raw: string): string {
  let token = raw.trim()
  while (token.startsWith('/')) token = token.slice(1)
  if (token.startsWith('root/')) token = token.slice('root/'.length)
  return token
}

/**
 * Build the target directory from a collaboration graph. Pass `null` when no
 * graph is available yet (yields an empty directory, so nothing is clickable).
 */
export function buildTargetDirectory(
  graph: CollaborationGraphDTO | null,
  options: { includeRoot: boolean },
): TargetDirectory {
  if (!graph) return { children: new Map(), hasRoot: options.includeRoot }
  const children = new Map<string, ChildTarget>()
  for (const invocation of childInvocations(graph)) {
    const backing = invocation.backing_session
    if (!backing) continue
    const target: ChildTarget = {
      sessionId: backing.session_id,
      agentType: backing.agent_type,
      label: invocation.display_name || invocation.role_label || backing.session_id,
    }
    for (const rawName of [invocation.display_name, invocation.role_label]) {
      const key = rawName ? normalizeTargetToken(rawName) : ''
      if (key && !children.has(key)) children.set(key, target)
    }
  }
  return { children, hasRoot: options.includeRoot }
}

/** Resolve one printed target token against the directory, or null. */
export function resolveTargetToken(directory: TargetDirectory, raw: string): TargetResolution | null {
  const token = normalizeTargetToken(raw)
  if (!token) return null
  if (token === 'root') return directory.hasRoot ? { kind: 'root' } : null
  const child = directory.children.get(token)
  if (!child) return null
  return { kind: 'child', sessionId: child.sessionId, agentType: child.agentType, label: child.label }
}

// A rendered tool header (`Tool: send_message · message: … · target: themes ·
// 221ms`) or box body row (`║  target: themes`). The value stops at the next
// separator / box border / whitespace.
const TARGET_FIELD_PATTERN = /(?:^|[\s·|│║])target:\s*([^\s│║·]+)/g

/**
 * Find clickable `target:` tokens in one terminal row. Only tokens that
 * resolve to a backing child session (or a navigable root) are returned, so
 * ordinary text containing `target:` never gains a dead affordance.
 */
export function findTargetTokenMatches(lineText: string, directory: TargetDirectory): TargetTokenMatch[] {
  const matches: TargetTokenMatch[] = []
  const pattern = new RegExp(TARGET_FIELD_PATTERN.source, 'g')
  let found: RegExpExecArray | null
  while ((found = pattern.exec(lineText)) !== null) {
    const token = found[1]
    const resolution = resolveTargetToken(directory, token)
    if (!resolution) continue
    const end = found.index + found[0].length
    matches.push({ token, start: end - token.length, end, resolution })
  }
  return matches
}
