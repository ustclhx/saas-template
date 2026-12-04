import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { checkPrUiText, reviewSection, uiTextFiles } from './check-pr-ui-text.mjs'

const script = fileURLToPath(new URL('./check-pr-ui-text.mjs', import.meta.url))
const repos = []
after(() => {
  for (const dir of repos) rmSync(dir, { recursive: true, force: true })
})

/** 在临时仓库里提交改动前后两个版本，返回真实 git 差异（与 CI 相同的命令） */
function gitDiff(before, afterFiles) {
  const dir = mkdtempSync(join(tmpdir(), 'pr-ui-text-'))
  repos.push(dir)
  const git = (...args) =>
    execFileSync('git', ['-c', 'core.quotePath=false', ...args], { cwd: dir, encoding: 'utf8' })
  git('init', '-q')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'test')
  const write = (files) => {
    for (const [path, content] of Object.entries(files)) {
      if (content === null) rmSync(join(dir, path))
      else {
        mkdirSync(dirname(join(dir, path)), { recursive: true })
        writeFileSync(join(dir, path), content)
      }
    }
    git('add', '-A')
    git('commit', '-q', '--allow-empty', '-m', 'x')
  }
  write({ 'README.md': 'x\n', ...before })
  const base = git('rev-parse', 'HEAD').trim()
  write(afterFiles)
  const names = git('diff', '--no-renames', '--name-only', '-z', `${base}...HEAD`)
    .split('\0')
    .filter(Boolean)
  const diff = git('diff', '--no-renames', '--unified=0', `${base}...HEAD`)
  return { dir, base, names, diff }
}
const changed = (before, afterFiles) => {
  const { diff, names } = gitDiff(before, afterFiles)
  return uiTextFiles(diff, names)
}
const page = (body) => `export function Page() {\n  return (\n${body}\n  )\n}\n`
const P = 'apps/web/src/features/demo/page.tsx'

const FILLED =
  '- 文案改动：billing.json 3 条\n- Neon 原始意见：私有证据库 ui-text/round2.jsonl\n- 采纳与不采纳：全部采纳，没有未采纳项'
const body = (section) =>
  `## 改了什么\n\n修缺陷\n\n## 界面文字 Neon 复审\n\n${section}\n\n## 验证\n\n通过\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)`
const MESSAGES = gitDiff(
  { 'apps/web/messages/en/billing.json': '{"a":"Billing"}\n' },
  { 'apps/web/messages/en/billing.json': '{"a":"Payments"}\n' },
)

test('模板原样留空、整栏写在注释里都会被拦，报错写清怎么补', () => {
  const template = readFileSync(
    new URL('../../.github/pull_request_template.md', import.meta.url),
    'utf8',
  )
  assert.match(
    checkPrUiText({ body: template, ...MESSAGES }),
    /缺少：「文案改动」、「Neon 原始意见」、「采纳与不采纳」/,
  )
  assert.match(
    checkPrUiText({ body: `<!--\n## 界面文字 Neon 复审\n\n${FILLED}\n-->`, ...MESSAGES }),
    /缺少「界面文字 Neon 复审」一栏（写在注释里不算）/,
  )
  const error = checkPrUiText({ body: '## 改了什么\n\n修缺陷', diff: '', names: [] })
  assert.match(error, /pull_request_template\.md/)
  assert.match(error, /没改界面文字写「无」/)
  assert.match(error, /agy -p --model gemini-4-neon-high/)
})

test('没改界面文字：写「无」通过；空栏或只有署名不通过', () => {
  const logic = gitDiff(
    { [P]: page('    <p>Hi there</p>') },
    { [P]: page('    <p>Hi there</p>\n') },
  )
  for (const none of ['无', '- 无', '**无**', '无。'])
    assert.equal(checkPrUiText({ body: body(none), ...logic }), null)
  assert.match(checkPrUiText({ body: body(''), ...logic }), /一栏是空的/)
})

test('改了界面文字：常见的「无」写法、只写已复审、只填一项都不算，报错点明缺哪项', () => {
  for (const none of [
    '无',
    '- 无',
    '**无**',
    '无\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)',
  ])
    assert.match(
      checkPrUiText({ body: body(none), ...MESSAGES }),
      /不能写「无」[\s\S]*billing\.json/,
    )
  assert.match(
    checkPrUiText({ body: body('已复审'), ...MESSAGES }),
    /缺少：「文案改动」、「Neon 原始意见」、「采纳与不采纳」/,
  )
  assert.match(
    checkPrUiText({
      body: body('- 文案改动：billing.json\n- Neon 原始意见：无\n- **采纳与不采纳**：已复审'),
      ...MESSAGES,
    }),
    /缺少：「Neon 原始意见」、「采纳与不采纳」/,
  )
  assert.equal(checkPrUiText({ body: body(FILLED), ...MESSAGES }), null)
  assert.equal(reviewSection(body(FILLED)).includes('Generated'), false)
})

