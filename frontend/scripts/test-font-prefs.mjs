import assert from 'node:assert/strict'
import {
  DEFAULT_TERMINAL_FONT_SIZE,
  DEFAULT_UI_FONT_SIZE,
  MAX_TERMINAL_FONT_SIZE,
  MAX_UI_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  MIN_UI_FONT_SIZE,
  TERMINAL_FONT_SIZE_KEY,
  UI_FONT_SIZE_KEY,
  clampTerminalFontSize,
  clampUIFontSize,
  createFontPrefStore,
  isFontStorageKey,
  parseTerminalFontSize,
  parseUIFontSize,
  stepFontSize,
  uiFontSizeToScale,
} from '../.runtime/font-prefs-test/fontPrefsCore.js'

// Legacy UI preset migration
assert.equal(parseUIFontSize('small'), 12)
assert.equal(parseUIFontSize('medium'), 13)
assert.equal(parseUIFontSize('large'), 14)

// Numeric UI size parsing, rounding, clamping, and fallback
assert.equal(parseUIFontSize('16'), 16)
assert.equal(parseUIFontSize(' 18.4 '), 18)
assert.equal(parseUIFontSize('4'), MIN_UI_FONT_SIZE)
assert.equal(parseUIFontSize('42'), MAX_UI_FONT_SIZE)
assert.equal(parseUIFontSize(''), DEFAULT_UI_FONT_SIZE)
assert.equal(parseUIFontSize(null), DEFAULT_UI_FONT_SIZE)
assert.equal(parseUIFontSize('invalid'), DEFAULT_UI_FONT_SIZE)

// Terminal size parsing and clamping
assert.equal(parseTerminalFontSize('15'), 15)
assert.equal(parseTerminalFontSize('8'), MIN_TERMINAL_FONT_SIZE)
assert.equal(parseTerminalFontSize('25'), MAX_TERMINAL_FONT_SIZE)
assert.equal(parseTerminalFontSize(null), DEFAULT_TERMINAL_FONT_SIZE)
assert.equal(parseTerminalFontSize('NaN'), DEFAULT_TERMINAL_FONT_SIZE)

// Direct clamp guards
assert.equal(clampUIFontSize(Number.NaN), DEFAULT_UI_FONT_SIZE)
assert.equal(clampTerminalFontSize(Number.POSITIVE_INFINITY), DEFAULT_TERMINAL_FONT_SIZE)

// Stepper +/- boundaries
assert.equal(stepFontSize(13, 1, MIN_UI_FONT_SIZE, MAX_UI_FONT_SIZE), 14)
assert.equal(stepFontSize(13, -1, MIN_UI_FONT_SIZE, MAX_UI_FONT_SIZE), 12)
assert.equal(stepFontSize(MIN_UI_FONT_SIZE, -1, MIN_UI_FONT_SIZE, MAX_UI_FONT_SIZE), MIN_UI_FONT_SIZE)
assert.equal(stepFontSize(MAX_UI_FONT_SIZE, 1, MIN_UI_FONT_SIZE, MAX_UI_FONT_SIZE), MAX_UI_FONT_SIZE)

// CSS scale calculation
assert.equal(uiFontSizeToScale(13), '1')
assert.equal(uiFontSizeToScale(12), '0.9231')
assert.equal(uiFontSizeToScale(14), '1.0769')
assert.equal(uiFontSizeToScale(20), '1.5385')
assert.equal(uiFontSizeToScale(10), '0.7692')
assert.equal(uiFontSizeToScale(99), uiFontSizeToScale(MAX_UI_FONT_SIZE))

// Cross-tab storage key filter
assert.equal(isFontStorageKey(UI_FONT_SIZE_KEY), true)
assert.equal(isFontStorageKey(TERMINAL_FONT_SIZE_KEY), true)
assert.equal(isFontStorageKey(null), true, 'localStorage.clear() emits key=null')
assert.equal(isFontStorageKey('si-theme'), false)

// Storage-failure in-memory fallback and cross-tab sync consistency
const backing = new Map([[TERMINAL_FONT_SIZE_KEY, '13'], [UI_FONT_SIZE_KEY, '13']])
let failWrites = true
const fakeStorage = {
  getItem: (k) => backing.get(k) ?? null,
  setItem: (k, v) => {
    if (failWrites) throw new Error('QuotaExceededError')
    backing.set(k, v)
  },
}
const store = createFontPrefStore(() => fakeStorage)

assert.equal(store.getTerminalFontSize(), 13)
assert.equal(store.setTerminalFontSize(20), 20)
assert.equal(store.getTerminalFontSize(), 20, 'failed setItem must keep attempted size consistent in memory')
assert.equal(backing.get(TERMINAL_FONT_SIZE_KEY), '13', 'backing storage was not mutated when setItem threw')

assert.equal(store.setUIFontSize(16), 16)
assert.equal(store.getUIFontSize(), 16, 'failed setItem must keep UI font size consistent in memory')

// Incoming storage event from another tab supersedes the local in-memory override
backing.set(TERMINAL_FONT_SIZE_KEY, '15')
assert.equal(store.handleStorageKey(TERMINAL_FONT_SIZE_KEY), true)
assert.equal(store.getTerminalFontSize(), 15, 'cross-tab storage event clears local override')
assert.equal(store.getUIFontSize(), 16, 'unrelated key storage event preserves other overrides')

// Successful write clears override and updates storage
failWrites = false
assert.equal(store.setUIFontSize(18), 18)
assert.equal(backing.get(UI_FONT_SIZE_KEY), '18')
assert.equal(store.getUIFontSize(), 18)

// Storage clear (key === null) resets all in-memory overrides
failWrites = true
store.setTerminalFontSize(19)
assert.equal(store.getTerminalFontSize(), 19)
backing.clear()
assert.equal(store.handleStorageKey(null), true)
assert.equal(store.getTerminalFontSize(), DEFAULT_TERMINAL_FONT_SIZE)

console.log('font prefs tests passed')
