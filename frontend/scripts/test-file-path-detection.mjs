import { extractFileUrlMatches, extractPathAt, extractPathMatches, pathAtColumn, pathAtTextOffset } from '/tmp/session-insight-file-path/filePathDetection.js'

let failures = 0
function assertEq(actual, expected, label) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) {
    failures++
    console.error(`FAIL ${label}: got ${a}, want ${e}`)
  } else {
    console.log(`ok   ${label}`)
  }
}

assertEq(extractPathAt('✏ Edit frontend/src/api.ts', 10), { path: 'frontend/src/api.ts', line: null }, 'relative path under cursor')
assertEq(extractPathAt('cat /etc/hosts && ls', 6), { path: '/etc/hosts', line: null }, 'absolute path')
assertEq(extractPathAt('open ~/notes/todo.md now', 8), { path: '~/notes/todo.md', line: null }, 'tilde path')
assertEq(extractPathAt('at internal/db/db.go:164 in schema', 8), { path: 'internal/db/db.go', line: 164 }, 'path:line suffix')
assertEq(extractPathAt('no paths here at all', 5), null, 'no path → null')
assertEq(extractPathAt('see https://example.com/a/b docs', 14), null, 'url is not a file path')
assertEq(extractPathAt('a.go and src/main.go', 0), { path: 'src/main.go', line: null }, 'column misses → first path-like token')
assertEq(extractPathAt('left src/a.ts right src/b.ts', 22), { path: 'src/b.ts', line: null }, 'column picks the second token')
assertEq(extractPathAt('padded  ./scripts/run.sh  tail', null), { path: './scripts/run.sh', line: null }, 'null column → first token')
assertEq(extractPathAt('uv venv --help 2>/dev/null | head -3', null), null, 'shell redirection /dev/null is not a file')
assertEq(extractPathAt('cat /proc/self/status /sys/class/net', null), null, 'pseudo filesystems excluded')
assertEq(extractPathAt('log to /dev/null but edit src/main.go', 30), { path: 'src/main.go', line: null }, 'real path survives next to /dev/null')
assertEq(
  extractPathMatches('Edit frontend/src/api.ts and src/main.go', new Set(['ts', 'go'])),
  [
    { path: 'frontend/src/api.ts', line: null, start: 5, end: 24 },
    { path: 'src/main.go', line: null, start: 29, end: 40 },
  ],
  'path matches retain exact text ranges',
)
const cjkPaths = '前缀 frontend/src/missing.ts 和 frontend/src/existing.ts'
assertEq(
  extractPathMatches(cjkPaths, new Set(['ts'])),
  [
    { path: 'frontend/src/missing.ts', line: null, start: 3, end: 26 },
    { path: 'frontend/src/existing.ts', line: null, start: 29, end: 53 },
  ],
  'CJK prefix keeps independent path ranges',
)
assertEq(
  pathAtTextOffset(cjkPaths, 36, new Set(['ts'])),
  { path: 'frontend/src/existing.ts', line: null },
  'text offset selects the matching path after CJK text',
)

// Windows paths: chrys/opencode sessions recorded on Windows store backslash
// (C:\…) and sometimes forward-slash (C:/…) forms. Both must keep the drive
// letter and recognise backslash separators, otherwise plain rows mentioning
// files get no click affordance.
assertEq(extractPathAt('读取 C:\\Users\\foo\\main.go 完成', 6), { path: 'C:\\Users\\foo\\main.go', line: null }, 'windows backslash path under cursor')
assertEq(extractPathAt('读取 C:/Users/foo/main.go 完成', 6), { path: 'C:/Users/foo/main.go', line: null }, 'windows forward-slash path keeps drive letter')
assertEq(extractPathAt('edit C:\\Users\\foo\\bar.ts:123 done', 6), { path: 'C:\\Users\\foo\\bar.ts', line: 123 }, 'windows backslash path with :line')
assertEq(extractPathAt('cd C:\\Users\\foo && vim a.vue', 4), { path: 'C:\\Users\\foo', line: null }, 'windows drive dir')
assertEq(extractPathAt('cat src\\components\\App.tsx', 5), { path: 'src\\components\\App.tsx', line: null }, 'windows relative backslash path')
assertEq(extractPathAt('share \\\\server\\share\\foo\\bar.go', 7), { path: '\\\\server\\share\\foo\\bar.go', line: null }, 'UNC path')

// pathAtColumn: strict column hit only (used by fold-header dual-action).
const writeHeader = '◆ write (275 行)  /home/deck/projects/session-insight/docs/version-roadmap.md · 3.0s'
const pathStart = writeHeader.indexOf('/home/deck')
assertEq(pathAtColumn(writeHeader, pathStart + 5), { path: '/home/deck/projects/session-insight/docs/version-roadmap.md', line: null }, 'pathAtColumn hits path token')
assertEq(pathAtColumn(writeHeader, 2), null, 'pathAtColumn misses tool name → null (fold keeps click)')
assertEq(pathAtColumn(writeHeader, writeHeader.indexOf('275')), null, 'pathAtColumn misses badge digits → null')

