import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  checkAdminCopy,
  checkAdminHeads,
  checkAdminTimes,
  checkImports,
  checkMessages,
} from './check-admin-copy.mjs'

function project(files) {
  const root = mkdtempSync(join(tmpdir(), 'admin-copy-'))
  for (const [path, body] of Object.entries(files)) {
    const full = join(root, path)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, typeof body === 'string' ? body : JSON.stringify(body))
  }
  return root
}

const ADMIN_M = "import { m } from '../../paraglide-admin/messages.js'\n"
const SITE_M = "import { m } from '../../paraglide/messages.js'\n"

test('后台路由与它用到的模块只许用后台文案', () => {
  const root = project({
    'apps/web/src/routes/admin/users.tsx': `${ADMIN_M}import { label } from '../../features/billing/admin-labels.ts'\n`,
    'apps/web/src/features/billing/admin-labels.ts': SITE_M,
    'apps/web/src/routes/admin/ok.tsx': ADMIN_M,
    'plugins/demo/routes/admin/demo.tsx':
      "import { Page } from '../../src/web/admin-page.tsx'\nimport { m } from '@web/paraglide/messages.js'\n",
    'plugins/demo/src/web/admin-page.tsx': "import { m } from '@web/paraglide/runtime.js'\n",
  })
  const problems = checkImports(root)
  assert.equal(problems.length, 3, problems.join('\n'))
  assert.ok(problems.some((p) => p.startsWith('apps/web/src/features/billing/admin-labels.ts:')))
  assert.ok(problems.some((p) => p.startsWith('plugins/demo/routes/admin/demo.tsx:')))
  assert.ok(problems.some((p) => p.startsWith('plugins/demo/src/web/admin-page.tsx:')))
  assert.match(problems[0], /paraglide-admin/)
})

test('共用组件（后台传入文字）可以带站点文案作默认值', () => {
  const root = project({
    'apps/web/src/routes/admin/route.tsx':
      "import { m } from '../../paraglide-admin/messages.js'\nimport { ThemeToggle } from '../../features/theme/theme-toggle.tsx'\n",
    'apps/web/src/features/theme/theme-toggle.tsx': SITE_M,
  })
  assert.deepEqual(checkImports(root), [])
})

test('站点代码不许引用后台文案；测试除外', () => {
  const root = project({
    'apps/web/src/routes/__root.tsx': "import { m } from '../paraglide-admin/messages.js'\n",
    'apps/web/src/features/app-shell/banner.tsx': SITE_M,
    'plugins/demo/src/web/web.ts': "import { m } from '@web/paraglide-admin/messages.js'\n",
    'apps/web/src/features/ai/admin-models.test.tsx': ADMIN_M,
  })
  const problems = checkImports(root)
  assert.deepEqual(
    problems.map((p) => p.split(':')[0]),
    ['apps/web/src/routes/__root.tsx', 'plugins/demo/src/web/web.ts'],
  )
})

test('双引号与单条文案导入同样识别（按语法树解析）', () => {
  const root = project({
    'apps/web/src/routes/admin/a.tsx': 'import { m } from "../../paraglide/messages.js"\n',
    'apps/web/src/routes/admin/b.tsx':
      "import { admin_title } from '../../paraglide-admin/messages/admin_title.js'\nexport { common_ok } from '../../paraglide/messages/common_ok.js'\n",
    'apps/web/src/features/app-shell/c.tsx':
      'const load = () => import("../../paraglide-admin/messages/_index.js")\n',
  })
  assert.deepEqual(
    checkImports(root)
      .map((p) => p.split(':')[0])
      .sort(),
    [
      'apps/web/src/features/app-shell/c.tsx',
      'apps/web/src/routes/admin/a.tsx',
      'apps/web/src/routes/admin/b.tsx',
    ],
  )
})

test('公开入口经后台模块间接走到后台文案也报告，并写出路径；服务端模块不算', () => {
  const root = project({
    'apps/web/src/routes/pricing.tsx':
      "import { AdminBadge } from '../features/admin/badge.tsx'\nimport { lang } from '../features/i18n/admin-locale.server.ts'\n",
    'apps/web/src/features/admin/badge.tsx': ADMIN_M,
    'apps/web/src/features/i18n/admin-locale.server.ts':
      "import { getLocale } from '../../paraglide-admin/runtime.js'\n",
  })
  const problems = checkImports(root)
  assert.equal(problems.length, 1, problems.join('\n'))
  assert.match(
    problems[0],
    /^apps\/web\/src\/features\/admin\/badge\.tsx: .*routes\/pricing\.tsx → apps\/web\/src\/features\/admin\/badge\.tsx/,
  )
})

test('按构建的模块解析追踪：目录入口 index.tsx 也算', () => {
  const root = project({
    'apps/web/src/routes/pricing.tsx': "import { AdminBadge } from '../features/admin/badge'\n",
    'apps/web/src/features/admin/badge/index.tsx':
      "import { m } from '../../../paraglide-admin/messages.js'\n",
  })
  const problems = checkImports(root)
  assert.equal(problems.length, 1, problems.join('\n'))
  assert.match(problems[0], /^apps\/web\/src\/features\/admin\/badge\/index\.tsx: .*pricing\.tsx →/)
})

