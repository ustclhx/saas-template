import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { findOldWording, oldTerm, readAllow, withoutAllowed } from './check-account-wording.mjs'

function project(files) {
  const root = mkdtempSync(join(tmpdir(), 'account-wording-'))
  for (const [path, body] of Object.entries(files)) {
    const full = join(root, path)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, typeof body === 'string' ? body : JSON.stringify(body))
  }
  return root
}

const found = (files) => findOldWording(project(files)).map(({ file, text }) => `${file} ${text}`)

test('旧叫法都认得；存储空间等无关说法和占位符参数名不算', () => {
  for (const text of ['切换工作区', '前往我的工作空间', '团队空间', 'Team workspace', 'WORKSPACES'])
    assert.ok(oldTerm(text), text)
  for (const text of ['存储空间已满', '命名空间', '切换账户', 'workspace_id', 'Account settings'])
    assert.equal(oldTerm(text), undefined, text)
  assert.equal(oldTerm('你受邀加入「{workspace}」', { placeholders: true }), undefined)
  assert.equal(oldTerm('存储空间属于空间'), '空间')
})

test('文案文件：核心与插件、单复数分支都查，键名与后台文案不查', () => {
  assert.deepEqual(
    found({
      'apps/web/messages/zh/app.json': { app_workspace: '账户', app_nav: '工作区' },
      'plugins/media/messages/en/media.json': {
        media_used: [
          {
            declarations: ['input workspace'],
            selectors: ['workspace'],
            match: { 'n=one': 'This workspace used {n} credit' },
          },
        ],
      },
      'apps/web/messages-admin/zh/admin.json': { admin_nav: '空间' },
    }),
    [
      'apps/web/messages/zh/app.json 工作区',
      'plugins/media/messages/en/media.json This workspace used {n} credit',
    ],
  )
})

test('源码里写死的文字：JSX、可见属性、句子与返回给用户的报错', () => {
  assert.deepEqual(
    found({
      'apps/web/src/features/a.tsx': [
        "import { x } from './workspace/team workspace.ts'",
        'export const A = () => (',
        '  <p title="Workspace" className="workspace name" data-kind="workspace">',
        '    Switch workspace',
        '    {`Delete ${name} workspace now`}',
        '  </p>',
        ')',
      ].join('\n'),
      'packages/auth/src/b.ts': [
        "fail('WORKSPACE_NOT_FOUND', 'Workspace not found', 404)",
        "throw new Error('Unable to create workspace')",
        "log.warn('workspace is missing')",
        "const kind = 'workspace'",
        'sql`update workspace set name = 1`',
      ].join('\n'),
      'packages/email/src/messages.ts': 'export const s = { subject: `加入 ${n} 空间。` }',
    }),
    [
      'apps/web/src/features/a.tsx Workspace',
      'apps/web/src/features/a.tsx Switch workspace',
      'apps/web/src/features/a.tsx workspace now',
      'packages/email/src/messages.ts 空间。',
      'packages/auth/src/b.ts Workspace not found',
    ].sort((a, b) => order(a) - order(b)),
  )
  function order(entry) {
    return ['apps/web', 'packages/auth', 'packages/email'].findIndex((dir) => entry.startsWith(dir))
  }
})

test('花括号、分支、拼接、模板与带引号的键里的单个词也算文字', () => {
  const file = 'apps/web/src/features/a.tsx'
  for (const source of [
    "<span>{'Workspace'}</span>",
    "<i aria-label={ready ? 'Workspace' : 'Account'} />",
    `<span>{\`Workspace \${name}\`}</span>`,
    "<span>{ready && (name ?? 'Workspace')}</span>",
    "<span>{'Workspace' + name}</span>",
    "({ 'title': 'Workspace' })",
    "({ description: ready ? 'Workspace' : 'Account' })",
    "({ label: () => 'Workspace' })",
  ])
    assert.equal(found({ [file]: `export const a = ${source}` }).length, 1, source)
})

test('对象的键、下标、比较值、class 名与路径是代码标识，不算文字', () => {
  const file = 'apps/web/src/features/a.tsx'
  for (const source of [
    "({ ['workspace mode']: 1, 'workspace kind': 2 })",
    "modes['workspace mode']",
    "kind === 'workspace mode'",
    "<i className={on ? 'workspace item' : ''} data-kind={on ? 'workspace' : 'user'} />",
    '<a href="/app/workspace/settings">{t(\'workspace\')}</a>',
    "<span>{kind === 'workspace' ? 'Account' : 'User'}</span>",
    "({ placeholder: '/app/workspace/settings' })",
  ])
    assert.deepEqual(found({ [file]: `export const a = ${source}` }), [], source)
  const doc = 'apps/web/content/docs/en/a.mdx'
  for (const text of [
    'Open `/app/workspace/settings`.',
    'See [settings](/app/workspace/settings).',
    'Send `workspace` in the body.',
  ])
    assert.deepEqual(found({ [doc]: text }), [], text)
  for (const text of ['Open `Workspace`.', '打开`工作区`。', 'Your workspace at /app.'])
    assert.equal(found({ [doc]: text }).length, 1, text)
})

test('后台代码、测试、博客不查；产品文档与法律页查', () => {
  assert.deepEqual(
    found({
      'apps/web/src/features/admin/a.tsx': "export const a = 'Search workspaces here'",
      'apps/web/src/routes/admin/b.tsx': "export const a = '按空间搜索'",
      'apps/web/src/features/a.test.tsx': "it('只读空间不能发送', () => {})",
      'plugins/admin-mcp/src/a.ts': "export const a = 'List workspaces now'",
      'apps/web/content/blog/zh/a.mdx': '书房的空间布局',
      'apps/web/content/docs/en/api.mdx': 'line\nOpen your workspace.',
      'apps/web/content/legal/zh/refund.mdx': '从空间收回',
    }),
    [
      'apps/web/content/docs/en/api.mdx Open your workspace.',
      'apps/web/content/legal/zh/refund.mdx 从空间收回',
    ],
  )
})

test('例外按文件与原文精确匹配，缺原因时报错', () => {
  const problems = [
    { file: 'a.json', text: 'AI 工作空间' },
    { file: 'b.json', text: 'AI 工作空间' },
  ]
  assert.deepEqual(
    withoutAllowed(problems, [{ file: 'a.json', text: 'AI 工作空间', reason: '产品类别' }]),
    [problems[1]],
  )
  const allow = (entries) => project({ 'scripts/check-account-wording.allow.json': { entries } })
  assert.deepEqual(readAllow(project({ 'a.txt': '' })), [])
  assert.throws(() => readAllow(allow([{ file: 'a.json', text: '空间' }])), /reason/)
})
