// Extracting a file path candidate from a terminal row for the context menu.
// Pure text heuristics only — existence is verified server-side (resolve-file)
// before the menu offers to open anything.

export interface PathCandidate {
  path: string
  /** 1-based line from a `path:123` suffix, if present. */
  line: number | null
}

export interface PathMatch extends PathCandidate {
  /** Half-open JavaScript string range occupied by the path token. */
  start: number
  end: number
}

// Tokens containing at least one path separator — `/` (Unix) or `\` and `/`
// (Windows) — optionally `~`/`./`/`../` prefixed, with an optional `:line`
// suffix. Windows drive-absolute (`C:\…`, `C:/…`) and UNC (`\\server\share\…`)
// forms get dedicated branches so the drive letter is preserved (the generic
// branch would otherwise match a lone `C` and bail at the drive colon) and
// backslash separators are recognised — without this, chrys/opencode sessions
// recorded on Windows render file paths that the row-affordance matcher never
// recognises, so plain rows mentioning files aren't clickable. Trailing
// punctuation that commonly wraps paths in prose (quotes, brackets, commas) is
// excluded from the character classes.
const PATH_TOKEN = /(?:[A-Za-z]:[\\/][\w@+.-]+(?:[\\/][\w@+.-]+)*|\\\\[\w@+.-]+(?:[\\/][\w@+.-]+)+|(?:~|\.{1,2})?[\\/]?[\w@+.-]+(?:[\\/][\w@+.-]+)+)(?::\d+)?/g

// Pseudo-filesystem paths (shell redirections like 2>/dev/null, /proc/…)
// are never files the user wants to open.
const PSEUDO_FS = /^\/(dev|proc|sys)(\/|$)/

function isUrlContext(text: string, start: number): boolean {
  return /[a-zA-Z][\w+-]*:\/\/?$/.test(text.slice(Math.max(0, start - 12), start))
}

function parseToken(token: string): PathCandidate {
  const m = token.match(/^(.*?):(\d+)$/)
  if (m) return { path: m[1], line: parseInt(m[2], 10) }
  return { path: token, line: null }
}

// `file://` URLs are explicit file references rather than heuristic guesses.
// Agents that link files as Markdown destinations — Antigravity (`agy`) writes
// `[App.tsx](file:///home/me/project/frontend/src/App.tsx#L148-L228)` — reach
// the terminal render as `label (file:///…)` because a terminal cannot attach
// an href to the label. The plain-token branch above deliberately ignores
// paths inside URLs, so without a dedicated branch such a row offers no
// open-file affordance at all.
const FILE_URL_SCHEME = /file:\/\//gi

// RFC 3986 unreserved + reserved characters that belong in a URL. Brackets,
// quotes, and angle brackets stay delimiters — terminal prose uses them as
// wrappers. Parentheses are tracked separately so a_(b) stays intact.
const ALLOWED_URL_ASCII = /[A-Za-z0-9\-._~:/?#@!$&*+,;=%]/
const UNICODE_LETTER_OR_NUMBER = /[\p{L}\p{N}]/u

function isAllowedUrlChar(ch: string): boolean {
  if (ALLOWED_URL_ASCII.test(ch)) return true
  // IRIs may include letters/numbers outside ASCII (Wikipedia paths, etc.).
  // Unicode punctuation such as fullwidth （） must stop the match.
  return ch > '\u007f' && UNICODE_LETTER_OR_NUMBER.test(ch)
}

interface UrlToken {
  value: string
  start: number
  end: number
}

/** Every `file://…` token in the text with its exact range. */
function fileUrlTokens(lineText: string): UrlToken[] {
  const tokens: UrlToken[] = []
  FILE_URL_SCHEME.lastIndex = 0
  for (let schemeMatch = FILE_URL_SCHEME.exec(lineText); schemeMatch; schemeMatch = FILE_URL_SCHEME.exec(lineText)) {
    const start = schemeMatch.index
    let end = start + schemeMatch[0].length
    let parenDepth = 0
    for (; end < lineText.length; end++) {
      const ch = lineText[end]
      if (ch === '(') {
        parenDepth++
        continue
      }
      if (ch === ')') {
        if (parenDepth === 0) break
        parenDepth--
        continue
      }
      if (!isAllowedUrlChar(ch)) break
    }
    // Sentence delimiters are commonly attached to a URL in prose.
    const value = lineText.slice(start, end).replace(/[.,;:]+$/, '')
    if (value.length > schemeMatch[0].length) {
      tokens.push({ value, start, end: start + value.length })
    }
    FILE_URL_SCHEME.lastIndex = Math.max(end, start + 1)
  }
  FILE_URL_SCHEME.lastIndex = 0
  return tokens
}

/** 1-based line from a `#L148` / `#L148-L228` fragment, else null. */
function lineFromFragment(fragment: string): number | null {
  const m = /^#L(\d+)/i.exec(fragment)
  return m ? parseInt(m[1], 10) : null
}

/**
 * Local file path behind a `file://` URL, or null when the URL is not a local
 * file reference. Remote hosts (`file://server/share/x`) are rejected: the
 * resolve-file endpoint can only verify local paths.
 */
function fileUrlCandidate(value: string): PathCandidate | null {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'file:') return null
  if (url.hostname !== '' && url.hostname.toLowerCase() !== 'localhost') return null
  let decodedPath: string
  try {
    decodedPath = decodeURIComponent(url.pathname)
  } catch {
    decodedPath = url.pathname
  }
  // Windows drive URLs parse as `/C:/dir/file`; drop the leading slash.
  if (/^\/[A-Za-z]:[\\/]/.test(decodedPath)) decodedPath = decodedPath.slice(1)
  if (decodedPath === '' || decodedPath === '/') return null
  const parsed = parseToken(decodedPath)
  return { path: parsed.path, line: lineFromFragment(url.hash) ?? parsed.line }
}

