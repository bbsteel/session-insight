import type { SessionSummary } from './types'

export const SIDEBAR_SORT_KEY = 'sidebar-sort'
export const LIVE_WINDOW_MS = 5 * 60_000

export type SidebarSortMode = 'recent' | 'created' | 'turns' | 'name'

export const SIDEBAR_SORT_MODES: readonly SidebarSortMode[] = [
  'recent',
  'created',
  'turns',
  'name',
]

export type TimeBucketId = 'live' | 'today' | 'yesterday' | 'last7Days' | 'earlier'

export const TIME_BUCKET_ORDER: readonly TimeBucketId[] = [
  'live',
  'today',
  'yesterday',
  'last7Days',
  'earlier',
]

export const TIME_BUCKET_LABEL_KEYS: Record<TimeBucketId, string> = {
  live: 'sidebar.group.live',
  today: 'sidebar.group.today',
  yesterday: 'sidebar.group.yesterday',
  last7Days: 'sidebar.group.last7Days',
  earlier: 'sidebar.group.earlier',
}

export type SortableSession = Pick<
  SessionSummary,
  | 'id'
  | 'agent_type'
  | 'name'
  | 'repository'
  | 'turn_count'
  | 'message_count'
  | 'is_live'
  | 'created_at'
  | 'updated_at'
>

export type SidebarVirtualRow<T extends SortableSession = SessionSummary> =
  | { kind: 'group'; id: TimeBucketId; labelKey: string; count: number }
  | { kind: 'session'; session: T }

export type SessionLivePredicate<T extends Pick<SessionSummary, 'is_live' | 'updated_at'>> = (
  session: T,
  now: number,
) => boolean

export function parseSidebarSortMode(raw: string | null | undefined): SidebarSortMode {
  if (raw === 'recent' || raw === 'created' || raw === 'turns' || raw === 'name') {
    return raw
  }
  return 'recent'
}

export function isTimeGroupedSort(mode: SidebarSortMode): boolean {
  return mode === 'recent' || mode === 'created'
}

export function parseTimestampMs(iso: string | null | undefined): number {
  if (!iso) return 0
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? parsed : 0
}

export function defaultIsSessionLive(
  session: Pick<SessionSummary, 'is_live' | 'updated_at'>,
  now: number,
): boolean {
  const updatedMs = parseTimestampMs(session.updated_at)
  return Boolean(session.is_live) && updatedMs > 0 && now - updatedMs < LIVE_WINDOW_MS
}

export function sessionActivityCount(
  session: Pick<SessionSummary, 'turn_count' | 'message_count'>,
): number {
  return session.turn_count > 0 ? session.turn_count : session.message_count
}

export function sessionSortName(
  session: Pick<SessionSummary, 'id' | 'name' | 'repository'>,
): string {
  if (session.name) return session.name
  if (session.repository) return session.repository
  return session.id.slice(0, 8)
}

export function sessionItemKey(session: Pick<SessionSummary, 'id' | 'agent_type'>): string {
  return `${session.agent_type}:${session.id}`
}

export function sidebarVirtualRowKey<T extends SortableSession>(item: SidebarVirtualRow<T>): string {
  return item.kind === 'group' ? `grp:${item.id}` : sessionItemKey(item.session)
}

export function sortSidebarSessions<T extends SortableSession>(
  sessions: readonly T[],
  mode: SidebarSortMode,
): T[] {
  return [...sessions].sort((a, b) => {
    const updatedDiff = parseTimestampMs(b.updated_at) - parseTimestampMs(a.updated_at)
    const createdDiff = parseTimestampMs(b.created_at) - parseTimestampMs(a.created_at)
    const idTieBreak = () =>
      a.agent_type.localeCompare(b.agent_type) || a.id.localeCompare(b.id)

    if (mode === 'created') {
      return createdDiff || updatedDiff || idTieBreak()
    }
    if (mode === 'turns') {
      const activityDiff = sessionActivityCount(b) - sessionActivityCount(a)
      const msgDiff = b.message_count - a.message_count
      return activityDiff || msgDiff || updatedDiff || idTieBreak()
    }
    if (mode === 'name') {
      const nameDiff = sessionSortName(a).localeCompare(sessionSortName(b), undefined, {
        sensitivity: 'base',
        numeric: true,
      })
      return nameDiff || updatedDiff || idTieBreak()
    }
    return updatedDiff || createdDiff || idTieBreak()
  })
}

