import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { MiniMapPosition, PositionsResponse } from '../types'
import { formatNumber, useI18n } from '../i18n'
import { NavigationFilterPill, NavigationFilterSelectionActions } from './NavigationFilterPill'
import NavigationPanelHeader, { NavigationPanelResizer, useNavPanelWidth } from './NavigationPanelHeader'
import { NAV_PANEL_STORAGE_KEYS, navPanelContainerClass } from '../dockPanelLayout'

// 工具调用管理面板:按时序列出会话的所有工具调用(kind === 'tool' 的
// positions),支持按工具类型筛选、文字过滤、展开查看参数、点击跳转到终端
// 对应行。数据全部来自 positions API 的 payload,不需要额外请求。
// 以浮层形式覆盖在终端右侧:不占布局宽度,开关不会引起终端列数变化。

interface ToolEntry {
  key: string
  seq: number // 全会话时序编号(1 起),筛选后仍保持原编号
  line: number
  logical: number | null // 逻辑行(跳转首选,折叠 badge 不影响它)
  turn: number
  name: string
  category: string
  summary: string
  tsMs: number | null
  durationMs: number | null
  status: string // '' | 'ok' | 'error' | 'timeout' | 'rejected'
  preview: string[]
}

interface Props {
  positions: PositionsResponse | null
  building: boolean
  pinned?: boolean
  onPinnedChange?: (pinned: boolean) => void
  onWidthChange?: (width: number) => void
  // 外部筛选请求(分析页 Tool Usage chip):token 变化时应用 name 筛选。
  filterRequest?: { name: string; token: number } | null
  onJump: (lineStart: number, logicalStart?: number) => void
  onClose: () => void
}

function toEntry(p: MiniMapPosition, seq: number): ToolEntry {
  const pl = p.payload ?? {}
  return {
    key: p.position_key,
    seq,
    line: p.line_start,
    logical: typeof pl.logical_start === 'number' ? pl.logical_start : null,
    turn: p.turn_index,
    name: typeof pl.tool_name === 'string' ? pl.tool_name : p.label,
    category: typeof pl.category === 'string' ? pl.category : 'tool',
    summary: typeof pl.summary === 'string' ? pl.summary : '',
    tsMs: typeof pl.ts_ms === 'number' ? pl.ts_ms : null,
    durationMs: typeof pl.duration_ms === 'number' ? pl.duration_ms : null,
    status: typeof pl.status === 'string' ? pl.status : '',
    preview: Array.isArray(pl.input_preview) ? pl.input_preview.filter((l): l is string => typeof l === 'string') : [],
  }
}

