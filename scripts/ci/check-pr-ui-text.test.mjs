import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { checkPrUiText, reviewSection, uiTextFiles } from './check-pr-ui-text.mjs'

const diffOf = (file, ...added) =>
  [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    '@@ -1 +1 @@',
    ...added.map((l) => `+${l}`),
  ].join('\n')
const MESSAGES = diffOf('apps/web/messages/en/billing.json', '  "billing_title": "Billing",')
const CODE_ONLY = diffOf(
  'apps/web/src/routes/app/$slug/usage.tsx',
  '  const rows = data.items.map(format)',
)
const body = (section) =>
  `## 改了什么\n\n修了个缺陷\n\n## 界面文字 Neon 复审\n\n${section}\n\n## 验证\n\n通过`

test('仓库的合并请求模板带这一栏，且按模板留空会被拦下', () => {
  const template = readFileSync(
    new URL('../../.github/pull_request_template.md', import.meta.url),
    'utf8',
  )
  assert.equal(reviewSection(template), '')
  assert.match(checkPrUiText({ body: template, diff: '' }), /一栏是空的/)
})

test('缺少这一栏：不论改了什么都失败，报错写清怎么补', () => {
  const error = checkPrUiText({ body: '## 改了什么\n\n修缺陷', diff: CODE_ONLY })
  assert.match(error, /缺少「界面文字 Neon 复审」一栏/)
  assert.match(error, /pull_request_template\.md/)
  assert.match(error, /没改界面文字写「无」/)
})

test('没改界面文字：写「无」通过', () => {
  assert.equal(checkPrUiText({ body: body('无'), diff: CODE_ONLY }), null)
  assert.equal(checkPrUiText({ body: body('无。'), diff: '' }), null)
})

test('改了文案文件却写「无」：失败并列出文件', () => {
  const error = checkPrUiText({ body: body('无'), diff: MESSAGES })
  assert.match(error, /不能写「无」/)
  assert.match(error, /apps\/web\/messages\/en\/billing\.json/)
})

test('改了界面文字并写清复审记录：通过；注释里的提示不算填写', () => {
  const filled =
    '改了 billing.json 3 条；Neon 原始意见：私有证据库 ui-text/round2.jsonl；全部采纳。'
  assert.equal(checkPrUiText({ body: body(filled), diff: MESSAGES }), null)
  assert.match(checkPrUiText({ body: body('<!-- 填写 -->'), diff: MESSAGES }), /一栏是空的/)
})

test('识别界面文字改动：文案、插件文案、邮件文字、页面里写死的字符串；不含注释、测试和纯代码', () => {
  const diff = [
    MESSAGES,
    diffOf('plugins/studio/messages/zh/studio.json', '  "x": "生成"'),
    diffOf('packages/email/src/messages.ts', "  subject: 'Your receipt',"),
    diffOf('apps/web/src/features/a.tsx', '      <p>Payment failed</p>'),
    diffOf('apps/web/src/features/b.tsx', '      <Input placeholder="Your email" />'),
    diffOf('plugins/media/src/web/c.tsx', "      {error && '生成失败'}"),
    diffOf('apps/web/src/features/d.tsx', '  // 中文注释不算', '  const x = 1 // 行尾注释也不算'),
    diffOf('apps/web/src/features/e.test.tsx', '      <p>Test only</p>'),
    diffOf('apps/web/src/features/f.ts', "  const label = '只改 ts 逻辑文件不算'"),
    CODE_ONLY,
  ].join('\n')
  assert.deepEqual(uiTextFiles(diff), [
    'apps/web/messages/en/billing.json',
    'apps/web/src/features/a.tsx',
    'apps/web/src/features/b.tsx',
    'packages/email/src/messages.ts',
    'plugins/media/src/web/c.tsx',
    'plugins/studio/messages/zh/studio.json',
  ])
})
