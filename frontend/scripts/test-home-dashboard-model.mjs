import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const compiledModule = path.join(
  path.dirname(new URL(import.meta.url).pathname),
  '..',
  '.runtime',
  'home-dashboard-model-test',
  'homeDashboardModel.js',
)

const {
  activityMetricValue,
  formatActivityValue,
  formatDaySpan,
  formatDayTickLabel,
  formatHomeCosts,
  formatLocalDateISO,
  resolveCalendarShortcut,
  safeAgentBarColor,
  summarizeActivity,
  totalHealthEvents,
  visibleDayTickIndices,
  visibleQuotaProviders,
} = await import(pathToFileURL(compiledModule).href)

// formatHomeCosts: avoids raw float precision leaks and formats common units
assert.equal(formatHomeCosts(null, 'en'), '—')
assert.equal(formatHomeCosts([], 'en'), '—')
assert.equal(
  formatHomeCosts([{ unit: 'usd', amount: 12.3400000001, precision: 'exact' }], 'en'),
  '$12.34',
)
assert.equal(
  formatHomeCosts([{ unit: 'USD', amount: 0.0042, precision: 'estimated' }], 'en'),
  '$0.0042',
)
assert.equal(
  formatHomeCosts([
    { unit: 'usd', amount: 3.5, precision: 'exact' },
    { unit: 'premium_requests', amount: 12, precision: 'exact' },
  ], 'en'),
  '$3.50 · 12 req',
)
assert.equal(
  formatHomeCosts([{ unit: 'aiu', amount: 18.256, precision: 'exact' }], 'en'),
  '18.26 AIU',
)

// activityMetricValue + summarizeActivity
const days = [
  { date: '2026-12-01', messages: 4, turns: 2, tokens: 12_000 },
  { date: '2026-12-02', messages: 0, turns: 0, tokens: 0 },
  { date: '2026-12-03', messages: 12, turns: 7, tokens: 1_500_000 },
]
assert.equal(activityMetricValue(days[0], 'turns'), 2)
assert.equal(activityMetricValue(days[0], 'messages'), 4)
assert.equal(activityMetricValue(days[0], 'tokens'), 12_000)

const turnSummary = summarizeActivity(days, 'turns')
assert.equal(turnSummary.activeDays, 2)
assert.equal(turnSummary.totalDays, 3)
assert.equal(turnSummary.maxValue, 7)
assert.equal(turnSummary.totalValue, 9)
assert.equal(turnSummary.peakDay?.date, '2026-12-03')

// formatActivityValue
assert.equal(formatActivityValue(1_500_000, 'tokens', 'en', {}), '1.5M')
assert.equal(formatActivityValue(120, 'turns', 'en', {}), '120')
assert.equal(formatActivityValue(15_000, 'turns', 'en', {}), '15K')

// visibleDayTickIndices: 7-day shows all; 30-day stays sparse and includes first & last
const ticks7 = visibleDayTickIndices(7)
assert.equal(ticks7.size, 7)
const ticks30 = visibleDayTickIndices(30)
assert.equal(ticks30.has(0), true)
assert.equal(ticks30.has(29), true)
assert.ok(ticks30.size <= 7, `30-day ticks should stay sparse, got ${ticks30.size}`)

// visibleQuotaProviders: filters out not_configured and unsupported
const providers = [
  { id: 'a', display_name_key: 'a', snapshot: { status: 'available' } },
  { id: 'b', display_name_key: 'b', snapshot: { status: 'not_configured' } },
  { id: 'c', display_name_key: 'c', snapshot: { status: 'unsupported' } },
  { id: 'd', display_name_key: 'd', snapshot: { status: 'stale' } },
]
assert.deepEqual(
  visibleQuotaProviders(providers).map(p => p.id),
  ['a', 'd'],
)

// safeAgentBarColor: dark-unsafe near-black accents fall back to theme variable
assert.equal(safeAgentBarColor('grok'), 'var(--text-secondary)')
assert.equal(safeAgentBarColor('claude'), '#2563eb')

// totalHealthEvents
assert.equal(
  totalHealthEvents({
    tool_failures: 3,
    duration_spikes: 1,
    continuation_nudges: 0,
    missing_shutdowns: 2,
  }),
  6,
)

// formatDaySpan + formatDayTickLabel
assert.equal(formatDaySpan([]), '')
assert.equal(formatDaySpan([days[0]]), '2026-12-01')
assert.equal(formatDaySpan(days), '12-01 – 12-03')
assert.equal(
  formatDaySpan([
    { date: '2025-12-20', messages: 0, turns: 0, tokens: 0 },
    { date: '2026-01-05', messages: 0, turns: 0, tokens: 0 },
  ]),
  '2025-12-20 – 2026-01-05',
)
assert.equal(formatDayTickLabel('2026-12-09', false), '12-09')
assert.equal(formatDayTickLabel('2026-12-09', true), '26-12-09')

// formatLocalDateISO + resolveCalendarShortcut
const wed = new Date(2026, 11, 9) // 2026-12-09 (Wednesday)
assert.equal(formatLocalDateISO(wed), '2026-12-09')
assert.deepEqual(resolveCalendarShortcut('this_week', wed), { from: '2026-12-07', to: '2026-12-09' })
assert.deepEqual(resolveCalendarShortcut('this_month', wed), { from: '2026-12-01', to: '2026-12-09' })
assert.deepEqual(resolveCalendarShortcut('this_year', wed), { from: '2026-01-01', to: '2026-12-09' })

console.log('home-dashboard-model tests passed')
