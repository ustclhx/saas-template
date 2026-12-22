import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import {
  isScanned,
  LOADER,
  listFiles,
  loaderNamespaces,
  pvuvSlotProblems,
  run,
} from './check-pvuv-slot.mjs'

test('可渲染源码与内容中的 data-pvuv-slot 被拦住，报错写明原因与改法', () => {
  const problems = pvuvSlotProblems([
    { path: 'apps/web/src/components/ad.tsx', text: '<div data-pvuv-slot="top" />' },
    { path: 'apps/web/content/blog/a.mdx', text: '<div DATA-PVUV-SLOT></div>' },
    { path: 'plugins/studio/x.ts', text: "el.dataset.pvuvSlot = 'a'" },
    { path: 'plugins/studio/y.ts', text: "el.dataset .pvuvSlot = 'a'" },
    { path: 'plugins/studio/z.ts', text: "el.dataset[ 'pvuvSlot' ] = 'a'" },
    { path: 'packages/ui/src/ok.tsx', text: '<div data-slot="card" data-ad-slot="x" />' },
  ])
  assert.equal(problems.length, 5)
  assert.match(problems[0], /fs\.js/)
  assert.match(problems[0], /改法/)
})

test('只认属性位置的完整属性名：标签属性、属性名字符串、选择器', () => {
  for (const text of [
    '<aside\n  className="x"\n  onClick={() => go()}\n  data-pvuv-slot\n/>',
    '<div data-pvuv-slot>',
    "el.setAttribute('data-pvuv-slot', 'top')",
    'const props = { "data-pvuv-slot": "top" }',
    "document.querySelector('[data-pvuv-slot]')",
    'const sel = \'[ data-pvuv-slot="top"]\'',
  ])
    assert.equal(pvuvSlotProblems([{ path: 'apps/web/src/a.tsx', text }]).length, 1, text)
})

test('R2 回归：前面属性带比较或嵌套元素、无插值模板字面量的 setAttribute 仍被拦下', () => {
  for (const text of [
    '<div a={b > c} data-pvuv-slot="top" />',
    '<Card icon={<Icon size={2} />} data-pvuv-slot />',
    '<div onClick={() => (x > 1 ? f() : g())}\n  title="a > b"\n  data-pvuv-slot\n>',
    "<Outer><Inner a={n > 0} data-pvuv-slot='x' /></Outer>",
    'el.setAttribute(`data-pvuv-slot`, "top")',
    'el.toggleAttribute( `data-pvuv-slot` )',
  ])
    assert.equal(pvuvSlotProblems([{ path: 'apps/web/src/a.tsx', text }]).length, 1, text)
  // 带插值的模板字面量是运行时拼出的属性名，不在覆盖范围内；正文里的模板字面量也不报
  assert.deepEqual(
    pvuvSlotProblems([
      { path: 'apps/web/src/a.tsx', text: 'el.setAttribute(`data-$' + '{ns}-slot`, "top")' },
      { path: 'apps/web/src/b.tsx', text: '<div a={b > c} data-pvuv-slot-label />' },
    ]),
    [],
  )
})

test('更长的属性名与正文里的字样不报', () => {
  for (const text of [
    '<div data-pvuv-slot-label="x" />',
    "el.setAttribute('data-pvuv-slots', 'a')",
    "document.querySelector('[data-pvuv-slot-label]')",
    'el.dataset.pvuvSlotLabel = 1',
    '本站不使用 data-pvuv-slot 标记，它会触发广告脚本。',
    '<p>不要写 data-pvuv-slot 属性</p>',
    '{"hint":"data-pvuv-slot 是 pvuv 广告位标记"}',
    '行内代码 `data-pvuv-slot` 只是说明文字',
  ])
    assert.deepEqual(pvuvSlotProblems([{ path: 'apps/web/content/a.mdx', text }]), [], text)
})

test('命名空间只认 setAttribute 字面量写法，其他写法直接报错', () => {
  const { namespaces } = loaderNamespaces("script.setAttribute('data-ns', 'xx1')")
  assert.deepEqual(namespaces, ['pvuv', 'xx1'])
  assert.equal(
    pvuvSlotProblems([{ path: 'apps/web/src/a.tsx', text: '<i data-xx1-slot />' }], namespaces)
      .length,
    1,
  )
  for (const text of [
    "script.setAttribute('data-ns', ns)",
    "script.setAttribute('DATA-NS', 'xx1')",
    "script.dataset.ns = 'xx1'",
    "script.dataset['ns'] = 'xx1'",
    "Object.assign(script, { 'data-ns': 'xx1' })",
  ])
    assert.match(loaderNamespaces(text).problems.join(), /命名空间/, text)
  assert.deepEqual(loaderNamespaces('script.defer = true'), { namespaces: ['pvuv'], problems: [] })
  // 注释里提到 data-ns 或 setAttribute 写法都不算配置
  assert.deepEqual(
    loaderNamespaces(
      "// 不设 data-ns；要设时写 script.setAttribute('data-ns', 'xx1')\n/* dataset.ns 不用 */\nconst u = 'https://www.pvuv.ai/f.js'",
    ),
    { namespaces: ['pvuv'], problems: [] },
  )
})

