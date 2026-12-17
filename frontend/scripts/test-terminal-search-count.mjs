import assert from 'node:assert/strict'
import xterm from '@xterm/xterm'
import {
  countTerminalMatches,
  findTerminalMatch,
  matchOffsetsInLine,
  matchSpansInLine,
  selectionTextMatchesQuery,
} from '../src/terminalSearchCount.ts'

const plain = { caseSensitive: false, wholeWord: false, regex: false }

// Plain substring
assert.deepEqual(matchOffsetsInLine('foo bar foo', 'foo', plain), [0, 8])
// Case
assert.deepEqual(matchOffsetsInLine('Foo foo', 'foo', { caseSensitive: true, wholeWord: false, regex: false }), [4])
// Whole word
assert.deepEqual(matchOffsetsInLine('a aa a', 'a', { caseSensitive: false, wholeWord: true, regex: false }), [0, 5])
// Regex
assert.deepEqual(matchOffsetsInLine('a1 a2 b1', 'a\\d', { caseSensitive: false, wholeWord: false, regex: true }), [0, 3])
// Spans include match length
assert.deepEqual(matchSpansInLine('foo bar foo', 'foo', plain), [
  { offset: 0, length: 3 },
  { offset: 8, length: 3 },
])
// Backspace on a long URL must still match the current selection
const url = 'https://github.com/bbsteel/session-insight/pull/13'
assert.equal(selectionTextMatchesQuery(url, url, plain), true)
assert.equal(selectionTextMatchesQuery(url, url.slice(0, -1), plain), true)
assert.equal(selectionTextMatchesQuery(url, 'nope', plain), false)

const terminal = new xterm.Terminal({ cols: 11, rows: 5, allowProposedApi: true })
await new Promise(resolve => terminal.write('中文中文中文14704', resolve))
const searchFromTop = { direction: 'next', startRow: 0, startCol: 0, inclusive: true, wrap: false }
const numberMatch = await findTerminalMatch(terminal, '14704', plain, searchFromTop)
assert.deepEqual(numberMatch, { row: 1, col: 2, length: 5 })
terminal.getSelectionPosition = () => ({ start: { x: 2, y: 1 }, end: { x: 7, y: 1 } })
assert.deepEqual(await countTerminalMatches(terminal, '14704', plain), { index: 0, count: 1, capped: false })
assert.deepEqual(await findTerminalMatch(terminal, '中文1', plain, searchFromTop), {
  row: 0, col: 8, length: 6,
})
terminal.reset()
await new Promise(resolve => terminal.write('hit\r\nhit\r\nhit hit\r\nhit', resolve))
assert.deepEqual(await findTerminalMatch(terminal, 'hit', plain, {
  ...searchFromTop,
  rowRanges: [{ start: 2, end: 2 }],
  occurrence: 1,
}), { row: 2, col: 4, length: 3 })
assert.equal(await findTerminalMatch(terminal, 'hit', plain, {
  ...searchFromTop,
  rowRanges: [{ start: 2, end: 2 }],
  occurrence: 2,
}), null)
terminal.dispose()

console.log('terminal search count unit tests passed')