function fmtTime(tsMs: number): string {
  const d = new Date(tsMs)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function fmtDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m${String(Math.floor((ms % 60_000) / 1000)).padStart(2, '0')}s`
  return `${Math.floor(ms / 3_600_000)}h${String(Math.floor((ms % 3_600_000) / 60_000)).padStart(2, '0')}m`
}

// 每种工具一个稳定专属色,形成"看颜色即知工具"的记忆点:常见工具走主题
// accent CSS 变量(亮/暗主题都能看清),未知工具按名字哈希取色。
// 旧版用 GitHub dark 浅色 hex,在白底下对比度极差。
const TOOL_COLORS: Record<string, string> = {
  Bash: 'var(--cat-bash)',
  BashOutput: 'var(--cat-bash)',
  Read: 'var(--cat-read)',
  Edit: 'var(--cat-edit)',
  Write: 'var(--cat-write)',
  MultiEdit: 'var(--cat-edit)',
  NotebookEdit: 'var(--cat-edit)',
  apply_patch: 'var(--cat-edit)',
  Grep: 'var(--cat-search)',
  Glob: 'var(--cat-search)',
  Task: 'var(--cat-task)',
  Agent: 'var(--cat-task)',
  WebFetch: 'var(--cat-mcp)',
  WebSearch: 'var(--cat-mcp)',
  TodoWrite: 'var(--accent-sky)',
}

function toolColor(name: string): string {
  const fixed = TOOL_COLORS[name]
  if (fixed) return fixed
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0
  // 中等明度:亮底够深、暗底够亮;同名永远同色。
  return `hsl(${h % 360} 62% 42%)`
}

// 展开只在能看到"摘要之外的内容"时才有意义:所有参数值都已完整出现在
// 摘要里(load_skill 这类单短参数工具)时,不提供展开入口。
function previewRedundant(e: ToolEntry): boolean {
  if (e.preview.length === 0) return true
  return e.preview.every(l => {
    const idx = l.indexOf(': ')
    const val = (idx > 0 ? l.slice(idx + 2) : l).trim()
    return val !== '' && e.summary.includes(val)
  })
}

const statusIcon: Record<string, { icon: string; className: string; titleKey: string }> = {
  ok: { icon: '✓', className: 'text-[var(--accent-green)]', titleKey: 'panel.success' },
  error: { icon: '✗', className: 'text-[var(--error)]', titleKey: 'panel.failed' },
  timeout: { icon: '⏱', className: 'text-[var(--error)]', titleKey: 'panel.timeout' },
  rejected: { icon: '⊘', className: 'text-[var(--warning,#d29922)]', titleKey: 'panel.rejected' },
  '': { icon: '·', className: 'text-[var(--text-muted)]', titleKey: 'panel.noResult' },
}

// 摘要不折行到需要展开才能看:最多 4 行(服务端摘要上限 200 列,面板宽度
// 下最坏 ~5 行,4 行几乎总能放下),牺牲一点密度换"不展开就能看全"。
const summaryClampStyle: React.CSSProperties = {
  display: '-webkit-box',
  WebkitLineClamp: 4,
  WebkitBoxOrient: 'vertical',
  overflow: 'hidden',
  wordBreak: 'break-all',
}

export default function ToolCallPanel({
  positions,
  building,
  pinned = false,
  onPinnedChange,
  onWidthChange,
  filterRequest,
  onJump,
  onClose,
}: Props) {
  const { locale, t } = useI18n()
  const panelRef = useRef<HTMLElement>(null)
  // null = all tools, an empty set = no tools, otherwise only the named tools.
  // The explicit empty state makes the "select none" action distinguishable
  // from the legacy empty-set-as-all behavior.
  const [selectedToolNames, setSelectedToolNames] = useState<Set<string> | null>(null)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const {
    panelWidth,
    wide,
    setLiveWidth,
    commitWidth,
    toggleWide,
    resetWidth,
  } = useNavPanelWidth(NAV_PANEL_STORAGE_KEYS.tool.width, NAV_PANEL_STORAGE_KEYS.tool.legacyWide)

  // Report the rendered width rather than the nominal 420/640px so the
  // terminal search bar also handles the panel's responsive max-width.
  useLayoutEffect(() => {
    const panel = panelRef.current
    if (!panel || !onWidthChange) return
    const reportWidth = () => onWidthChange(panel.getBoundingClientRect().width)
    reportWidth()
    const observer = new ResizeObserver(reportWidth)
    observer.observe(panel)
    return () => observer.disconnect()
  }, [onWidthChange])
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const [query, setQuery] = useState('')

  // Floating overlay: close on outside click unless pinned. Defer attach so the
  // open click does not immediately dismiss the panel.
  useEffect(() => {
    if (pinned) return
    let remove: (() => void) | undefined
    const timer = window.setTimeout(() => {
      const handlePointerDown = (event: PointerEvent) => {
        const target = event.target
        if (!(target instanceof Element)) return
        if (panelRef.current?.contains(target)) return
        onClose()
      }
      document.addEventListener('pointerdown', handlePointerDown)
      remove = () => document.removeEventListener('pointerdown', handlePointerDown)
    }, 0)
    return () => {
      window.clearTimeout(timer)
      remove?.()
    }
  }, [onClose, pinned])

  // 应用来自分析页的筛选请求:只按该工具筛选,并清掉文字过滤避免叠加后空结果。
  useEffect(() => {
    if (!filterRequest) return
    setSelectedToolNames(new Set([filterRequest.name]))
    setQuery('')
  }, [filterRequest?.token])

  const entries = useMemo(
    () => (positions?.positions ?? []).filter(p => p.kind === 'tool').map((p, i) => toEntry(p, i + 1)),
    [positions],
  )

  // 筛选胶囊:按调用次数降序;点击切换,全选/全不选是显式状态。
  const nameCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const e of entries) counts.set(e.name, (counts.get(e.name) ?? 0) + 1)
    return [...counts.entries()].sort((a, b) => b[1] - a[1])
  }, [entries])

  // 工具胶囊与文字过滤叠加生效;文字匹配工具名和参数摘要。
  const q = query.trim().toLowerCase()
  const visible = entries.filter(e =>
    (selectedToolNames === null || selectedToolNames.has(e.name)) &&
    (q === '' || e.name.toLowerCase().includes(q) || e.summary.toLowerCase().includes(q)))
  const filtering = selectedToolNames !== null || q !== ''

  const toggleName = (name: string) => {
    setSelectedToolNames(prev => {
      if (prev === null) return new Set([name])
      const next = new Set(prev)
      if (next.has(name)) next.delete(name)
      else next.add(name)
      return next
    })
  }

  const allToolsSelected = selectedToolNames === null
  const noToolsSelected = selectedToolNames !== null && selectedToolNames.size === 0
  const selectAllTools = () => setSelectedToolNames(null)
  const selectNoTools = () => setSelectedToolNames(new Set())

  const toggleExpanded = (key: string) => {
    setExpanded(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const jump = (e: ToolEntry) => {
    setActiveKey(e.key)
    onJump(e.line, e.logical ?? undefined)
  }

  // 全部展开/收起作用于当前筛选可见且展开有增量内容的条目。
  const expandableKeys = visible.filter(e => !previewRedundant(e)).map(e => e.key)
  const anyExpanded = expandableKeys.some(k => expanded.has(k))
  const toggleAll = () => {
    setExpanded(prev => {
      if (anyExpanded) {
        const next = new Set(prev)
        for (const k of expandableKeys) next.delete(k)
        return next
      }
      return new Set([...prev, ...expandableKeys])
    })
  }

  return (
    <aside
      ref={panelRef}
      data-testid="navigation-panel"
      data-docked={pinned ? 'true' : 'false'}
      className={navPanelContainerClass(pinned)}
      style={{ width: `${panelWidth}px` }}
    >
      <NavigationPanelResizer
        panelRef={panelRef}
        width={panelWidth}
        onWidthChange={setLiveWidth}
        onWidthCommit={commitWidth}
        onResetWidth={resetWidth}
        label={t('panel.resize')}
      />
      <NavigationPanelHeader
        title={t('replay.toolCalls')}
        count={filtering
          ? formatNumber(locale, visible.length) + '/' + formatNumber(locale, entries.length)
          : formatNumber(locale, entries.length)}
        pinned={pinned}
        wide={wide}
        onPinnedChange={onPinnedChange}
        onToggleWide={toggleWide}
        onClose={onClose}
        pinLabel={t('panel.pin')}
        pinnedLabel={t('panel.pinned')}
        pinTitle={t('panel.dockHelp')}
        unpinTitle={t('panel.undockHelp')}
        widenLabel={t('panel.widen')}
        standardLabel={t('panel.standard')}
        widenTitle={t('panel.widen')}
        restoreWidthTitle={t('panel.restoreWidth')}
        closeLabel={t('panel.closeTools')}
        expandAll={expandableKeys.length > 0 ? {
          expanded: anyExpanded,
          onToggle: toggleAll,
          expandLabel: t('panel.expandAll'),
          collapseLabel: t('panel.collapseAll'),
        } : undefined}
      />

      <div className="flex-shrink-0 border-b border-[var(--border-muted)] p-2">
        <input
          value={query}
          onChange={ev => setQuery(ev.target.value)}
          placeholder={t('panel.filterTools')}
          className="h-6 w-full rounded border border-[var(--border-default)] bg-[var(--bg-inset)] px-2 text-meta text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent-blue)] focus:outline-hidden"
          aria-label={t('panel.filterToolsLabel')}
        />
      </div>

      {nameCounts.length > 0 && (
        <div className="flex max-h-[96px] flex-shrink-0 flex-wrap gap-1 overflow-y-auto border-b border-[var(--border-muted)] p-2">
          <NavigationFilterSelectionActions
            allSelected={allToolsSelected}
            noneSelected={noToolsSelected}
            allLabel={t('panel.selectAll')}
            noneLabel={t('panel.selectNone')}
            onSelectAll={selectAllTools}
            onSelectNone={selectNoTools}
          />
          {nameCounts.map(([name, count]) => {
            const color = toolColor(name)
            const isOn = selectedToolNames?.has(name) ?? false
            return (
              <NavigationFilterPill
                key={name}
                active={isOn}
                onClick={() => toggleName(name)}
                accentColor={color}
                className="font-semibold"
                title={name + ' · ' + formatNumber(locale, count) + ' ' + t('panel.calls')}
              >
                {name} {formatNumber(locale, count)}
              </NavigationFilterPill>
            )
          })}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {/* 列标题:与下方行用同一套固定列宽,竖线上下对齐,形成表格感。 */}
        <div className="sticky top-0 z-[1] flex items-stretch border-b border-[var(--border-muted)] bg-[var(--bg-surface)] text-meta text-[var(--text-muted)]">
          <div className="w-5 flex-shrink-0 border-r border-[var(--border-muted)]" />
          <div className="w-8 flex-shrink-0 border-r border-[var(--border-muted)] px-1 py-1 text-right">{t('panel.number')}</div>
          <div className="w-[58px] flex-shrink-0 border-r border-[var(--border-muted)] px-1 py-1 text-center">{t('panel.time')}</div>
          <div className="min-w-0 flex-1 px-1.5 py-1">{t('panel.toolArguments')}</div>
          <div className="flex-shrink-0 px-1.5 py-1">{t('panel.duration')}</div>
        </div>
        {building && (
          <div className="p-3 text-helper text-[var(--text-muted)]">{t('panel.indexing')}</div>
        )}
        {!building && entries.length === 0 && (
          <div className="p-3 text-helper text-[var(--text-muted)]">{t('panel.noTools')}</div>
        )}
        {!building && entries.length > 0 && visible.length === 0 && (
          <div className="p-3 text-helper text-[var(--text-muted)]">{t('panel.noMatchingTools')}</div>
        )}
        {visible.map(e => {
          const st = statusIcon[e.status] ?? statusIcon['']
          const canExpand = !previewRedundant(e)
          const isExpanded = canExpand && expanded.has(e.key)
          const isActive = e.key === activeKey
          const color = toolColor(e.name)
          return (
            <div
              key={e.key}
              className={`border-b border-[var(--border-muted)] ${isActive ? 'bg-[color-mix(in_srgb,var(--accent-blue)_10%,transparent)]' : ''}`}
              style={{ contentVisibility: 'auto', containIntrinsicSize: 'auto 48px', borderLeft: `2px solid ${color}` } as React.CSSProperties}
            >
              <div
                className="flex cursor-pointer items-stretch hover:bg-[var(--bg-surface-hover)]"
                onClick={() => jump(e)}
                title={t('panel.jumpLineTurn', { line: e.line, turn: e.turn })}
              >
                {/* 展开三角列:悬停只高亮这一列的背景,与"点行跳转"区分。 */}
                <div
                  className={`flex w-5 flex-shrink-0 items-start justify-center border-r border-[var(--border-muted)] text-helper text-[var(--text-muted)] ${
                    canExpand
                      ? 'cursor-pointer hover:bg-[color-mix(in_srgb,var(--accent-blue)_22%,transparent)] hover:text-[var(--accent-blue)]'
                      : ''
                  }`}
                  onClick={ev => {
                    if (!canExpand) return
                    ev.stopPropagation()
                    toggleExpanded(e.key)
                  }}
                  title={!canExpand ? t('panel.argumentsShown') : isExpanded ? t('panel.collapseArguments') : t('panel.expandArguments')}
                  role={canExpand ? 'button' : undefined}
                  aria-label={canExpand ? (isExpanded ? t('panel.collapseArguments') : t('panel.expandArguments')) : undefined}
                >
                  <span className="pt-1.5">{canExpand ? (isExpanded ? '▾' : '▸') : ''}</span>
                </div>
                <div className="w-8 flex-shrink-0 border-r border-[var(--border-muted)] px-1 pt-1.5 text-right text-meta tabular-nums text-[var(--text-muted)]">
                  {e.seq}
                </div>
                <div className="w-[58px] flex-shrink-0 border-r border-[var(--border-muted)] px-1 pt-1.5 text-center text-meta tabular-nums text-[var(--text-muted)]">
                  {e.tsMs !== null ? fmtTime(e.tsMs) : ''}
                </div>
                <div className="flex min-w-0 flex-1 items-start gap-1.5 px-1.5 py-1.5">
                  <span className={`w-3 flex-shrink-0 text-center text-helper font-bold ${st.className}`} title={t(st.titleKey)}>
                    {st.icon}
                  </span>
                  <span className="flex-shrink-0 text-nav font-bold tracking-tight" style={{ color }}>{e.name}</span>
                  <span
                    className="min-w-0 flex-1 font-mono text-helper text-[var(--text-secondary)]"
                    style={summaryClampStyle}
                    title={e.summary}
                  >
                    {e.summary}
                  </span>
                </div>
                {e.durationMs !== null && (
                  <div className="flex-shrink-0 whitespace-nowrap px-1.5 pt-1.5 text-meta tabular-nums text-[var(--text-muted)]">
                    {fmtDuration(e.durationMs)}
                  </div>
                )}
              </div>
              {isExpanded && e.preview.length > 0 && (
                <pre className="m-0 max-h-[180px] overflow-y-auto whitespace-pre-wrap break-all border-t border-dashed border-[var(--border-muted)] bg-[var(--bg-inset)] px-3 py-1.5 font-mono text-meta leading-relaxed text-[var(--text-secondary)]">
                  {e.preview.join('\n')}
                </pre>
              )}
            </div>
          )
        })}
      </div>
    </aside>
  )
}
