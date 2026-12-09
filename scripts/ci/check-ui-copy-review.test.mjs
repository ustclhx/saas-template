import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import {
  checkUiCopyReview,
  collectChanges,
  copyValuesInTsxLine,
  extractSection,
  findUiCopyChanges,
  missingFields,
} from './check-ui-copy-review.mjs'

const TEMPLATE = readFileSync(
  new URL('../../.github/pull_request_template.md', import.meta.url),
  'utf8',
)

const fillTemplate = ({ changes = '', neon = '', decisions = '' }) =>
  TEMPLATE.replace('\n- 文案改动：\n', `\n- 文案改动：${changes}\n`)
    .replace('\n- Neon 原始意见：\n', `\n- Neon 原始意见：${neon}\n`)
    .replace('\n- 采纳和未采纳：\n', `\n- 采纳和未采纳：${decisions}\n`)

const FILLED = fillTemplate({
  changes: '退款表单按钮 "Submit" → "Request refund"',
  neon: 'evidence/2026-12-04/neon-refund.md',
  decisions: '采纳按钮文字；未采纳副标题改写（与功能不符）',
})
const NO_COPY = fillTemplate({ changes: '无' })

const REFUND = `export function RefundSection() {
  return (
    <section>
      <p>
        Payments within {page.windowDays} days can be reviewed. Refunds require approval; canceling
        or deleting an account does not automatically refund payments.
      </p>
      <form onSubmit={(e) => void submit(e)} aria-label="Request a refund" className="grid gap-3">
        <label htmlFor={id}>Payment</label>
        <Input placeholder="Search" aria-label="密钥名称" />
        <button type="button" onClick={save}>
          Save changes
        </button>
        <Button onClick={() => void run()}>{m.save()}</Button>
      </form>
    </section>
  )
}
`

const CONFIG = `export default defineTemplateConfig({
  app: { name: 'MyApp', url: 'https://example.com' },
  auth: {
    emailOtp: true, // 邮箱验证码登录
    magicLink: false,
  },
  marketing: {
    steps: [{ title: { en: 'Sign up and create a workspace', zh: '注册并创建空间' } }],
  },
})
`

const BASE_FILES = {
  'apps/web/src/features/billing/refund-section.tsx': REFUND,
  'template.config.ts': CONFIG,
  'apps/web/content/guides/en/start.mdx': '# Start\n',
  'scripts/x.mjs': 'export const x = 1\n',
}

