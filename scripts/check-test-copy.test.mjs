import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  checkAgainstBase,
  compare,
  grownEntries,
  isTestFile,
  literalsInLine,
  matchMessage,
  PREFIX_MIN,
  run,
  scanText,
  unlistedNewExemptions,
} from './check-test-copy.mjs'

const messages = new Map([
  ['Switch workspace, current: {name}', 'app_shell_change_workspace'],
  ['Internal note (not shown to the author; optional)', 'studio_admin_remove_note'],
  ['Cancel', 'common_cancel'],
  ['image', 'media_kind_image'],
  ['关闭', 'common_close'],
  ['张', 'chat_ui_unit_image'],
  ['Internal note.', 'studio_admin_note_short'],
  ['@reviewcopy/ui 组件预览：所有页面状态与业务组件', 'ui_preview_intro'],
])
const hit = (text, exact = true) => matchMessage({ text, exact }, messages)

test('完全相同的文案报出文案键；中文同样适用', () => {
  assert.equal(hit('Cancel'), 'common_cancel')
  assert.equal(hit('关闭'), 'common_close')
})

test(`长度 ≥ ${PREFIX_MIN} 且是文案开头才算；短前缀不算`, () => {
  assert.equal(hit('Switch workspace, current: '), 'app_shell_change_workspace')
  assert.equal(hit('Internal note'), 'studio_admin_remove_note')
  assert.equal(hit('Internal'), undefined)
})

test('全小写标识符样式的数据、没有字母的文字不算', () => {
  assert.equal(hit('image'), undefined)
  assert.equal(hit('20 / 20'), undefined)
})

test('提取：引号字符串、模板字符串固定开头、正则 ^ 之后的固定前缀；跳过注释与 import', () => {
  const texts = (line) => literalsInLine(line).map((c) => c.text)
  assert.deepEqual(texts(`page.getByRole('button', { name: "Cancel" })`), ['button', 'Cancel'])
  assert.deepEqual(texts('expect(x).toHaveText(`Internal note ${n}`)'), ['Internal note '])
  assert.deepEqual(texts('dialog.getByLabel(/^Internal note (not/)'), ['Internal note '])
  assert.deepEqual(texts('const re = /^(Change workspace|切换)/'), [''])
  assert.deepEqual(texts("// 'Cancel'"), [])
  assert.deepEqual(texts("import { x } from './Cancel.ts'"), [])
})

test('模板字符串带插值时只按前缀比较，不按完全相同比较', () => {
  const [candidate] = literalsInLine('`Cancel${x}`')
  assert.equal(candidate?.exact, false)
  assert.equal(matchMessage(candidate, messages), 'common_cancel')
})

test('只认测试文件：e2e 目录与 *.test.ts(x)', () => {
  assert.equal(isTestFile('apps/web/e2e/workspace.spec.ts'), true)
  assert.equal(isTestFile('plugins/studio/e2e/x.spec.ts'), true)
  assert.equal(isTestFile('apps/web/src/features/ai/chat.test.tsx'), true)
  assert.equal(isTestFile('apps/web/src/features/ai/chat.tsx'), false)
})

test('基线按原文记、只许减少：超出报出每一处，少于基线提示收紧', () => {
  const hits = [
    { file: 'a.test.ts', line: 1, text: 'Cancel', key: 'common_cancel' },
    { file: 'a.test.ts', line: 2, text: 'Cancel', key: 'common_cancel' },
  ]
  assert.equal(compare(hits, { 'a.test.ts': { Cancel: 2 } }).over.length, 0)
  assert.equal(compare(hits, { 'a.test.ts': { Cancel: 1 } }).over.length, 2)
  assert.equal(compare(hits, {}).over.length, 2)
  assert.deepEqual(compare(hits.slice(0, 1), { 'a.test.ts': { Cancel: 2 } }).stale, [
    { file: 'a.test.ts', text: 'Cancel' },
  ])
  // 基线按原文记：同一句换成别的文案键（生成项目去掉插件后）不算新增
  const renamed = hits.map((h) => ({ ...h, key: 'other_cancel' }))
  assert.equal(compare(renamed, { 'a.test.ts': { Cancel: 2 } }).over.length, 0)
})

test('基线对照基准：任何一项变大（新文件、新原文、次数增加）都报出；减少或不变不报', () => {
  const base = { 'a.test.ts': { Cancel: 2 } }
  assert.deepEqual(grownEntries({ 'a.test.ts': { Cancel: 2 } }, base), [])
  assert.deepEqual(grownEntries({ 'a.test.ts': { Cancel: 1 } }, base), [])
  assert.deepEqual(grownEntries({ 'a.test.ts': { Cancel: 3 } }, base), [
    { file: 'a.test.ts', text: 'Cancel', before: 2, count: 3 },
  ])
  assert.deepEqual(grownEntries({ 'a.test.ts': { Cancel: 2, Send: 1 } }, base), [
    { file: 'a.test.ts', text: 'Send', before: 0, count: 1 },
  ])
  assert.deepEqual(grownEntries({ 'b.test.ts': { Cancel: 1 } }, base), [
    { file: 'b.test.ts', text: 'Cancel', before: 0, count: 1 },
  ])
})

test('生成项目改名后的模块名碰巧是中文文案开头：import、vi.mock、typeof import 的模块名都不算', () => {
  const content = [
    "import { Button } from '@reviewcopy/ui'",
    "vi.mock('@reviewcopy/ui', async (importOriginal) => ({",
    "  ...(await importOriginal<typeof import('@reviewcopy/ui')>()),",
    "const mod = await import('../../paraglide/messages.js')",
  ].join('\n')
  assert.deepEqual(scanText('x.test.tsx', content, messages), [])
})