export function classifySessionTimeBucket<T extends SortableSession>(
  session: T,
  sortMode: 'recent' | 'created',
  now: number,
  isLiveFn: SessionLivePredicate<T> = defaultIsSessionLive,
): TimeBucketId {
  if (isLiveFn(session, now)) return 'live'

  const ts = parseTimestampMs(sortMode === 'created' ? session.created_at : session.updated_at)
  if (ts <= 0) return 'earlier'

  const nowDate = new Date(now)
  const year = nowDate.getFullYear()
  const month = nowDate.getMonth()
  const day = nowDate.getDate()

  const startOfToday = new Date(year, month, day).getTime()
  if (ts >= startOfToday) return 'today'

  const startOfYesterday = new Date(year, month, day - 1).getTime()
  if (ts >= startOfYesterday) return 'yesterday'

  // Last 7 calendar days inclusive (today, yesterday, and 5 prior days).
  const startOfLast7Days = new Date(year, month, day - 6).getTime()
  if (ts >= startOfLast7Days) return 'last7Days'

  return 'earlier'
}

export function buildSidebarVirtualRows<T extends SortableSession>(
  sessions: readonly T[],
  sortMode: SidebarSortMode,
  now: number,
  isLiveFn: SessionLivePredicate<T> = defaultIsSessionLive,
): SidebarVirtualRow<T>[] {
  const sorted = sortSidebarSessions(sessions, sortMode)
  if (!isTimeGroupedSort(sortMode)) {
    return sorted.map(session => ({ kind: 'session', session }))
  }

  const timeMode: 'recent' | 'created' = sortMode === 'created' ? 'created' : 'recent'
  const buckets = new Map<TimeBucketId, T[]>()
  for (const id of TIME_BUCKET_ORDER) {
    buckets.set(id, [])
  }
  for (const session of sorted) {
    const bucketId = classifySessionTimeBucket(session, timeMode, now, isLiveFn)
    buckets.get(bucketId)!.push(session)
  }

  const rows: SidebarVirtualRow<T>[] = []
  for (const id of TIME_BUCKET_ORDER) {
    const items = buckets.get(id)!
    if (items.length === 0) continue
    rows.push({
      kind: 'group',
      id,
      labelKey: TIME_BUCKET_LABEL_KEYS[id],
      count: items.length,
    })
    for (const session of items) {
      rows.push({ kind: 'session', session })
    }
  }
  return rows
}

export function findSessionRowIndex<T extends SortableSession>(
  rows: readonly SidebarVirtualRow<T>[],
  target: { id: string; agentType?: string | null },
): number {
  return rows.findIndex(
    row =>
      row.kind === 'session'
      && row.session.id === target.id
      && (!target.agentType || row.session.agent_type === target.agentType),
  )
}

export function findNextSessionRowIndex<T extends SortableSession>(
  rows: readonly SidebarVirtualRow<T>[],
  currentIndex: number,
  direction: 1 | -1,
): number {
  if (rows.length === 0) return -1

  if (currentIndex < 0 || currentIndex >= rows.length) {
    if (direction === 1) {
      return rows.findIndex(row => row.kind === 'session')
    }
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      if (rows[i].kind === 'session') return i
    }
    return -1
  }

  for (let i = currentIndex + direction; i >= 0 && i < rows.length; i += direction) {
    if (rows[i].kind === 'session') return i
  }

  return rows[currentIndex].kind === 'session' ? currentIndex : -1
}

export function getOrderedVisibleSessionKeys<T extends SortableSession>(
  rows: readonly SidebarVirtualRow<T>[],
): string[] {
  const keys: string[] = []
  for (const row of rows) {
    if (row.kind === 'session') {
      keys.push(sessionItemKey(row.session))
    }
  }
  return keys
}

export interface BatchSelectionUpdate {
  selectedKeys: Set<string>
  anchorKey: string | null
}

export function toggleBatchSelection(
  current: ReadonlySet<string>,
  orderedKeys: readonly string[],
  clickedKey: string,
  anchorKey: string | null,
  shiftKey: boolean,
): BatchSelectionUpdate {
  const next = new Set(current)

  if (shiftKey && anchorKey) {
    const anchorIdx = orderedKeys.indexOf(anchorKey)
    const clickedIdx = orderedKeys.indexOf(clickedKey)
    if (anchorIdx >= 0 && clickedIdx >= 0) {
      const start = Math.min(anchorIdx, clickedIdx)
      const end = Math.max(anchorIdx, clickedIdx)
      for (let i = start; i <= end; i += 1) {
        next.add(orderedKeys[i])
      }
      return { selectedKeys: next, anchorKey }
    }
  }

  if (next.has(clickedKey)) {
    next.delete(clickedKey)
  } else {
    next.add(clickedKey)
  }
  return { selectedKeys: next, anchorKey: clickedKey }
}

export function selectAllBatchKeys(orderedKeys: readonly string[]): Set<string> {
  return new Set(orderedKeys)
}

export function pruneBatchSelection(
  current: ReadonlySet<string>,
  orderedKeys: readonly string[],
): Set<string> {
  if (current.size === 0) return new Set()
  const allowed = new Set(orderedKeys)
  const next = new Set<string>()
  for (const key of current) {
    if (allowed.has(key)) next.add(key)
  }
  return next
}