/** 建一个临时仓库：基准提交打 base 标签，再按 change 改文件并提交，返回真实 diff */
function realChanges(change, baseFiles = BASE_FILES) {
  const dir = mkdtempSync(join(tmpdir(), 'ui-copy-'))
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      { cwd: dir, stdio: 'pipe' },
    )
  const write = (path, content) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    if (content === null) rmSync(join(dir, path))
    else writeFileSync(join(dir, path), content)
  }
  try {
    git('init', '-q', '-b', 'main')
    for (const [path, content] of Object.entries(baseFiles)) write(path, content)
    git('add', '-A')
    git('commit', '-q', '-m', 'base')
    git('tag', 'base')
    for (const [path, content] of Object.entries(change(baseFiles))) write(path, content)
    git('add', '-A')
    git('commit', '-q', '-m', 'change')
    return collectChanges('base', dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const editRefund = (from, to) => (base) => ({
  'apps/web/src/features/billing/refund-section.tsx': base[
    'apps/web/src/features/billing/refund-section.tsx'
  ].replace(from, to),
})

const assertFailsWithFix = (result, pattern) => {
  assert.equal(result.ok, false)
  assert.match(result.message, /## 界面文字 Neon 复审/)
  assert.match(result.message, /agy --model gemini-4-neon-high -p=/)
  assert.match(result.message, /文案改动：.*\n.*Neon 原始意见：.*\n.*采纳和未采纳：/)
  assert.match(result.message, /重跑/)
  if (pattern) assert.match(result.message, pattern)
}

const flagged = (changes) =>
  findUiCopyChanges(changes.files, changes.diff, changes.sources).map((hit) => hit.path)

// ---------- 说明里的复审栏 ----------

test('模板原样：三项都缺', () => {
  assert.deepEqual(missingFields(extractSection(TEMPLATE)), [
    '文案改动',
    'Neon 原始意见',
    '采纳和未采纳',
  ])
})

test('三项都填了实际内容：通过；全部采纳写「没有未采纳项」也通过', () => {
  assert.deepEqual(missingFields(extractSection(FILLED)), [])
  const allAdopted = fillTemplate({
    changes: '首页按钮 Start → Make a meme',
    neon: 'https://example.com/evidence/neon.md',
    decisions: '**全部采纳，没有未采纳项**',
  })
  assert.deepEqual(missingFields(extractSection(allAdopted)), [])
})

test('「无」的各种写法、「已复审」、只填一项都算没填', () => {
  for (const value of [
    '无',
    '- 无',
    '**无**',
    '无 —— Claude',
    '「无」',
    '无。',
    '已复审',
    'N/A',
    '-',
  ]) {
    const body = fillTemplate({ changes: value, neon: value, decisions: value })
    assert.deepEqual(
      missingFields(extractSection(body)),
      ['文案改动', 'Neon 原始意见', '采纳和未采纳'],
      value,
    )
  }
  const onlyOne = fillTemplate({ changes: '按钮 Save → Publish' })
  assert.deepEqual(missingFields(extractSection(onlyOne)), ['Neon 原始意见', '采纳和未采纳'])
  // 原始意见要写存放位置
  const noPath = fillTemplate({
    changes: '按钮',
    neon: '见私有证据库',
    decisions: '全部采纳，没有未采纳项',
  })
  assert.deepEqual(missingFields(extractSection(noPath)), ['Neon 原始意见'])
})

test('多行填写：字段后面换行写列表也算', () => {
  const body = `## 界面文字 Neon 复审\n\n**文案改动**：\n- 按钮 Save → Publish\n- 提示改短\n\n- Neon 原始意见：evidence/a.md\n- 采纳和未采纳：\n  - 采纳按钮\n  - 未采纳提示改写（太长）\n`
  assert.deepEqual(missingFields(extractSection(body)), [])
})

test('署名行不算内容：最后一项留空、后面接工具署名仍算缺', () => {
  const body = `${fillTemplate({ changes: '按钮 Save → Publish', neon: 'evidence/neon.md' })}
Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>

🤖 Generated with [Claude Code](https://claude.com/claude-code)
`
  assert.deepEqual(missingFields(extractSection(body)), ['采纳和未采纳'])
  const signed = fillTemplate({
    changes: '按钮',
    neon: 'evidence/neon.md',
    decisions: '\n— Claude',
  })
  assert.deepEqual(missingFields(extractSection(signed)), ['采纳和未采纳'])
  const real = `${FILLED}\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n`
  assert.deepEqual(missingFields(extractSection(real)), [])
})

test('Neon 原始意见必须是文件路径或链接', () => {
  const withNeon = (neon) =>
    missingFields(
      extractSection(fillTemplate({ changes: '按钮', neon, decisions: '全部采纳，没有未采纳项' })),
    )
  for (const neon of ['见群聊', '稍后整理', '见群聊 / 稍后整理', '见群聊/稍后整理', '私有证据库'])
    assert.deepEqual(withNeon(neon), ['Neon 原始意见'], neon)
  for (const neon of [
    'evidence/2026-12-04/neon-home.md',
    '`~/evidence/neon-home.md`',
    'https://example.com/evidence/neon',
    '/Users/me/evidence/neon/',
    '$EVIDENCE_DIR/neon.md',
    '证据库：证据/2026-12-04/复审.md',
    '私有记录 `$EVIDENCE_DIR/pages/copy-review.md`（Gemini 4 Neon，两次）',
    'evidence/neon.md(第二轮)',
  ])
    assert.deepEqual(withNeon(neon), [], neon)
})

test('整栏放在注释里不算有这一栏', () => {
  const body = `## 做了什么\nx\n\n<!--\n${FILLED.slice(FILLED.indexOf('## 界面文字'))}\n-->\n`
  assert.equal(extractSection(body), null)
})

// ---------- 真实 git diff 的判断 ----------

test('没改界面文字：说明怎么写都通过', () => {
  const changes = realChanges(() => ({ 'scripts/x.mjs': 'export const x = 2\n' }))
  for (const body of ['', TEMPLATE, NO_COPY])
    assert.equal(checkUiCopyReview({ body, ...changes }).ok, true)
})

test('改了界面文字：缺栏、模板原样、写「无」都失败并说明怎么修；填齐通过', () => {
  const changes = realChanges(editRefund('Save changes', 'Save and close'))
  assertFailsWithFix(checkUiCopyReview({ body: '## 做了什么\nx', ...changes }), /没有可见的/)
  assertFailsWithFix(
    checkUiCopyReview({ body: TEMPLATE, ...changes }),
    /「文案改动」、「Neon 原始意见」、「采纳和未采纳」/,
  )
  assertFailsWithFix(checkUiCopyReview({ body: NO_COPY, ...changes }), /「文案改动」/)
  assert.equal(checkUiCopyReview({ body: FILLED, ...changes }).ok, true)
})

test('中文文件名的内容文件也能识别', () => {
  const changes = realChanges(() => ({ 'apps/web/content/guides/zh/开始使用.mdx': '# 开始使用\n' }))
  assert.deepEqual(flagged(changes), ['apps/web/content/guides/zh/开始使用.mdx'])
})

test('可读属性：和 className 同行、单词、无空格中文、中点分隔都算', () => {
  const cases = [
    ['aria-label="Request a refund"', 'aria-label="Request refund"'],
    ['placeholder="Search"', 'placeholder="Find"'],
    ['aria-label="密钥名称"', 'aria-label="密钥备注"'],
    ['<Input placeholder', '<Input title="Input · Textarea" placeholder'],
  ]
  for (const [from, to] of cases) {
    assert.deepEqual(
      flagged(realChanges(editRefund(from, to))),
      ['apps/web/src/features/billing/refund-section.tsx'],
      to,
    )
  }
})

test('JSX 文字：独占一行的中文、多行段落、只删除一行文案都算', () => {
  for (const [from, to] of [
    ['          Save changes\n', '          保存修改\n'],
    [
      '        or deleting an account does not automatically refund payments.\n',
      '        or deleting an account never refunds.\n',
    ],
    ['        <label htmlFor={id}>Payment</label>\n', ''],
  ]) {
    assert.deepEqual(
      flagged(realChanges(editRefund(from, to))),
      ['apps/web/src/features/billing/refund-section.tsx'],
      to,
    )
  }
})

test('换用另一个文案键 m.save() → m.publish() 算改文字', () => {
  assert.deepEqual(flagged(realChanges(editRefund('{m.save()}', '{m.publish()}'))), [
    'apps/web/src/features/billing/refund-section.tsx',
  ])
})

test('只改逻辑、文字不变：不算（改点击处理、重新换行）', () => {
  for (const [from, to] of [
    ['onClick={save}', 'onClick={submit}'],
    ['onClick={() => void run()}', 'onClick={() => void runNow()}'],
    [
      '        Payments within {page.windowDays} days can be reviewed. Refunds require approval; canceling\n        or deleting',
      '        Payments within {page.windowDays} days can be reviewed. Refunds require approval;\n        canceling or deleting',
    ],
  ]) {
    const changes = realChanges(editRefund(from, to))
    assert.deepEqual(flagged(changes), [], to)
    assert.equal(checkUiCopyReview({ body: NO_COPY, ...changes }).ok, true)
  }
})

test('同一句话只是重新换行：放行', () => {
  const path = 'apps/web/src/features/billing/refund-section.tsx'
  const before = BASE_FILES[path].replace(
    '<label htmlFor={id}>Payment</label>',
    '<p>Save your changes</p>',
  )
  for (const after of [
    before.replace(
      '<p>Save your changes</p>',
      '<p>\n          Save your\n          changes\n        </p>',
    ),
    before.replace('<p>Save your changes</p>', '<p>Save your\n        changes</p>'),
    before.replace('          Save changes\n', '          Save\n          changes\n'),
  ]) {
    assert.deepEqual(
      flagged(realChanges(() => ({ [path]: after }), { ...BASE_FILES, [path]: before })),
      [],
      after,
    )
  }
  // 换行的同时改了词仍要拦
  const edited = before.replace('<p>Save your changes</p>', '<p>Save all your\n        changes</p>')
  assert.deepEqual(
    flagged(realChanges(() => ({ [path]: edited }), { ...BASE_FILES, [path]: before })),
    [path],
  )
})

test('根配置只看展示字段：改布尔值不算，改站点名和营销文字算', () => {
  const editConfig = (from, to) => (base) => ({
    'template.config.ts': base['template.config.ts'].replace(from, to),
  })
  assert.deepEqual(flagged(realChanges(editConfig('magicLink: false', 'magicLink: true'))), [])
  assert.deepEqual(
    flagged(realChanges(editConfig('// 邮箱验证码登录', '// 邮箱验证码登录（改了注释）'))),
    [],
  )
  assert.deepEqual(flagged(realChanges(editConfig("name: 'MyApp'", "name: 'My App'"))), [
    'template.config.ts',
  ])
  assert.deepEqual(flagged(realChanges(editConfig('注册并创建空间', '注册后创建空间'))), [
    'template.config.ts',
  ])
})

test('测试与 e2e 文件不算', () => {
  const changes = realChanges(() => ({
    'apps/web/src/routes/index.test.tsx': '<p>Hello world</p>\n',
    'apps/web/e2e/home.spec.ts': "expect('Hello world')\n",
  }))
  assert.deepEqual(flagged(changes), [])
})

test('行内提取：类名、开发者报错、use client、注释不算文案', () => {
  for (const line of [
    "  'flex min-w-0 flex-wrap items-center justify-between gap-2 py-2',",
    "  if (!ctx) throw new Error('useSidebar must be used within a SidebarProvider')",
    "'use client'",
    '  readonly title: string',
    '  NotFoundPage as RootNotFound,',
    '  try {',
    '  Button,',
    '  !ending &&',
    '  size ?',
    "  {...(external ? { target: '_blank', rel: 'noopener noreferrer nofollow ugc' } : {})}",
  ])
    assert.deepEqual(copyValuesInTsxLine(line), [], line)
  assert.deepEqual(copyValuesInTsxLine('<p className="text-sm">Nothing here yet</p>'), [
    'Nothing here yet',
  ])
  assert.deepEqual(copyValuesInTsxLine("  toast.error('Something went wrong')"), [
    'Something went wrong',
  ])
  assert.deepEqual(
    copyValuesInTsxLine('<button onClick={() => save(a > b)}>Save changes</button>'),
    ['Save changes'],
  )
})

// ---------- 注释不算界面文字 ----------

const MENU = `export function AccountMenu() {
  /**
   * 账户菜单：已登录显示头像，未登录显示登录按钮
   */
  return (
    <nav>
      {/*
        头像与菜单按钮
      */}
      <button type="button">Sign in</button>
      {/* 菜单 */}
    </nav>
  )
  /*
  旧版说明
  */
}
`
const MENU_PATH = 'apps/web/src/features/site/account-menu.tsx'
const menuChange = (from, to) =>
  realChanges(() => ({ [MENU_PATH]: MENU.replace(from, to) }), { ...BASE_FILES, [MENU_PATH]: MENU })

test('只改注释不要求复审：跨行注释中间加一行（带 * 或不带）、JSX 跨行注释、单行与 JSX 单行注释', () => {
  const cases = [
    [
      '   * 账户菜单：已登录显示头像，未登录显示登录按钮\n',
      '   * 账户菜单：已登录显示头像，未登录显示登录按钮\n   * 加载会话前不渲染按钮，避免闪一下「登录」\n',
    ],
    ['  旧版说明\n', '  旧版说明\n  加载会话前不渲染按钮\n'],
    ['        头像与菜单按钮\n', '        头像与菜单按钮，点开显示设置与退出\n'],
    ['{/* 菜单 */}', '{/* 菜单：设置与退出 */}'],
    ['  return (\n', '  // 先等会话加载完\n  return (\n'],
  ]
  for (const [from, to] of cases) {
    assert.ok(MENU.includes(from), from)
    assert.deepEqual(flagged(menuChange(from, to)), [], to)
  }
})

test('同一文件改了真实界面文字仍要求复审', () => {
  assert.deepEqual(flagged(menuChange('Sign in</button>', 'Log in</button>')), [MENU_PATH])
})

test('没有完整文件内容时，以 * 开头的行按跨行注释的中间行处理', () => {
  const diff = [
    `diff --git a/${MENU_PATH} b/${MENU_PATH}`,
    `--- a/${MENU_PATH}`,
    `+++ b/${MENU_PATH}`,
    '@@ -3,0 +4 @@',
    '+   * 加载会话前不渲染按钮，避免闪一下「登录」',
  ].join('\n')
  assert.deepEqual(findUiCopyChanges([MENU_PATH], diff), [])
})
