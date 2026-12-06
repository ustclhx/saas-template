import assert from 'node:assert/strict'
import test from 'node:test'
import {
  compare,
  grownEntries,
  isTestFile,
  literalsInLine,
  matchMessage,
  PREFIX_MIN,
} from './check-test-copy.mjs'

const messages = new Map([
  ['Switch workspace, current: {name}', 'app_shell_change_workspace'],
  ['Internal note (not shown to the author; optional)', 'studio_admin_remove_note'],
  ['Cancel', 'common_cancel'],
  ['image', 'media_kind_image'],
  ['关闭', 'common_close'],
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