test('识别文案文件：改值、删键、删整个文件、插件文案、邮件文字、中文文件名', () => {
  assert.deepEqual(MESSAGES.names, ['apps/web/messages/en/billing.json'])
  assert.deepEqual(
    changed(
      { 'apps/web/messages/zh/a.json': '{"a":"甲","b":"乙"}' },
      { 'apps/web/messages/zh/a.json': '{"a":"甲"}' },
    ),
    ['apps/web/messages/zh/a.json'],
  )
  assert.deepEqual(
    changed(
      { 'plugins/studio/messages/zh/开始.json': '{"a":"生成"}' },
      { 'plugins/studio/messages/zh/开始.json': null },
    ),
    ['plugins/studio/messages/zh/开始.json'],
  )
  assert.deepEqual(
    changed({}, { 'packages/email/src/messages.ts': "export const s = 'Your receipt'\n" }),
    ['packages/email/src/messages.ts'],
  )
})

test('识别页面文字：可读属性（与别的属性同行、单词、中点、中文）、JSX 文本、中文标签、只删文字、换文案键', () => {
  const cases = [
    [
      '<Button className="x" aria-label="Close dialog" />',
      '<Button className="x" aria-label="Close" />',
    ],
    ['<Input placeholder="Search" />', '<Input placeholder="Find" />'],
    ['<div title="Input · Textarea" />', '<div title="Input · Select" />'],
    ['<Label aria-label="密钥名称" />', '<Label aria-label="密钥" />'],
    ['      <p>Payment failed</p>', '      <p>Payment declined</p>'],
    ['      <Button>Save</Button>', '      <Button>Send</Button>'],
    ['        保存修改', '        保存'],
    ['      <p>Payment failed</p>', ''],
    ['      <Button>{m.save()}</Button>', '      <Button>{m.publish()}</Button>'],
  ]
  for (const [before, afterText] of cases)
    assert.deepEqual(
      changed({ [P]: page(before) }, { [P]: page(afterText) }),
      [P],
      `${before} → ${afterText}`,
    )
})

test('只改逻辑放行：按钮事件、条件表达式、注释、测试文件、根配置里的开关', () => {
  const cases = [
    [
      '      <button onClick={save}>Save changes</button>',
      '      <button onClick={submit}>Save changes</button>',
    ],
    ['      {count > limit && <p>Too many</p>}', '      {count >= limit && <p>Too many</p>}'],
    [
      '      <Button aria-label="Close" onClick={a} />',
      '      <Button aria-label="Close" onClick={b} disabled />',
    ],
    ['      {/* 旧注释 */}', '      {/* 新注释 */}'],
    ['      <p>{m.save()}</p>', '      <p className="x">{m.save()}</p>'],
  ]
  for (const [before, afterText] of cases)
    assert.deepEqual(
      changed({ [P]: page(before) }, { [P]: page(afterText) }),
      [],
      `${before} → ${afterText}`,
    )
  assert.deepEqual(
    changed(
      { 'apps/web/src/features/demo/page.test.tsx': '<p>A b</p>\n' },
      { 'apps/web/src/features/demo/page.test.tsx': '<p>C d</p>\n' },
    ),
    [],
  )
  const config = (enabled, name) =>
    `export default {\n  app: { name: '${name}', url: 'https://example.com' },\n  billing: { enabled: ${enabled} },\n}\n`
  assert.deepEqual(
    changed(
      { 'template.config.ts': config(true, 'My App') },
      { 'template.config.ts': config(false, 'My App') },
    ),
    [],
  )
  assert.deepEqual(
    changed(
      { 'template.config.ts': config(true, 'My App') },
      { 'template.config.ts': config(true, 'Your App') },
    ),
    ['template.config.ts'],
  )
})

test('命令行：读真实差异与环境变量里的说明，失败时输出 GitHub 报错', () => {
  const { dir, base } = gitDiff(
    { 'apps/web/messages/zh/开始.json': '{"a":"开始"}' },
    { 'apps/web/messages/zh/开始.json': '{"a":"开始使用"}' },
  )
  const run = (prBody) => {
    try {
      return {
        status: 0,
        out: execFileSync(process.execPath, [script, base, 'HEAD'], {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, PR_BODY: prBody },
        }),
      }
    } catch (error) {
      return { status: error.status, out: String(error.stdout) }
    }
  }
  const failed = run(body('无'))
  assert.equal(failed.status, 1)
  assert.match(
    failed.out,
    /^::error title=界面文字 Neon 复审::.*apps\/web\/messages\/zh\/开始\.json/m,
  )
  assert.equal(run(body(FILLED)).status, 0)
})
