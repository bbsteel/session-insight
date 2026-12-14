// Pure font-size preference helpers (kept React/DOM-free for Node unit tests).

export const DEFAULT_UI_FONT = 'Inter'
export const DEFAULT_TERMINAL_FONT = 'JetBrains Mono'

export const MIN_UI_FONT_SIZE = 10
export const MAX_UI_FONT_SIZE = 20
export const DEFAULT_UI_FONT_SIZE = 13

export const MIN_TERMINAL_FONT_SIZE = 10
export const MAX_TERMINAL_FONT_SIZE = 20
export const DEFAULT_TERMINAL_FONT_SIZE = 13

export const UI_FONT_KEY = 'si-ui-font'
export const TERMINAL_FONT_KEY = 'si-terminal-font'
export const UI_FONT_SIZE_KEY = 'si-ui-font-size'
export const TERMINAL_FONT_SIZE_KEY = 'si-terminal-font-size'

const FONT_STORAGE_KEYS = new Set([
  UI_FONT_KEY,
  TERMINAL_FONT_KEY,
  UI_FONT_SIZE_KEY,
  TERMINAL_FONT_SIZE_KEY,
])

const LEGACY_UI_FONT_SIZE_MAP: Record<string, number> = {
  small: 12,
  medium: 13,
  large: 14,
}

export function clampFontSize(size: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(size)) return fallback
  return Math.min(max, Math.max(min, Math.round(size)))
}

export function clampUIFontSize(size: number): number {
  return clampFontSize(size, MIN_UI_FONT_SIZE, MAX_UI_FONT_SIZE, DEFAULT_UI_FONT_SIZE)
}

export function clampTerminalFontSize(size: number): number {
  return clampFontSize(size, MIN_TERMINAL_FONT_SIZE, MAX_TERMINAL_FONT_SIZE, DEFAULT_TERMINAL_FONT_SIZE)
}

export function parseUIFontSize(raw: string | null | undefined): number {
  if (raw == null) return DEFAULT_UI_FONT_SIZE
  const trimmed = raw.trim()
  if (!trimmed) return DEFAULT_UI_FONT_SIZE
  if (trimmed in LEGACY_UI_FONT_SIZE_MAP) {
    return LEGACY_UI_FONT_SIZE_MAP[trimmed]
  }
  return clampUIFontSize(Number(trimmed))
}

export function parseTerminalFontSize(raw: string | null | undefined): number {
  if (raw == null) return DEFAULT_TERMINAL_FONT_SIZE
  const trimmed = raw.trim()
  if (!trimmed) return DEFAULT_TERMINAL_FONT_SIZE
  return clampTerminalFontSize(Number(trimmed))
}

export function stepFontSize(current: number, delta: number, min: number, max: number): number {
  return clampFontSize(current + delta, min, max, min)
}

export function uiFontSizeToScale(size: number): string {
  const clamped = clampUIFontSize(size)
  if (clamped === DEFAULT_UI_FONT_SIZE) return '1'
  return String(Number((clamped / DEFAULT_UI_FONT_SIZE).toFixed(4)))
}

export function isFontStorageKey(key: string | null): boolean {
  return key === null || FONT_STORAGE_KEYS.has(key)
}

export interface FontStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export interface FontPrefStore {
  getUIFont(): string
  getTerminalFont(): string
  getUIFontSize(): number
  getTerminalFontSize(): number
  setUIFont(font: string): string
  setTerminalFont(font: string): string
  setUIFontSize(size: number): number
  setTerminalFontSize(size: number): number
  handleStorageKey(key: string | null): boolean
}

/**
 * Storage-backed font preference store with in-memory fallback overrides.
 * When persistence fails (e.g. quota exceeded or private browsing), the
 * attempted value stays effective in memory so React state, xterm, and CSS
 * variables remain consistent. Successful writes clear the override so
 * localStorage stays authoritative across tabs; incoming storage events clear
 * the affected override(s) so updates from other tabs take effect immediately.
 */
export function createFontPrefStore(getStorage: () => FontStorageLike | undefined): FontPrefStore {
  const memoryOverrides = new Map<string, string>()

  const readRaw = (key: string): string | null => {
    if (memoryOverrides.has(key)) {
      return memoryOverrides.get(key) ?? null
    }
    try {
      return getStorage()?.getItem(key) ?? null
    } catch {
      return null
    }
  }

  const writeRaw = (key: string, value: string): void => {
    try {
      const storage = getStorage()
      if (!storage) {
        memoryOverrides.set(key, value)
        return
      }
      storage.setItem(key, value)
      memoryOverrides.delete(key)
    } catch {
      memoryOverrides.set(key, value)
    }
  }

  return {
    getUIFont(): string {
      return readRaw(UI_FONT_KEY) || DEFAULT_UI_FONT
    },
    getTerminalFont(): string {
      return readRaw(TERMINAL_FONT_KEY) || DEFAULT_TERMINAL_FONT
    },
    getUIFontSize(): number {
      return parseUIFontSize(readRaw(UI_FONT_SIZE_KEY))
    },
    getTerminalFontSize(): number {
      return parseTerminalFontSize(readRaw(TERMINAL_FONT_SIZE_KEY))
    },
    setUIFont(font: string): string {
      writeRaw(UI_FONT_KEY, font)
      return font || DEFAULT_UI_FONT
    },
    setTerminalFont(font: string): string {
      writeRaw(TERMINAL_FONT_KEY, font)
      return font || DEFAULT_TERMINAL_FONT
    },
    setUIFontSize(size: number): number {
      const clamped = clampUIFontSize(size)
      writeRaw(UI_FONT_SIZE_KEY, String(clamped))
      return clamped
    },
    setTerminalFontSize(size: number): number {
      const clamped = clampTerminalFontSize(size)
      writeRaw(TERMINAL_FONT_SIZE_KEY, String(clamped))
      return clamped
    },
    handleStorageKey(key: string | null): boolean {
      if (!isFontStorageKey(key)) return false
      if (key === null) {
        memoryOverrides.clear()
      } else {
        memoryOverrides.delete(key)
      }
      return true
    },
  }
}