test('只在类型检查里的导入（import type、export type from、全部为内联 type 的转发、类型里的 import()）不算进公开页', () => {
  const root = project({
    'apps/web/src/routes/pricing.tsx': [
      "import type { Badge } from '../features/admin/badge.tsx'",
      "export type { Label } from '../features/admin/label.tsx'",
      "type Nav = typeof import('../features/admin/nav.tsx')",
      "export { type Badge2 } from '../features/admin/badge2'",
      '',
    ].join('\n'),
    'apps/web/src/features/admin/badge.tsx': ADMIN_M,
    'apps/web/src/features/admin/label.tsx': ADMIN_M,
    'apps/web/src/features/admin/nav.tsx': ADMIN_M,
    'apps/web/src/features/admin/badge2/index.tsx':
      "import { m } from '../../../paraglide-admin/messages.js'\n",
  })
  assert.deepEqual(checkImports(root), [])
})

test('公开页 import { type X } 会保留为副作用导入：指向引用后台文案的目录入口要拦住', () => {
  const root = project({
    'apps/web/src/routes/pricing.tsx': "import { type Badge } from '../features/admin/badge'\n",
    'apps/web/src/features/admin/badge/index.tsx':
      "import { m } from '../../../paraglide-admin/messages.js'\n",
  })
  const problems = checkImports(root)
  assert.equal(problems.length, 1, problems.join('\n'))
  assert.match(problems[0], /^apps\/web\/src\/features\/admin\/badge\/index\.tsx: .*pricing\.tsx →/)
})

test('后台路由的 head 不直接调用后台文案（带不带语言都不行），只读 context', () => {
  const M = "import { m } from '../../paraglide-admin/messages.js'\n"
  const files = {
    // 不带语言
    'apps/web/src/routes/admin/route.tsx': `${M}export const Route = createFileRoute('/admin')({\n  head: () => ({ meta: [{ title: m.admin_admin() }] }),\n  component: Layout,\n})\n`,
    // 同一个 head 里描述带语言、标题不带
    'apps/web/src/routes/admin/users.tsx': `${M}export const Route = createFileRoute('/admin/users')({\n  head: ({ match }) => ({\n    meta: [\n      { title: m.admin_users() },\n      { name: 'description', content: m.admin_users_hint({}, { locale: match.context.admin.locale }) },\n    ],\n  }),\n})\n`,
    // 改名导入
    'plugins/demo/routes/admin/renamed.tsx':
      "import { m as copy } from '@web/paraglide-admin/messages.js'\nexport const Route = createFileRoute('/admin/renamed')({\n  head: () => ({ meta: [{ title: copy.demo_title() }] }),\n})\n",
    // 单条文案导入与 *_COPY
    'plugins/demo/routes/admin/single.tsx':
      "import { demo_title } from '@web/paraglide-admin/messages/demo_title.js'\nimport { ADMIN_COPY } from '../copy.ts'\nexport const Route = createFileRoute('/admin/single')({\n  head: () => ({ meta: [{ title: demo_title() }, { name: 'x', content: ADMIN_COPY.heading }] }),\n})\n",
    // 带了语言也不行：静态导入的文案进水合脚本
    'plugins/demo/routes/admin/demo.tsx':
      "import { m } from '@web/paraglide-admin/messages.js'\nexport const Route = createFileRoute('/admin/demo')({\n  head: ({ match }) => ({\n    meta: [{ title: m.demo_title({}, { locale: match.context.admin.locale }) }],\n  }),\n  component: () => m.demo_body(),\n})\n",
    // beforeLoad 按需取标题，head 读 context：通过
    'plugins/demo/routes/admin/ok.tsx':
      "import { m } from '@web/paraglide-admin/messages.js'\nexport const Route = createFileRoute('/admin/ok')({\n  beforeLoad: async ({ context }) => ({ title: (await import('../../src/web/titles.ts')).okTitle(context.admin.locale) }),\n  head: ({ match }) => ({ meta: [{ title: match.context.title }] }),\n  component: () => m.demo_body(),\n})\n",
    // 站点路由不查
    'apps/web/src/routes/pricing.tsx':
      "import { m } from '../paraglide/messages.js'\nexport const Route = createFileRoute('/pricing')({\n  head: () => ({ meta: [{ title: m.pricing() }] }),\n})\n",
  }
  const problems = checkAdminHeads(Object.keys(files), (file) => files[file])
  assert.deepEqual(
    problems.map((p) => p.split(': ')[0]),
    [
      'apps/web/src/routes/admin/route.tsx:3',
      'apps/web/src/routes/admin/users.tsx:5',
      'apps/web/src/routes/admin/users.tsx:6',
      'plugins/demo/routes/admin/renamed.tsx:3',
      'plugins/demo/routes/admin/single.tsx:4',
      'plugins/demo/routes/admin/single.tsx:4',
      'plugins/demo/routes/admin/demo.tsx:4',
    ],
    problems.join('\n'),
  )
  assert.match(problems[0], /match\.context\.title/)
  assert.match(problems[3], /copy\.demo_title\(\)/)
})