/**
 * Every `file://` URL in the text that names a local file, as path matches.
 *
 * The extension allowlist is intentionally not applied: it exists to filter
 * false positives from heuristic token scanning, while an explicit link is a
 * deliberate file reference. Existence is still verified server-side before
 * any open-file affordance appears.
 */
export function extractFileUrlMatches(lineText: string): PathMatch[] {
  const matches: PathMatch[] = []
  for (const token of fileUrlTokens(lineText)) {
    const candidate = fileUrlCandidate(token.value)
    if (!candidate) continue
    matches.push({ ...candidate, start: token.start, end: token.end })
  }
  return matches
}

// Default "session-relevant file" extensions for the open-file affordance.
// Entries without a dot double as exact basename matches (makefile, dockerfile).
export const DEFAULT_FILE_OPEN_EXTS = [
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'go', 'py', 'rs', 'java', 'kt', 'rb', 'php',
  'c', 'h', 'cpp', 'cc', 'hpp', 'cs', 'swift', 'css', 'scss', 'less', 'html', 'htm',
  'xml', 'vue', 'svelte', 'json', 'yaml', 'yml', 'toml', 'ini', 'conf', 'md', 'markdown',
  'sh', 'bash', 'zsh', 'fish', 'sql', 'txt', 'log', 'csv', 'proto', 'graphql', 'gradle',
  'properties', 'env', 'makefile', 'dockerfile',
]

/** Parses the settings value: '' → default list, '*' → no restriction (null). */
export function parseExtList(raw: string): Set<string> | null {
  const s = raw.trim()
  if (!s) return new Set(DEFAULT_FILE_OPEN_EXTS)
  if (s === '*') return null
  return new Set(s.split(/[,\s]+/).map(x => x.replace(/^\./, '').toLowerCase()).filter(Boolean))
}

function candidateAllowed(path: string, exts: Set<string> | null): boolean {
  if (!exts) return true
  // Split on both separators so Windows paths (`C:\Users\foo\bar.ts`) yield the
  // basename rather than the whole string.
  const base = (path.split(/[\\/]/).pop() ?? '').toLowerCase()
  const dot = base.lastIndexOf('.')
  return dot > 0 ? exts.has(base.slice(dot + 1)) : exts.has(base)
}

/**
 * All path-like tokens in the row that pass the extension allowlist, ordered
 * with the token under `textOffset` first (when it hits one). Empty when
 * nothing qualifies — no affordance for such rows.
 */
export function extractPathsAt(lineText: string, textOffset: number | null, exts: Set<string> | null): PathCandidate[] {
  const matches = extractPathMatches(lineText, exts)
  if (textOffset !== null) {
    const hit = matches.findIndex(match => textOffset >= match.start && textOffset < match.end)
    if (hit > 0) {
      const [hitMatch] = matches.splice(hit, 1)
      matches.unshift(hitMatch)
    }
  }
  return matches.map(({ path, line }) => ({ path, line }))
}

/**
 * Returns path tokens together with their text ranges: explicit `file://`
 * links plus allowlisted plain path tokens, in text order. Plain tokens that
 * overlap a `file://` link are dropped so one reference yields one match.
 */
export function extractPathMatches(lineText: string, exts: Set<string> | null): PathMatch[] {
  const fileUrlMatches = extractFileUrlMatches(lineText)
  const matches: PathMatch[] = [...fileUrlMatches]
  PATH_TOKEN.lastIndex = 0
  for (let m = PATH_TOKEN.exec(lineText); m; m = PATH_TOKEN.exec(lineText)) {
    const tokenEnd = m.index + m[0].length
    if (fileUrlMatches.some(urlMatch => m.index < urlMatch.end && tokenEnd > urlMatch.start)) continue
    if (isUrlContext(lineText, m.index)) continue
    if (PSEUDO_FS.test(m[0])) continue
    const candidate = parseToken(m[0])
    if (!candidateAllowed(candidate.path, exts)) continue
    matches.push({
      ...candidate,
      start: m.index,
      end: tokenEnd,
    })
  }
  return matches.sort((first, second) => first.start - second.start)
}

/**
 * Returns the path-like token spanning `textOffset` in `lineText`, falling
 * back to the first path-like token when the click missed every token (or the
 * offset is unknown). null when the row contains nothing path-like.
 */
export function extractPathAt(lineText: string, textOffset: number | null, exts: Set<string> | null = null): PathCandidate | null {
  return extractPathsAt(lineText, textOffset, exts)[0] ?? null
}

/**
 * Path token that strictly spans `textOffset` (no fallback to "first on row").
 * Used when a fold header also owns the click: only a hit on the path itself
 * should open the file; the rest of the row toggles the fold.
 *
 * `textOffset` is a JavaScript string index. Callers that start with an xterm
 * cell column must convert it through the xterm buffer line first.
 */
export function pathAtTextOffset(lineText: string, textOffset: number, exts: Set<string> | null = null): PathCandidate | null {
  const SLACK = 2
  for (const match of extractPathMatches(lineText, exts)) {
    if (textOffset >= match.start - SLACK && textOffset < match.end + SLACK) {
      return { path: match.path, line: match.line }
    }
  }
  return null
}

/** @deprecated Use pathAtTextOffset; the argument is a JavaScript text offset. */
export function pathAtColumn(lineText: string, textOffset: number, exts: Set<string> | null = null): PathCandidate | null {
  return pathAtTextOffset(lineText, textOffset, exts)
}
