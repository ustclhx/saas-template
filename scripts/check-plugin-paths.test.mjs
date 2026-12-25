import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { advice, ownedPluginPaths, run, scan, scanTexts } from './check-plugin-paths.mjs'
import { routePathOf } from './plugins/route-paths.mjs'

test('路由文件名推出地址', () => {
  for (const [file, path] of [
    ['gallery/index.tsx', '/gallery'],
    ['gallery/remix.$slug.ts', '/gallery/remix/$slug'],
    ['(auth)/login.tsx', '/login'],
    ['admin/route.tsx', '/admin'],
    ['admin/index.lazy.tsx', '/admin'],
    ['_shell/works.tsx', '/works'],
    ['dev/ui_.reader.tsx', '/dev/ui/reader'],
    ['sitemap-gallery-{$page}[.]xml.ts', '/sitemap-gallery-{$page}.xml'],
    ['index.tsx', '/'],
    ['__root.tsx', null],
    ['-parts/card.tsx', null],
    ['gallery/index.test.tsx', null],
    ['gallery/readme.md', null],
  ])
    assert.equal(routePathOf(file), path, file)
  assert.equal(routePathOf('x.tsx', 'tools/demo'), '/tools/demo/x')
})

const owned = ownedPluginPaths(
  ['/', '/api/webhooks/stripe', '/app/$slug/chat', '/admin/users/$id'],
  [
    {
      plugin: 'demo',
      routes: [
        '/gallery',
        '/gallery/$slug',
        '/app/$id/tasks',
        '/app/$id/tasks/$taskId',
        '/api/webhooks/media/$provider',
        '/admin/users/$id',
        '/map-{$page}.xml',
      ],
    },
  ],
)

test('插件地址去掉与核心共有的部分，取到真正属于插件的那一段', () => {
  assert.deepEqual(
    owned.map(({ path }) => path),
    ['/gallery', '/app/$id/tasks', '/api/webhooks/media', '/map-{$page}.xml'],
  )
})

const hits = (code) => scanTexts({ 'apps/web/src/x.tsx': code }, owned).map(({ text }) => text)

test('各种写法的插件地址都算写死', () => {
  for (const code of [
    "path.startsWith('/gallery/')",
    "a === '/gallery'",
    'const u = `/gallery/${slug}`',
    'const u = `/${locale}/gallery/`',
    'const u = `${origin}/gallery?x=1`',
    "const u = 'https://example.com/gallery'",
    "const u = '/zh/gallery/'",
    'const r = /^\\/gallery\\//',
    'const a = <a href="/gallery">x</a>',
  ])
    assert.deepEqual(hits(code), ['/gallery'], code)
  assert.deepEqual(hits('const u = `/app/${encodeURIComponent(slug)}/tasks/${id}`'), [
    '/app/$id/tasks',
  ])
  assert.deepEqual(hits("to('/app/$slug/tasks')"), ['/app/$id/tasks'])
  assert.deepEqual(hits("x('/map-2.xml')"), ['/map-{$page}.xml'])
})

test('注释会随源码映射进产物，同样算；同一行只算一处', () => {
  assert.deepEqual(hits('// 画廊 /gallery/ 的说明'), ['/gallery'])
  assert.deepEqual(hits('/**\n * 见 `/gallery/x`\n */'), ['/gallery'])
  assert.deepEqual(hits("a('https://example.com/gallery') // /gallery"), ['/gallery'])
})

test('相近名字、模块路径与核心地址不算', () => {
  for (const code of [
    '// 画廊的说明 plugins/gallery/x.ts',
    "a('/gallery-evil/')",
    "a('/blog/gallery/')",
    "import x from '../gallery/x.ts'",
    "import x from '@web/gallery/x.ts'",
    "a('/api/webhooks/stripe')",
    "a('/app/$slug/chat')",
    "a('/admin/users/1')",
    "a('/map.xml')",
  ])
    assert.deepEqual(hits(code), [], code)
})

test('报错写清哪一行、哪个插件和怎么改', () => {
  const [hit] = scanTexts({ 'apps/web/src/x.ts': "\nconst a = '/gallery/'" }, owned)
  assert.match(
    advice(hit),
    /^apps\/web\/src\/x\.ts:2：.*demo 插件的地址 \/gallery.*移到 plugins\/demo.*plugins\*\.gen\.ts.*signInReturnPaths/,
  )
})

test('只扫核心源码；存量只许减少；衍生项目直接通过', async () => {
  const root = mkdtempSync(join(tmpdir(), 'plugin-paths-'))
  const write = (file, text) => {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  const commit = () => {
    git('add', '-A')
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'x')
    return git('rev-parse', 'HEAD')
  }
  const baseline = () =>
    JSON.parse(readFileSync(join(root, 'scripts/check-plugin-paths.baseline.json'), 'utf8')).files
  try {
    write(
      'plugins/demo/plugin.ts',
      "export default { id: 'demo', targets: ['node'], routes: { dir: 'routes', mount: '' } }",
    )
    write('plugins/demo/routes/gallery/index.tsx', "const own = '/gallery'")
    write('apps/web/src/routes/index.tsx', '')
    write('apps/web/src/a.test.ts', "x('/gallery')")
    write('apps/web/src/plugins.gen.ts', "x('/gallery')")
    write('apps/web/src/fixture.node.ts', "import { it } from 'vitest'\nit('/gallery')")
    write('apps/web/test/b.ts', "x('/gallery')")
    assert.deepEqual(await scan(root), [])
    git('init', '-q')
    const before = commit()

    write('packages/ui/src/c.ts', "x('/gallery')")
    assert.equal((await run(root)).length, 1)
    const freeze = (count) =>
      write(
        'scripts/check-plugin-paths.baseline.json',
        JSON.stringify({ files: { 'packages/ui/src/c.ts': { '/gallery': count } } }),
      )
    freeze(1)
    assert.deepEqual(await run(root), [])
    // 引入检查的合并请求：目标提交还没有基线
    assert.deepEqual(await run(root, ['--base', before]), [])

    const frozen = commit()
    write('packages/ui/src/c.ts', "x('/gallery')\nx('/gallery/a')")
    assert.equal((await run(root)).length, 2)
    freeze(2)
    assert.match((await run(root, ['--base', frozen]))[0], /记了 2 处，超过目标提交的 1 处/)
    await assert.rejects(run(root, ['--base', 'missing']), /读不到目标提交/)

    // 衍生项目：同样的代码直接通过，--base 也放行；模板误带 .template-base.json 时照查
    freeze(0)
    write('.template-base.json', '{}')
    assert.deepEqual(await run(root), [])
    assert.deepEqual(await run(root, ['--base', 'missing']), [])
    write('scripts/template-release.mjs', '')
    assert.equal((await run(root)).length, 2)
    freeze(1)

    write('packages/ui/src/c.ts', '')
    await run(root, ['--shrink-baseline'])
    assert.deepEqual(baseline(), {})
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
