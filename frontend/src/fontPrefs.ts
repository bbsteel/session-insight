import { useEffect, useState } from 'react'
import {
  DEFAULT_TERMINAL_FONT,
  DEFAULT_TERMINAL_FONT_SIZE,
  DEFAULT_UI_FONT,
  DEFAULT_UI_FONT_SIZE,
  MAX_TERMINAL_FONT_SIZE,
  MAX_UI_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  MIN_UI_FONT_SIZE,
  clampTerminalFontSize,
  clampUIFontSize,
  createFontPrefStore,
  parseTerminalFontSize,
  parseUIFontSize,
  stepFontSize,
  uiFontSizeToScale,
} from './fontPrefsCore'

export {
  DEFAULT_TERMINAL_FONT,
  DEFAULT_TERMINAL_FONT_SIZE,
  DEFAULT_UI_FONT,
  DEFAULT_UI_FONT_SIZE,
  MAX_TERMINAL_FONT_SIZE,
  MAX_UI_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  MIN_UI_FONT_SIZE,
  clampTerminalFontSize,
  clampUIFontSize,
  parseTerminalFontSize,
  parseUIFontSize,
  stepFontSize,
  uiFontSizeToScale,
}

// Local font preference storage and runtime application.
// UI font and terminal font are independent: the UI font may be any installed
// font, while the terminal font must be monospaced (enforced by the picker).
//
// Both UI body font size and terminal font size are per-pixel values between
// 10 and 20 (default 13px). UI font size scales the whole UI text hierarchy
// proportionally via --ui-font-scale, while terminal font size applies to
// session replay (xterm) and code/diff views via --terminal-font-size.

const FONT_CHANGE_EVENT = 'si-fonts-changed'
let storageSyncInstalled = false

const prefStore = createFontPrefStore(() => (typeof localStorage === 'undefined' ? undefined : localStorage))

export function getUIFont(): string {
  return prefStore.getUIFont()
}

export function getTerminalFont(): string {
  return prefStore.getTerminalFont()
}

export function getUIFontSize(): number {
  return prefStore.getUIFontSize()
}

export function getTerminalFontSize(): number {
  return prefStore.getTerminalFontSize()
}

function setCssVariable(name: string, value: string) {
  if (typeof document === 'undefined') return
  document.documentElement.style.setProperty(name, value)
}

function quoteFontName(name: string): string {
  // CSS font-family values must be quoted if they contain spaces or special
  // characters. By always quoting we keep the CSS variable safe for any
  // installed font family name.
  const escaped = name.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  return `"${escaped}"`
}

export function applyUIFont(font: string) {
  setCssVariable('--font-sans-first', quoteFontName(font))
}

export function applyTerminalFont(font: string) {
  setCssVariable('--font-mono-first', quoteFontName(font))
}

export function applyUIFontSize(size: number) {
  setCssVariable('--ui-font-scale', uiFontSizeToScale(size))
}

export function applyTerminalFontSize(size: number) {
  setCssVariable('--terminal-font-size', `${clampTerminalFontSize(size)}px`)
}

function applyAllFontsFromStorage() {
  applyUIFont(getUIFont())
  applyTerminalFont(getTerminalFont())
  applyUIFontSize(getUIFontSize())
  applyTerminalFontSize(getTerminalFontSize())
}

function ensureStorageSync() {
  if (storageSyncInstalled || typeof window === 'undefined') return
  storageSyncInstalled = true
  window.addEventListener('storage', (event: StorageEvent) => {
    if (!prefStore.handleStorageKey(event.key)) return
    applyAllFontsFromStorage()
    window.dispatchEvent(new Event(FONT_CHANGE_EVENT))
  })
}

export function setUIFont(font: string) {
  const effective = prefStore.setUIFont(font)
  applyUIFont(effective)
  window.dispatchEvent(new Event(FONT_CHANGE_EVENT))
}

export function setTerminalFont(font: string) {
  const effective = prefStore.setTerminalFont(font)
  applyTerminalFont(effective)
  window.dispatchEvent(new Event(FONT_CHANGE_EVENT))
}

export function setUIFontSize(size: number) {
  const effective = prefStore.setUIFontSize(size)
  applyUIFontSize(effective)
  window.dispatchEvent(new Event(FONT_CHANGE_EVENT))
}

export function setTerminalFontSize(size: number) {
  const effective = prefStore.setTerminalFontSize(size)
  applyTerminalFontSize(effective)
  window.dispatchEvent(new Event(FONT_CHANGE_EVENT))
}

export function initFonts(): void {
  applyAllFontsFromStorage()
  ensureStorageSync()
}

export function onFontChange(handler: () => void): () => void {
  ensureStorageSync()
  window.addEventListener(FONT_CHANGE_EVENT, handler)
  return () => window.removeEventListener(FONT_CHANGE_EVENT, handler)
}

export function useTerminalFont(): string {
  const [font, setFont] = useState(getTerminalFont)
  useEffect(() => {
    return onFontChange(() => setFont(getTerminalFont()))
  }, [])
  return font
}

export function useTerminalFontSize(): number {
  const [size, setSize] = useState(getTerminalFontSize)
  useEffect(() => {
    return onFontChange(() => setSize(getTerminalFontSize()))
  }, [])
  return size
}

export function useUIFontSize(): number {
  const [size, setSize] = useState(getUIFontSize)
  useEffect(() => {
    return onFontChange(() => setSize(getUIFontSize()))
  }, [])
  return size
}

export function getTerminalFontStack(first: string): string {
  const escaped = first.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  return `"${escaped}", "JetBrains Mono", "Consolas", "Menlo", "SF Mono", "Fira Code", monospace`
}

export function getUIFontStack(first: string): string {
  const escaped = first.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  return `"${escaped}", "Inter", system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", sans-serif`
}