test('行尾注释里的字符串不算；字符串里的 // 不当注释', () => {
  assert.deepEqual(
    literalsInLine("const n = 1 // 原来是 'Cancel'").map((c) => c.text),
    [],
  )
  assert.deepEqual(
    literalsInLine("goto('https://x.test/a') // 'Cancel'").map((c) => c.text),
    ['https://x.test/a'],
  )
})

test('单字中文整条文案也算（如「张」）；英文单字母不算', () => {
  assert.equal(hit('张'), 'chat_ui_unit_image')
  assert.equal(matchMessage({ text: '张', exact: false }, messages), undefined)
})

test('带参数的文案提示补参数', () => {
  const [found] = scanText('a.test.ts', "expect(x).toBe('Switch workspace, current: ')", messages)
  assert.equal(found?.params, true)
})

test('例外清单相比目标新增的条目，须在合并请求说明里同时写出文件与原文', () => {
  const base = [{ file: 'a.test.ts', text: 'Cancel', reason: 'r' }]
  const added = { file: 'b.test.ts', text: 'Save', reason: 'r' }
  assert.deepEqual(unlistedNewExemptions([...base, added], base, ''), [added])
  assert.deepEqual(unlistedNewExemptions([...base, added], base, 'b.test.ts「Save」'), [])
  assert.deepEqual(unlistedNewExemptions([...base, added], base, 'Save'), [added])
  assert.deepEqual(unlistedNewExemptions(base, base, ''), [])
})

test('对照目标提交：目标还没有基线时以目标上的实际扫描为上限；冻结不能重写；读不到目标报错', () => {
  const root = mkdtempSync(join(tmpdir(), 'check-test-copy-repo-'))
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  const write = (path, text) => {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  try {
    git('init', '-q')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'test')
    write(
      'apps/web/messages/en/a.json',
      JSON.stringify({ save: 'Save changes', go: 'Go home now' }),
    )
    write('apps/web/e2e/a.spec.ts', "page.getByText('Go home now')\n")
    mkdirSync(join(root, 'scripts'))
    git('add', '-A')
    git('commit', '-qm', 'base')
    const base = git('rev-parse', 'HEAD').toString().trim()
    // 本次新写死一句，并在首次冻结时把它也收进基线
    write(
      'apps/web/e2e/a.spec.ts',
      "page.getByText('Go home now')\npage.getByText('Save changes')\n",
    )
    run(root, { freeze: true })
    assert.throws(() => run(root, { freeze: true }), /已存在/)
    const result = checkAgainstBase(root, base)
    assert.equal(result.firstAdoption, true)
    assert.deepEqual(result.grown, [
      { file: 'apps/web/e2e/a.spec.ts', text: 'Save changes', before: 0, count: 1 },
    ])
    assert.match(checkAgainstBase(root, 'deadbeef').error ?? '', /读不到目标提交/)
    // 新增例外：合并请求上要求写进说明；推送到主分支（没有说明可读）只查基线不查说明
    write(
      'scripts/check-test-copy.allow.json',
      `${JSON.stringify({ entries: [{ file: 'b.test.ts', text: 'Save', reason: 'r' }] })}\n`,
    )
    assert.equal(checkAgainstBase(root, base).exemptions.length, 1)
    const onPush = checkAgainstBase(root, base, '', { requireDescription: false })
    assert.deepEqual(onPush.exemptions, [])
    assert.equal(onPush.grown.length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('首尾锚定的正则按整句比：/^张$/ 命中单字文案，/^Cancel$/ 与整句相同；只锚开头仍按前缀', () => {
  const [single] = literalsInLine('expect(unit).toMatch(/^张$/)')
  assert.deepEqual(single, { text: '张', exact: true, whole: true })
  assert.equal(matchMessage(single, messages), 'chat_ui_unit_image')
  const [whole] = literalsInLine(
    'getByRole("button", { name: /^Cancel$/ })'.replace('"button", ', ''),
  )
  assert.equal(whole?.exact, true)
  assert.equal(matchMessage(whole, messages), 'common_cancel')
  const [prefixOnly] = literalsInLine('getByLabel(/^Internal/)')
  assert.equal(prefixOnly?.exact, false)
  assert.equal(matchMessage(prefixOnly, messages), undefined)
})

test('首尾锚定的完整正则只按整句比：只是某条文案开头时不算命中；同样文字不锚结尾仍按开头比', () => {
  const [anchored] = literalsInLine('getByLabel(/^Internal note$/)')
  assert.deepEqual(anchored, { text: 'Internal note', exact: true, whole: true })
  assert.equal(matchMessage(anchored, messages), undefined)
  const [prefix] = literalsInLine('getByLabel(/^Internal note/)')
  assert.equal(matchMessage(prefix, messages), 'studio_admin_remove_note')
  const [quoted] = literalsInLine("getByText('Internal note')")
  assert.equal(matchMessage(quoted, messages), 'studio_admin_remove_note')
})

test('整句正则先按正则语法还原再比：转义标点还原成字面字符；内含引号不截取其中一段', () => {
  const [escaped] = literalsInLine('getByLabel(/^Internal note\\.$/)')
  assert.deepEqual(escaped, { text: 'Internal note.', exact: true, whole: true })
  assert.equal(matchMessage(escaped, messages), 'studio_admin_note_short')
  const candidates = literalsInLine('getByText(/^This note says "Cancel"$/)')
  assert.deepEqual(candidates, [{ text: 'This note says "Cancel"', exact: true, whole: true }])
  assert.equal(matchMessage(candidates[0], messages), undefined)
  // 字符类（\d）之前停止，不当整句
  assert.deepEqual(literalsInLine('getByText(/^Cancel\\d$/)')[0], {
    text: 'Cancel',
    exact: false,
    whole: false,
  })
})
