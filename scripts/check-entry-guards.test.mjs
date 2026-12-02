import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { checkEntryGuards, inScope } from './check-entry-guards.mjs'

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
  const errors = await check(t, files)
  assert.deepEqual(
    errors.map((item) => item.path),
    Object.keys(files),
  )
  assert.equal(errors.find((item) => item.path === 'scripts/sub/entry-8.mjs')?.line, 3)
  assert.equal(errors.find((item) => item.path === 'scripts/sub/entry-9.mjs')?.line, 3)
  assert.match(errors[0].message, /isMain/)
})

test('检查范围包含 apps/*/scripts 与 packages/*/scripts，各种扩展名', async (t) => {
  // biome-ignore lint/suspicious/noTemplateCurlyInString: 样例是被检查的源码文本
  const source = 'if (import.meta.url === `file://${process.argv[1]}`) main()'
  const files = {
    'apps/web/scripts/a.mjs': source,
    'apps/jobs/scripts/nested/b.ts': source,
    'packages/ui/scripts/c.js': source,
    'packages/billing/scripts/d.mts': source,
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
  assert.equal(inScope('apps/web/src/node/bootstrap.ts'), false)
  assert.equal(inScope('packages/evals/src/cli.ts'), false)
  assert.equal(inScope('apps/web/scripts/node_modules/x/index.js'), false)
  assert.equal(inScope('scripts/lib/is-main.test.mjs'), true)
  assert.equal(inScope('packages/ui/scripts/generate-type-scale.mjs'), true)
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
