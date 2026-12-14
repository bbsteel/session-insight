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

console.log('font prefs tests passed')