test('插件 web 入口引用后台文案时报错，提示按文案键登记菜单名', () => {
  const root = project({
    'apps/web/src/routes/index.tsx': "import plugins from '../plugins.gen.ts'\n",
    'apps/web/src/plugins.gen.ts': "import demo from '../../../plugins/demo/src/web/web.ts'\n",
    'plugins/demo/src/web/web.ts': "import { m } from '@web/paraglide-admin/messages.js'\n",
  })
  const problems = checkImports(root)
  assert.equal(problems.length, 1)
  assert.match(problems[0], /^plugins\/demo\/src\/web\/web\.ts: .*文案键/)
})

test('后台目录里的测试按后台文案断言', () => {
  const root = project({
    'apps/web/src/features/admin/form.tsx': ADMIN_M,
    'apps/web/src/features/admin/form.test.tsx': SITE_M,
  })
  assert.equal(checkImports(root).length, 1)
})

test('站点文案里不许有 admin_ 键，报错指向 messages-admin', () => {
  const root = project({
    'apps/web/messages/en/common.json': { $schema: 'x', common_ok: 'OK', admin_title: 'Admin' },
    'plugins/demo/messages/zh/demo.json': { admin_a: 'a', admin_b: 'b' },
  })
  const problems = checkMessages(root)
  assert.equal(problems.length, 2)
  assert.match(problems[0], /apps\/web\/messages-admin\/\{en,zh\}/)
  assert.match(problems[1], /plugins\/demo\/messages-admin\/\{en,zh\}/)
})

test('后台文案中英文的文件与键要一一对应，只有 en 与 zh', () => {
  const root = project({
    'apps/web/messages-admin/en/admin.json': { $schema: 'x', admin_a: 'A', admin_b: 'B' },
    'apps/web/messages-admin/zh/admin.json': { $schema: 'x', admin_a: '甲' },
    'apps/web/messages-admin/en/only-en.json': { admin_c: 'C' },
    'plugins/demo/messages-admin/ja/demo.json': { admin_d: 'D' },
  })
  const problems = checkMessages(root)
  assert.ok(problems.some((p) => /zh\/admin\.json: 缺少 admin_b/.test(p)))
  assert.ok(problems.some((p) => /zh\/only-en\.json: 缺少文件/.test(p)))
  assert.ok(problems.some((p) => /plugins\/demo\/messages-admin\/ja: 后台只有 en 与 zh/.test(p)))
})

test('后台列名不写 UTC，列表时间按站点时区显示', () => {
  const root = project({
    'plugins/demo/messages-admin/en/demo.json': {
      demo_admin_col_published: 'Published (UTC)',
      admin_from_utc: 'From (UTC)',
    },
    'plugins/demo/messages-admin/zh/demo.json': {
      demo_admin_col_published: '发布时间',
      admin_from_utc: '开始日期（UTC）',
    },
  })
  const problems = checkMessages(root)
  assert.equal(problems.length, 1, problems.join('\n'))
  assert.match(problems[0], /en\/demo\.json: 列名 demo_admin_col_published 写了 UTC/)
})

test('后台页面不许直接用 toISOString / toLocaleString 显示时间，报错指向 formatDateTime', () => {
  const root = project({
    'apps/web/src/routes/admin/audit.tsx': `${ADMIN_M}import { Row } from '../../features/billing/admin-row.tsx'\nexport const a = (d) => d.toISOString()\nexport const e = (d) => d['toISOString']()\nexport const f = (d) => d[\`toLocaleString\`]()\nexport const g = (d) => d[key]()\n`,
    'apps/web/src/features/billing/admin-row.tsx':
      'export const Row = ({ at }) => <td>{at.toLocaleString()}</td>\n',
    // 后台闭包里的 .ts 模块（接口返回、提交转换）不算显示
    'apps/web/src/features/admin/time.ts': 'export const iso = (d) => d.toISOString()\n',
    'plugins/demo/routes/admin/demo.tsx': 'export const b = (d) => d.toLocaleDateString()\n',
    // 站点页面不归这条检查
    'apps/web/src/routes/app/usage.tsx': 'export const c = (d) => d.toLocaleString()\n',
  })
  const problems = checkAdminTimes(root)
  assert.equal(problems.length, 5, problems.join('\n'))
  assert.ok(problems.some((p) => p.startsWith('apps/web/src/routes/admin/audit.tsx:3:')))
  // 方括号字符串访问同样拦；变量下标认不出方法名，不报
  assert.ok(problems.some((p) => p.startsWith('apps/web/src/routes/admin/audit.tsx:4:')))
  assert.ok(problems.some((p) => p.startsWith('apps/web/src/routes/admin/audit.tsx:5:')))
  assert.ok(problems.some((p) => p.startsWith('apps/web/src/features/billing/admin-row.tsx:1:')))
  assert.ok(problems.some((p) => p.startsWith('plugins/demo/routes/admin/demo.tsx:1:')))
  assert.ok(problems.every((p) => p.includes('formatDateTime')))
})

test('本仓库通过', () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  assert.deepEqual(checkAdminCopy(root), [])
})