test('扫描范围：含 content-collections.ts 与 public 下的 js/html，不扫测试、夹具、脚本与说明文件', () => {
  assert.equal(isScanned('apps/web/src/routes/index.tsx'), true)
  assert.equal(isScanned('apps/web/content/blog/en/a.mdx'), true)
  assert.equal(isScanned('apps/web/content/legal/en/terms.md'), true)
  assert.equal(isScanned('apps/web/content-collections.ts'), true)
  assert.equal(isScanned('apps/web/public/verify.html'), true)
  assert.equal(isScanned('apps/web/public/app.js'), true)
  assert.equal(isScanned('apps/web/public/_headers'), false)
  assert.equal(isScanned('apps/web/public/fonts/a.woff.bin'), false)
  assert.equal(isScanned('apps/web/src/features/a.test.ts'), false)
  assert.equal(isScanned('apps/web/src/features/seo/README.md'), false)
  assert.equal(isScanned('packages/ui/UPSTREAM.md'), false)
  assert.equal(isScanned('packages/ui/scripts/generate-type-scale.mjs'), false)
  assert.equal(isScanned('packages/ui/test/chat.test.tsx'), false)
  assert.equal(isScanned('plugins/studio/tests/a.ts'), false)
  assert.equal(isScanned('plugins/studio/dist/index.js'), false)
  assert.equal(isScanned('packages/ui/node_modules/x/index.js'), false)
  assert.equal(isScanned('apps/web/e2e/pvuv.spec.ts'), false)
  assert.equal(isScanned('apps/web/src/__fixtures__/a.json'), false)
  assert.equal(isScanned('plugins/media/fixtures/a.json'), false)
  assert.equal(isScanned('scripts/check-pvuv-slot.mjs'), false)
})

test('git 实际枚举：排除说明文件、脚本、测试、e2e、夹具、构建产物，包含 public 下的 js', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'pvuv-slot-ls-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const files = [
    'apps/web/src/routes/index.tsx',
    'apps/web/public/widget.js',
    'apps/web/public/verify.html',
    'apps/web/public/_headers',
    'packages/ui/UPSTREAM.md',
    'packages/ui/src/card.tsx',
    'packages/ui/scripts/gen.mjs',
    'plugins/studio/tests/a.ts',
    'plugins/studio/test/b.test.ts',
    'apps/web/e2e/a.spec.ts',
    'apps/web/src/__fixtures__/a.json',
    'plugins/studio/dist/index.js',
    'scripts/check.mjs',
    'apps/web/src/features/legal/fragment.html',
    'apps/web/content/emails/snippet.html',
    'plugins/studio/src/embed.html',
    'packages/ui/src/fragments/ad.html',
    'packages/ui/package.json',
    'packages/ui/tsconfig.json',
    'plugins/studio/tsconfig.build.json',
    'plugins/studio/vitest.config.ts',
    'packages/ui/tools/contrast.mjs',
    'plugins/admin-mcp/src/web/tools/audit.ts',
  ]
  for (const path of files) {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), '')
  }
  execFileSync('git', ['init', '-q'], { cwd: repo })
  execFileSync('git', ['add', '-A', '-f'], { cwd: repo })
  assert.deepEqual(listFiles(repo).sort(), [
    'apps/web/content/emails/snippet.html',
    'apps/web/public/verify.html',
    'apps/web/public/widget.js',
    'apps/web/src/features/legal/fragment.html',
    'apps/web/src/routes/index.tsx',
    'packages/ui/src/card.tsx',
    'packages/ui/src/fragments/ad.html',
    'plugins/admin-mcp/src/web/tools/audit.ts',
    'plugins/studio/src/embed.html',
  ])
})

test('模板特有目录：插件入口、插件路由与文案、共享 UI、web 文案都在扫描范围', () => {
  assert.equal(isScanned('plugins/studio/plugin.ts'), true)
  assert.equal(isScanned('plugins/agents/routes/agents.$id.tsx'), true)
  assert.equal(isScanned('plugins/media/src/components/gallery.tsx'), true)
  assert.equal(isScanned('plugins/studio/messages/en.json'), true)
  assert.equal(isScanned('plugins/admin-mcp/messages-admin/zh.json'), true)
  assert.equal(isScanned('packages/ui/src/components/card.tsx'), true)
  assert.equal(isScanned('apps/web/messages/en.json'), true)
  assert.equal(isScanned('apps/web/messages-admin/zh.json'), true)
  assert.equal(isScanned('plugins/studio/test/slot.test.ts'), false)
  assert.equal(isScanned('packages/email/src/templates/welcome.tsx'), false)
  assert.equal(
    pvuvSlotProblems([
      { path: 'plugins/studio/plugin.ts', text: "el.setAttribute('data-pvuv-slot', 'a')" },
      { path: 'plugins/agents/routes/index.tsx', text: '<aside data-pvuv-slot />' },
      { path: 'plugins/studio/messages/en.json', text: '{"ad":"<div data-pvuv-slot></div>"}' },
      { path: 'packages/ui/src/components/ad.tsx', text: '<div data-pvuv-slot="x" />' },
      { path: 'apps/web/messages/en.json', text: '{"ad":"<i data-pvuv-slot></i>"}' },
    ]).length,
    5,
  )
})

test('实际枚举：中文路径的已提交文件也被扫描，含标记时检查失败', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'pvuv-slot-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const write = (path, text) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), text)
  }
  write(LOADER, 'script.defer = true')
  write('apps/web/src/routes/每日运势.tsx', 'export const A = () => <div data-pvuv-slot="a" />')
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' })
  git('init', '-q')
  git('add', '-A')
  const errors = []
  assert.equal(run({ cwd: repo, log: () => {}, error: (m) => errors.push(m) }), 1)
  assert.match(errors.join(), /每日运势\.tsx/)
})
