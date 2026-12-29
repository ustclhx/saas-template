import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { checkEntryGuards, inPathnameScope, inScope } from './check-entry-guards.mjs'

async function check(t, files) {
  const root = await mkdtemp(join(tmpdir(), 'entry-guards-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [path, source] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), source)
  }
  return checkEntryGuards(root, Object.keys(files))
}

// 仓库历史上出现过的写法（#587 前）与其他常见变体
const HANDWRITTEN = [
  // biome-ignore lint/suspicious/noTemplateCurlyInString: 样例是被检查的源码文本
  'if (import.meta.url === `file://${process.argv[1]}`) main()',
  "if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main()",
  'if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()',
  'if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) main()',
  'if (process.argv[1] && resolve(process.argv[1]) === new URL(import.meta.url).pathname) main()',
  'if (process.argv[1] !== fileURLToPath(import.meta.url)) process.exit(0)',
  'if (process.argv.at(1) == import.meta.filename) main()',
  'if (import.meta.url.endsWith(process.argv[1])) main()',
  // 跨行
  'if (\n  process.argv[1] &&\n  realpathSync(process.argv[1]) ===\n    realpathSync(fileURLToPath(import.meta.url))\n) {\n  main()\n}',
  // 经中间变量
  'const self = fileURLToPath(import.meta.url)\nconst entry = resolve(process.argv[1])\nif (entry === self) main()',
  'const [, script] = process.argv\nif (script && pathToFileURL(script).href === import.meta.url) main()',
  // Node 22 不支持
  'if (import.meta.main) main()',
]

test('报出各种手写入口判断，行号指向比较处', async (t) => {
  const files = Object.fromEntries(
    HANDWRITTEN.map((source, index) => [`scripts/sub/entry-${index}.mjs`, source]),
  )
  const all = await check(t, files)
  const errors = all.filter((item) => item.rule !== 'url-pathname')
  assert.deepEqual(
    errors.map((item) => item.path),
    Object.keys(files),
  )
  // 用 URL 的 pathname 比较的入口判断同时命中 pathname 规则
  assert.deepEqual(
    all.filter((item) => item.rule === 'url-pathname').map((item) => item.path),
    ['scripts/sub/entry-4.mjs'],
  )
  assert.equal(errors.find((item) => item.path === 'scripts/sub/entry-8.mjs')?.line, 3)
  assert.equal(errors.find((item) => item.path === 'scripts/sub/entry-9.mjs')?.line, 3)
  assert.match(errors[0].message, /isMain/)
})

test('检查范围包含脚本、应用与包的源码、插件与部署目录，各种扩展名', async (t) => {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: 样例是被检查的源码文本
  const source = 'if (import.meta.url === `file://${process.argv[1]}`) main()'
  const files = {
    'apps/web/scripts/a.mjs': source,
    'apps/jobs/scripts/nested/b.ts': source,
    'packages/ui/scripts/c.js': source,
    'packages/billing/scripts/d.mts': source,
    'apps/web/src/node/bootstrap.ts': source,
    'packages/evals/src/cli.ts': source,
    'plugins/studio/src/e.tsx': source,
    'deploy/selfhost/f.mjs': source,
  }
  const errors = await check(t, files)
  assert.deepEqual(
    errors.map((item) => item.path),
    Object.keys(files),
  )
})

test('使用 isMain、普通参数读取、注释与字符串中的写法都通过', async (t) => {
  const errors = await check(t, {
    'scripts/a.mjs':
      "import { isMain } from './lib/is-main.mjs'\nif (isMain(import.meta.url)) main()",
    'scripts/b.mjs':
      "import { isMain } from './lib/is-main.mjs'\nif (isMain(import.meta.url, process.argv[1])) main()",
    'scripts/c.mjs':
      "const root = resolve(process.argv[2] ?? resolve(import.meta.dirname, '..'))\nconst out = new URL('../dist/', import.meta.url)\nconsole.log(basename(process.argv[1]), root, out)",
    'scripts/d.mjs':
      // biome-ignore lint/suspicious/noTemplateCurlyInString: 样例是被检查的源码文本
      "// 旧写法 import.meta.url === `file://${process.argv[1]}` 已删除\nconst doc = 'import.meta.url === pathToFileURL(process.argv[1]).href'\nconsole.log(doc, import.meta.url)",
    'scripts/e.mjs': 'if (process.argv[1] === "--help") usage()\nconsole.log(import.meta.url)',
  })
  assert.deepEqual(errors, [])
})

test('范围外与豁免文件不检查', () => {
  assert.equal(inScope('scripts/lib/is-main.mjs'), false)
  assert.equal(inScope('scripts/check-entry-guards.test.mjs'), false)
  assert.equal(inScope('apps/web/.output/server/index.mjs'), false)
  assert.equal(inScope('scripts/lib/is-main.d.mts'), false)
  assert.equal(inScope('apps/web/scripts/node_modules/x/index.js'), false)
  assert.equal(inScope('scripts/lib/is-main.test.mjs'), true)
  assert.equal(inScope('packages/ui/scripts/generate-type-scale.mjs'), true)
})

// 把 import.meta.url 构造的 URL 的 pathname 当路径（#591 前仓库中的写法与其他常见变体）
const PATHNAME = [
  "const root = new URL('..', import.meta.url).pathname",
  'const self = new URL(import.meta.url).pathname',
  "readFileSync(new URL('./fixture.json', import.meta.url).pathname)",
  // 跨行、括号与类型断言
  "const dir = (\n  new URL(\n    '../dist/',\n    import.meta.url,\n  ) as URL\n).pathname",
  // 经中间变量
  "const base = new URL('../', import.meta.url)\nconst out = new URL('out/', base)\nconst path = out.pathname",
  "const here = import.meta.url\nconst path = new URL('.', here).pathname",
  "const { pathname } = new URL('../', import.meta.url)",
  "const path = new URL('.', import.meta.url)['pathname']",
  "const path = new URL(import.meta.resolve('./x.json')).pathname",
]

test('报出 import.meta.url 构造的 URL 的 pathname，覆盖应用、包、插件、测试与配置', async (t) => {
  const dirs = [
    'scripts/a.mjs',
    'apps/web/e2e/b.spec.ts',
    'apps/web/vitest.config.ts',
    'packages/db/test/c.ts',
    'plugins/studio/src/d.tsx',
    'apps/web/src/e.cts',
    'scripts/f.js',
    'apps/jobs/test/g.mts',
    'packages/ui/test/h.jsx',
  ]
  const files = Object.fromEntries(PATHNAME.map((source, index) => [dirs[index], source]))
  const errors = await check(t, files)
  assert.deepEqual(
    errors.map((item) => item.path),
    Object.keys(files),
  )
  assert.ok(errors.every((item) => item.rule === 'url-pathname'))
  assert.match(errors[0].message, /fileURLToPath/)
  assert.equal(errors.find((item) => item.path === 'apps/web/src/e.cts')?.line, 2)
  assert.equal(errors.find((item) => item.path === 'plugins/studio/src/d.tsx')?.line, 3)
})

test('fileURLToPath、页面 URL 的 pathname、注释与字符串中的写法都通过', async (t) => {
  const errors = await check(t, {
    'scripts/a.mjs':
      "import { fileURLToPath } from 'node:url'\nconst root = fileURLToPath(new URL('..', import.meta.url))",
    'apps/web/e2e/b.spec.ts':
      "const slug = new URL(page.url()).pathname.split('/')[2]\nconst here = new URL('.', import.meta.url)\nconsole.log(slug, here.href)",
    'apps/web/src/c.ts':
      'export const path = (request: Request) => new URL(request.url).pathname\nconsole.log(import.meta.url)',
    'packages/db/test/d.ts':
      '// 旧写法 new URL(\'..\', import.meta.url).pathname 已删除\nconst doc = "new URL(import.meta.url).pathname"\nconsole.log(doc)',
    'apps/web/src/e.tsx':
      "export const Link = () => <a href={new URL('/x', base).pathname}>{import.meta.env.MODE}</a>",
  })
  assert.deepEqual(errors, [])
})

test('pathname 规则覆盖全部源码，跳过依赖、构建产物与声明文件', () => {
  assert.equal(inPathnameScope('apps/web/e2e/fixtures.ts'), true)
  assert.equal(inPathnameScope('plugins/studio/src/x.tsx'), true)
  assert.equal(inPathnameScope('packages/db/test/global-setup.ts'), true)
  assert.equal(inPathnameScope('scripts/lib/is-main.mjs'), true)
  assert.equal(inPathnameScope('apps/web/node_modules/x/index.js'), false)
  assert.equal(inPathnameScope('apps/web/dist/server.js'), false)
  assert.equal(inPathnameScope('apps/web/src/env.d.ts'), false)
  assert.equal(inPathnameScope('docs/README.md'), false)
})

test('当前仓库全部通过', async () => {
  const root = resolve(import.meta.dirname, '..')
  const paths = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], {
    cwd: root,
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean)
  assert.deepEqual(await checkEntryGuards(root, paths), [])
})