// `file://` links: agents (e.g. Antigravity `agy`) emit Markdown links whose
// destination is a file URL, and the terminal render keeps that destination
// visible as `label (file:///…)`. Such rows must offer the open-file
// affordance, with the whole URL as the clickable token.
function fileUrlMatch(row, url, path, line) {
  const start = row.indexOf(url)
  return { path, line, start, end: start + url.length }
}

const guardUrl = 'file:///home/deck/projects/session-insight/frontend/src/terminalClickGuard.ts'
const panelUrl = 'file:///home/deck/projects/session-insight/frontend/src/components/TerminalPanel.tsx'
const agyRow = `1. 终端划词防误触 (P0.1)：在 terminalClickGuard.ts (${guardUrl}) 与 TerminalPanel.tsx (${panelUrl}) 中区分拖拽选区`
assertEq(
  extractPathMatches(agyRow, null),
  [
    fileUrlMatch(agyRow, guardUrl, '/home/deck/projects/session-insight/frontend/src/terminalClickGuard.ts', null),
    fileUrlMatch(agyRow, panelUrl, '/home/deck/projects/session-insight/frontend/src/components/TerminalPanel.tsx', null),
  ],
  'file:// links become path matches with the full URL range',
)
assertEq(
  pathAtTextOffset(agyRow, agyRow.indexOf(guardUrl) + 12, null),
  { path: '/home/deck/projects/session-insight/frontend/src/terminalClickGuard.ts', line: null },
  'text offset inside a file:// link selects that link',
)
{
  const row = 'see [App.tsx](file:///home/deck/app/frontend/src/App.tsx#L148-L228) for details'
  const url = 'file:///home/deck/app/frontend/src/App.tsx#L148-L228'
  assertEq(
    extractPathMatches(row, null),
    [fileUrlMatch(row, url, '/home/deck/app/frontend/src/App.tsx', 148)],
    'file:// link keeps the start line of an #L148-L228 fragment',
  )
}
{
  const row = 'open file:///home/deck/app/main.go#L42 now'
  assertEq(
    extractPathMatches(row, null),
    [fileUrlMatch(row, 'file:///home/deck/app/main.go#L42', '/home/deck/app/main.go', 42)],
    'file:// link with a single-line fragment',
  )
}
{
  const row = 'report at file:///home/deck/app/out/trace%20file.log.'
  assertEq(
    extractPathMatches(row, null),
    [fileUrlMatch(row, 'file:///home/deck/app/out/trace%20file.log', '/home/deck/app/out/trace file.log', null)],
    'percent-encoded spaces decode and a trailing sentence period is excluded',
  )
}
{
  const row = 'edit file:///home/deck/app/src/main.go:120 please'
  assertEq(
    extractPathMatches(row, null),
    [fileUrlMatch(row, 'file:///home/deck/app/src/main.go:120', '/home/deck/app/src/main.go', 120)],
    'file:// link keeps a :line suffix',
  )
}
{
  const row = 'open file:///C:/Users/foo/main.go now'
  assertEq(
    extractPathMatches(row, null),
    [fileUrlMatch(row, 'file:///C:/Users/foo/main.go', 'C:/Users/foo/main.go', null)],
    'windows drive file URL drops the leading slash',
  )
}
{
  const row = 'open file://localhost/home/deck/app/main.go now'
  assertEq(
    extractPathMatches(row, null),
    [fileUrlMatch(row, 'file://localhost/home/deck/app/main.go', '/home/deck/app/main.go', null)],
    'localhost file URL resolves to the local path',
  )
}
assertEq(
  extractPathMatches('share file://server/share/foo/bar.go here', null),
  [],
  'remote file URL host is not a local file',
)
{
  const row = 'see https://example.com/a/b.ts and file:///home/deck/app/main.go'
  assertEq(
    extractPathMatches(row, null),
    [fileUrlMatch(row, 'file:///home/deck/app/main.go', '/home/deck/app/main.go', null)],
    'http(s) URLs stay excluded while a file:// link on the same row matches',
  )
}
{
  const row = 'src/main.go and file:///home/deck/app/main.go'
  assertEq(
    extractPathMatches(row, new Set(['go'])),
    [
      { path: 'src/main.go', line: null, start: 0, end: 11 },
      fileUrlMatch(row, 'file:///home/deck/app/main.go', '/home/deck/app/main.go', null),
    ],
    'plain tokens and file:// links coexist in text order',
  )
}
assertEq(
  extractPathMatches('open file:///home/deck/app/notes.png now', new Set(['ts'])),
  [fileUrlMatch('open file:///home/deck/app/notes.png now', 'file:///home/deck/app/notes.png', '/home/deck/app/notes.png', null)],
  'explicit file:// link is not filtered by the extension allowlist',
)
assertEq(
  extractFileUrlMatches('no links here'),
  [],
  'extractFileUrlMatches returns nothing without file:// tokens',
)

if (failures > 0) {
  console.error(`${failures} failure(s)`)
  process.exit(1)
}
console.log('all file-path-detection tests passed')
