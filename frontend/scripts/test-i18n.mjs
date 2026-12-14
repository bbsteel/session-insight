import assert from 'node:assert/strict'
import { formatNumber, messages, systemLocale, translate } from '../.runtime/i18n-test/i18n.js'
import { localize, registerRuntimeTranslator } from '../.runtime/i18n-test/i18nRuntime.js'

assert.equal(systemLocale('zh-TW'), 'zh-CN')
assert.equal(systemLocale('en-GB'), 'en')
assert.equal(translate('zh-CN', 'common.search'), '搜索')
assert.equal(translate('zh-CN', 'app.openSessions'), '打开会话列表')
assert.equal(translate('en', 'app.openSessionsTitle', { shortcut: 'Ctrl+B' }), 'Open session list (Ctrl+B)')
assert.equal(translate('zh-CN', 'app.openSessionsTitle', { shortcut: 'Ctrl+B' }), '打开会话列表（Ctrl+B）')
assert.equal(translate('en', 'sidebar.hideTitle', { shortcut: 'Ctrl+B' }), 'Hide session list (Ctrl+B)')
assert.equal(translate('zh-CN', 'sidebar.hideTitle', { shortcut: 'Ctrl+B' }), '隐藏会话列表（Ctrl+B）')
assert.equal(translate('en', 'replay.shortcutSidebar'), 'Show/hide session list')
assert.equal(translate('zh-CN', 'replay.shortcutSidebar'), '显示/隐藏会话列表')
assert.equal(translate('zh-CN', 'missing.key'), 'missing.key')
assert.equal(translate('zh-CN', 'settings.language'), '语言')
assert.equal(translate('en', 'settings.uiFontSize'), 'Interface font size')
assert.equal(translate('zh-CN', 'settings.uiFontSize'), '界面字号')
assert.equal(translate('en', 'settings.increaseTerminalFontSize'), 'Increase terminal font size')
assert.equal(translate('zh-CN', 'settings.increaseTerminalFontSize'), '增大终端字号')
assert.equal(translate('en', 'settings.languageEnglishShort'), 'EN')
assert.equal(translate('en', 'settings.languageChineseShort'), '中文')
assert.equal(translate('en', 'panel.filterMessages'), 'Filter message content…')
assert.equal(translate('en', 'panel.filterTools'), 'Filter: tool name / arguments…')
assert.equal(translate('en', 'bookmark.noteTitle'), 'Bookmark note')
assert.equal(translate('en', 'bookmark.noteWithValue', { note: 'Useful context' }), 'Bookmark note: Useful context')
assert.equal(translate('zh-CN', 'bookmark.noteTitle'), '收藏备注')
assert.equal(translate('en', 'sidebar.bookmarksOnly', { count: 2 }), 'Show bookmarked sessions only (2)')
assert.equal(translate('zh-CN', 'sidebar.bookmarksOnly', { count: 2 }), '只看收藏（2）')
assert.equal(
  translate('en', 'git.host.enableTitle', { provider: 'GitHub' }),
  'Allow SessionInsight to contact GitHub?',
)
assert.equal(
  translate('zh-CN', 'git.host.enableTitle', { provider: 'GitHub' }),
  '允许 SessionInsight 向 GitHub 发请求？',
)
assert.equal(
  translate('en', 'git.host.enableHelp', { provider: 'GitLab' }).includes('GitLab'),
  true,
)
assert.equal(
  translate('zh-CN', 'git.host.enableHelp', { provider: 'GitLab' }).includes('GitLab'),
  true,
)
assert.equal(
  translate('en', 'replay.openLink', { url: 'https://www.kimi.com/code/#pricing' }),
  'Open link in new tab\nhttps://www.kimi.com/code/#pricing',
)
assert.equal(
  translate('zh-CN', 'replay.openLink', { url: 'https://www.kimi.com/code/#pricing' }),
  '在新 Tab 打开链接\nhttps://www.kimi.com/code/#pricing',
)
assert.equal(formatNumber('en', 12345), '12,345')
const releaseEnglish = registerRuntimeTranslator((key, vars) => translate('en', key, vars))
assert.equal(localize('settings.language'), 'Language')
const releaseChinese = registerRuntimeTranslator((key, vars) => translate('zh-CN', key, vars))
releaseEnglish()
assert.equal(localize('settings.language'), '语言', 'an older provider cannot clear the active registration')
releaseChinese()
assert.equal(localize('settings.language'), 'settings.language', 'the active provider owns cleanup')
for (const key of Object.keys(messages.en)) assert.ok(key in messages['zh-CN'], `zh-CN missing ${key}`)
for (const key of Object.keys(messages['zh-CN'])) assert.ok(key in messages.en, `en missing ${key}`)
console.log('i18n resource alignment and fallback passed')
