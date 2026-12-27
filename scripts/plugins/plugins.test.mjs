import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { defineTemplateConfig } from '@saas/config'
import { globToRegExp } from '../check-turbo-inputs.mjs'
import { parseJsonc } from '../production/check-wrangler-envs.mjs'
import {
  GENERATED_FILES,
  generatePlugins,
  loadPluginManifests,
  NODE_PLUGIN_CONTRACTS,
  pluginMessageDirs,
  pluginRouteConfig,
  REPO_ROOT,
  renderPluginFiles,
  resolveEnabledPlugins,
} from './plugins.mjs'

const readTurbo = (app) =>
  parseJsonc(readFileSync(join(REPO_ROOT, 'apps', app, 'turbo.json'), 'utf8'))

/**
 * web 与 jobs 的 typecheck 先运行生成器：各自类型检查读到的生成文件必须是任务输出（缓存命中时才会恢复），
 * 又不能算作输入（否则生成前后任务哈希不同）。web 的测试导入 jobs 源码，因此要全部文件；jobs 只要自己的。
 */
function turboOutputProblems(read) {
  const ROOT = '$TURBO_ROOT$/'
  return ['web', 'jobs'].flatMap((app) => {
    const { inputs, outputs } = read(app).tasks.typecheck
    const dir = `apps/${app}/`
    const matcher = (glob) =>
      globToRegExp(glob.startsWith(ROOT) ? glob.slice(ROOT.length) : `${dir}${glob}`)
    const matches = (globs, file) =>
      globs.some((glob) => !glob.startsWith('!') && matcher(glob).test(file)) &&
      !globs.some((glob) => glob.startsWith('!') && matcher(glob.slice(1)).test(file))
    // 本应用目录由 $TURBO_DEFAULT$ 按 .gitignore 排除，只看写明的 glob
    const globs = inputs.filter((glob) => glob !== '$TURBO_DEFAULT$')
    return Object.values(GENERATED_FILES).flatMap((file) => {
      const own = file.startsWith(dir)
      const written = own ? file.slice(dir.length) : `${ROOT}${file}`
      return [
        ...((own || app === 'web') && !matches(outputs ?? [], file)
          ? [
              `apps/${app}/turbo.json：typecheck 的 outputs 加上 "${written}"，否则缓存命中后文件缺失`,
            ]
          : []),
        ...(matches(globs, file)
          ? [
              `apps/${app}/turbo.json：typecheck 的 inputs 排除 "!${written}"，否则生成后任务哈希改变`,
            ]
          : []),
      ]
    })
  })
}

let root
const app = { name: 'T', url: 'https://example.com', supportEmail: 'a@example.com' }
const config = (plugins) => defineTemplateConfig({ app, plugins })

// both：两目标，全部入口与绑定；cfonly：仅 Cloudflare，带路由与文案
const both = {
  id: 'both',
  targets: ['cloudflare', 'node'],
  entries: {
    web: 'src/web.ts',
    worker: 'src/worker.ts',
    jobs: 'src/jobs.ts',
    webNode: 'src/web-node.ts',
    jobsNode: 'src/jobs-node.ts',
  },
  bindings: {
    web: [{ name: 'BOTH_WORKFLOW', kind: 'workflow', className: 'BothWorkflow' }],
    jobs: [{ name: 'AI', kind: 'ai', optional: true }],
  },
}
const cfOnly = {
  id: 'cf-only',
  targets: ['cloudflare'],
  routes: { dir: 'routes', mount: '' },
  messages: 'messages',
  entries: { web: 'src/web.ts', worker: 'src/worker.ts' },
  bindings: { web: [{ name: 'AGENT', kind: 'durable_object', className: 'Agent' }] },
}

function writePlugin(manifest) {
  const dir = join(root, 'plugins', manifest.id)
  for (const path of [
    ...Object.values(manifest.entries ?? {}),
    ...(manifest.routes ? [`${manifest.routes.dir}/x.tsx`] : []),
    ...(manifest.messages ? [`${manifest.messages}/en/x.json`] : []),
  ]) {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), '')
  }
  // 清单不导入 @saas/config：definePlugin 只做校验并原样返回
  writeFileSync(join(dir, 'plugin.ts'), `export default ${JSON.stringify(manifest)}\n`)
  return dir
}

function writeNodeContracts(dir) {
  for (const path of Object.values(NODE_PLUGIN_CONTRACTS)) {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), '')
  }
}

before(() => {
  root = mkdtempSync(join(tmpdir(), 'saas-plugins-'))
  writePlugin(both)
  writePlugin(cfOnly)
  writeNodeContracts(root)
})
after(() => rmSync(root, { recursive: true, force: true }))

test('读取 plugins/*/plugin.ts，按 id 排序；目录名须与 id 一致', async () => {
  const loaded = await loadPluginManifests(root)
  assert.deepEqual(
    loaded.map(({ manifest }) => manifest.id),
    ['both', 'cf-only'],
  )
  const bad = mkdtempSync(join(tmpdir(), 'saas-plugins-bad-'))
  try {
    mkdirSync(join(bad, 'plugins/other'), { recursive: true })
    writeFileSync(join(bad, 'plugins/other/plugin.ts'), 'export default { id: "nope" }\n')
    await assert.rejects(
      loadPluginManifests(bad),
      /plugins\/other\/plugin\.ts: default export id must be other/,
    )
  } finally {
    rmSync(bad, { recursive: true, force: true })
  }
})

test('启用：生成文件导入启用插件入口，Worker / jobs 原样导出具名类，绑定随注册传给运行时校验', async () => {
  const loaded = await loadPluginManifests(root)
  const notices = []
  const { files, excluded } = await generatePlugins({
    root,
    config: config({ both: {}, 'cf-only': {} }),
    loaded,
    write: false,
    notify: (message) => notices.push(message),
  })
  const web = files[GENERATED_FILES.web]
  assert.match(web, /import bothWeb from '\.\.\/\.\.\/\.\.\/plugins\/both\/src\/web\.ts'/)
  assert.match(web, /import cfOnlyWeb from '\.\.\/\.\.\/\.\.\/plugins\/cf-only\/src\/web\.ts'/)
  assert.match(web, /\{ id: 'both', entry: bothWeb \},\n {2}\{ id: 'cf-only', entry: cfOnlyWeb \},/)
  const worker = files[GENERATED_FILES.worker]
  assert.match(worker, /export \* from '\.\.\/\.\.\/\.\.\/plugins\/cf-only\/src\/worker\.ts'/)
  assert.match(
    worker,
    /\{ id: 'cf-only', entry: cfOnlyWorker, bindings: \[\{ name: 'AGENT', kind: 'durable_object' \}\] \}/,
  )
  const jobs = files[GENERATED_FILES.jobs]
  assert.match(jobs, /export \* from '\.\.\/\.\.\/\.\.\/plugins\/both\/src\/jobs\.ts'/)
  assert.match(jobs, /bindings: \[\{ name: 'AI', kind: 'ai', optional: true \}\]/)
  assert.match(files[GENERATED_FILES.styles], /@source "\.\.\/\.\.\/\.\.\/\.\.\/plugins\/cf-only";/)
  // Node 产物排除仅 Cloudflare 的插件并提示
  for (const file of [
    GENERATED_FILES.webNode,
    GENERATED_FILES.webNodeServer,
    GENERATED_FILES.jobsNode,
    GENERATED_FILES.signInNode,
    GENERATED_FILES.stylesNode,
  ])
    assert.doesNotMatch(files[file], /cf-only|cfOnly/, file)
  assert.match(
    files[GENERATED_FILES.webNodeServer],
    /const nodePlugins[^\n]*\n {2}\{ id: 'both', entry: bothWebNode \}/,
  )
  // 别名目标会被浏览器代码导入：只能有 web 入口，不能带 Node 服务端入口
  assert.doesNotMatch(files[GENERATED_FILES.webNode], /WebNode|nodePlugins|webNode/)
  assert.match(files[GENERATED_FILES.jobsNode], /\{ id: 'both', entry: bothJobsNode \}/)
  // Node 入口类型来自 node/plugins.ts，共用契约不含 Node 配置类型
  assert.match(
    files[GENERATED_FILES.webNodeServer],
    /import type \{ WebNodePluginRegistration \} from '\.\/node\/plugins\.ts'/,
  )
  assert.match(
    files[GENERATED_FILES.webNode],
    /import type \{ WebPluginRegistration \} from '\.\/features\/plugins\/contract\.ts'/,
  )
  assert.deepEqual(
    excluded.map(({ manifest }) => manifest.id),
    ['cf-only'],
  )
  assert.deepEqual(notices, [
    '[plugins] 插件 cf-only 仅支持 Cloudflare，selfhost（Node）构建已排除',
  ])
})

test('关闭：生成文件不含任何插件导入，注册列表为空', async () => {
  const loaded = await loadPluginManifests(root)
  const plugins = resolveEnabledPlugins(config({}), loaded)
  const files = renderPluginFiles(root, plugins)
  for (const [path, content] of Object.entries(files)) {
    assert.doesNotMatch(content, /plugins\/(both|cf-only)/, path)
    if (path.endsWith('.ts')) assert.match(content, /= \[\]\n/, path)
  }
})

test('Studio 启停控制 Cloudflare 与 Node 的注册入口和文案', async () => {
  const loaded = await loadPluginManifests()
  const options = { root, loaded, write: false }
  const enabled = await generatePlugins({ ...options, config: config({ media: {}, studio: {} }) })
  const disabled = await generatePlugins({ ...options, config: config({ media: {} }) })

  assert.match(enabled.files[GENERATED_FILES.web], /id: 'studio', entry: studioWeb\b/)
  assert.match(enabled.files[GENERATED_FILES.worker], /id: 'studio', entry: studioWorker\b/)
  assert.match(enabled.files[GENERATED_FILES.webNode], /id: 'studio', entry: studioWeb\b/)
  assert.match(enabled.files[GENERATED_FILES.webNodeServer], /id: 'studio', entry: studioWebNode\b/)

  for (const [path, content] of Object.entries(disabled.files)) {
    assert.doesNotMatch(content, /plugins\/studio\b|id: 'studio'/, path)
  }

  const messages = join(REPO_ROOT, 'plugins/studio/messages')
  for (const target of ['cloudflare', 'node']) {
    assert.ok(pluginMessageDirs(enabled.plugins, target).includes(messages), target)
    assert.ok(!pluginMessageDirs(disabled.plugins, target).includes(messages), target)
  }
})

test('登录回跳前缀：只汇总启用且支持该目标的插件，生成文件不导入插件代码', async () => {
  const [bothPlugin, cfOnlyPlugin] = await loadPluginManifests(root)
  const loaded = [
    { ...bothPlugin, manifest: { ...bothPlugin.manifest, signInReturnPaths: ['/b/', '/a/'] } },
    { ...cfOnlyPlugin, manifest: { ...cfOnlyPlugin.manifest, signInReturnPaths: ['/x/'] } },
  ]
  const render = (plugins) => {
    const files = renderPluginFiles(root, resolveEnabledPlugins(config(plugins), loaded))
    return [files[GENERATED_FILES.signIn], files[GENERATED_FILES.signInNode]]
  }
  const [web, node] = render({ both: {}, 'cf-only': {} })
  assert.match(web, /signInReturnPaths: readonly string\[\] = \['\/a\/', '\/b\/', '\/x\/'\]\n$/)
  assert.match(node, /signInReturnPaths: readonly string\[\] = \['\/a\/', '\/b\/'\]\n$/)
  for (const content of [web, node]) assert.doesNotMatch(content, /import/)
  for (const content of render({})) assert.match(content, /= \[\]\n$/)
})

test('Studio 声明画廊；停用后 Cloudflare 与 Node 的登录回跳清单都没有它', async () => {
  const loaded = await loadPluginManifests()
  const options = { root, loaded, write: false }
  const enabled = await generatePlugins({ ...options, config: config({ media: {}, studio: {} }) })
  const disabled = await generatePlugins({ ...options, config: config({ media: {} }) })
  for (const file of [GENERATED_FILES.signIn, GENERATED_FILES.signInNode]) {
    assert.match(enabled.files[file], /= \['\/gallery\/'\]\n$/)
    assert.match(disabled.files[file], /= \[\]\n$/)
  }
})

test('登录回跳前缀写错、与核心地址冲突或不是本插件的页面时，生成报错并说明怎么改', async () => {
  const fixture = mkdtempSync(join(tmpdir(), 'saas-plugins-sign-in-'))
  try {
    const dir = join(fixture, 'plugins/cf-only')
    for (const file of [
      'apps/web/src/routes/(auth)/login.tsx',
      'apps/web/src/routes/api/health.ts',
      'apps/web/src/routes/admin/index.tsx',
      'plugins/cf-only/routes/works/$slug.tsx',
      'plugins/cf-only/routes/api/works/list.ts',
    ]) {
      mkdirSync(join(fixture, file, '..'), { recursive: true })
      writeFileSync(join(fixture, file), '')
    }
    const generate = (signInReturnPaths) =>
      generatePlugins({
        root: fixture,
        config: config({ 'cf-only': {} }),
        loaded: [
          {
            manifest: {
              id: 'cf-only',
              targets: ['cloudflare'],
              routes: { dir: 'routes', mount: '' },
              signInReturnPaths,
            },
            dir,
          },
        ],
        write: false,
        notify: () => {},
      })
    const { files } = await generate(['/works/'])
    assert.match(files[GENERATED_FILES.signIn], /= \['\/works\/'\]/)
    for (const path of [
      '/',
      '//',
      '',
      'works/',
      '/works',
      '//works/',
      '/works//x/',
      '/works/*/',
      '/works/$slug/',
      '/works/../',
      '/./',
      '/works%2f/',
      '/works\\/',
      '/works/?a=/',
      '/works/#/',
      "/works'/",
      '/works/\n',
      7,
    ])
      await assert.rejects(
        generate([path]),
        /signInReturnPaths has invalid prefix .*starts and ends/,
      )
    await assert.rejects(generate('/works/'), /signInReturnPaths must be a list/)
    for (const path of ['/api/', '/api/works/', '/admin/', '/login/'])
      await assert.rejects(generate([path]), /与核心地址 \/(api|admin|login) 冲突：.*删掉这一条/)
    for (const path of ['/other/', '/wor/', '/Works/'])
      await assert.rejects(generate([path]), /不对应本插件的任何页面：改成 routes 目录里/)
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})

test('登录回跳前缀只能是本插件独占的地址：语言前缀、核心地址的大小写变体、其他插件的页面都拦下', async () => {
  const fixture = mkdtempSync(join(tmpdir(), 'saas-plugins-sign-in-owner-'))
  const write = (file) => {
    mkdirSync(join(fixture, file, '..'), { recursive: true })
    writeFileSync(join(fixture, file), '')
  }
  let cases = 0
  // pages：插件 id → 路由文件；声明方固定为 mine，每个用例都带与声明匹配的路由文件，拦下的只能是归属规则
  const generate = async (prefix, pages, { enabled = Object.keys(pages), i18n, seo } = {}) => {
    const dir = `plugins-${++cases}`
    const loaded = Object.entries(pages).map(([id, files]) => {
      for (const file of files) write(`${dir}/${id}/routes/${file}`)
      return {
        dir: join(fixture, dir, id),
        manifest: {
          id,
          targets: ['cloudflare', 'node'],
          routes: { dir: 'routes', mount: '' },
          ...(id === 'mine' ? { signInReturnPaths: [prefix] } : {}),
        },
      }
    })
    const plugins = Object.fromEntries(enabled.map((id) => [id, {}]))
    const { files } = await generatePlugins({
      root: fixture,
      config: defineTemplateConfig({ app, plugins, i18n, seo }),
      loaded,
      write: false,
    })
    return files[GENERATED_FILES.signIn]
  }
  try {
    write('apps/web/src/routes/api/health.ts')
    write('apps/web/src/routes/admin/index.tsx')

    const locale = (id) => new RegExp(`以语言前缀 /${id}/ 开头：改成不带语言前缀.*自动处理`)
    const i18n = { locales: ['en', 'zh-Hant'], defaultLocale: 'en' }
    for (const [prefix, file, id] of [
      ['/zh-hant/', 'zh-hant/help.tsx', 'zh-hant'],
      ['/zh-Hant/help/', 'zh-Hant/help.tsx', 'zh-hant'],
      ['/en/', 'en/help.tsx', 'en'],
    ])
      for (const enabled of [true, false])
        await assert.rejects(
          generate(prefix, { mine: [file] }, { i18n: { ...i18n, enabled } }),
          locale(id),
        )
    // 多站点：语言只由另一个站点服务时同样拦下
    const seo = { linking: { sites: [{ locales: ['en'] }, { locales: ['zh-Hant'] }] } }
    await assert.rejects(
      generate('/zh-hant/', { mine: ['zh-hant/help.tsx'] }, { i18n, seo }),
      locale('zh-hant'),
    )
    // 没有配置的语言不占地址
    assert.match(await generate('/zh/', { mine: ['zh/help.tsx'] }, { i18n }), /= \['\/zh\/'\]/)

    for (const [prefix, file] of [
      ['/API/', 'API/help.tsx'],
      ['/Admin/', 'Admin/help.tsx'],
    ])
      await assert.rejects(generate(prefix, { mine: [file] }), /与核心地址 \/(api|admin) 冲突/)

    for (const [prefix, own, other, page] of [
      ['/resources/', 'resources/guides/index.tsx', 'resources/support.tsx', '/resources/support'],
      ['/resources/', 'resources/guides/index.tsx', 'Resources/Support.tsx', '/Resources/Support'],
      ['/resources/', 'resources/guides/index.tsx', 'resources/index.tsx', '/resources'],
      ['/resources/', 'resources/guides/index.tsx', 'resources/$id.tsx', '/resources/$id'],
      ['/resources/guides/', 'resources/guides/a.tsx', 'resources/$id.tsx', '/resources/$id'],
      ['/resources/guides/', 'resources/guides/a.tsx', '$area/$id/edit.tsx', '/$area/$id/edit'],
      ['/works/', 'works/index.tsx', '$slug.tsx', '/$slug'],
      ['/works/', 'works/index.tsx', '$.tsx', '/$'],
      ['/works/a/', 'works/a.tsx', 'works/{-$tag}/a.tsx', '/works/{-$tag}/a'],
      ['/works-a/', 'works-a/index.tsx', 'works-{$id}.tsx', '/works-{$id}'],
      // 固定前后缀之间取空值也算
      [
        '/manual/doc-v2/',
        'manual/doc-v2/index.tsx',
        'manual/doc{$id}-v2/next.tsx',
        '/manual/doc{$id}-v2/next',
      ],
      [
        '/manual/doc-v2/',
        'manual/doc-v2/index.tsx',
        'Manual/Doc{-$id}-V2/next.tsx',
        '/Manual/Doc{-$id}-V2/next',
      ],
      ['/files/raw-a/', 'files/raw-a/b.tsx', 'files/raw-{$}[.]txt.ts', '/files/raw-{$}.txt'],
    ])
      await assert.rejects(generate(prefix, { mine: [own], other: [other] }), (error) => {
        assert.ok(error.message.includes(`覆盖了插件 other 的 ${page}：只声明本插件独占的范围`))
        return true
      })

    // 共用上级目录、各自声明独占的子目录；字面不同的地址与带固定前后缀的参数段都不算盖住
    for (const other of [
      'resources/support.tsx',
      'resources/index.tsx',
      'resources/guides-old/$id.tsx',
      'resources/{$id}[.]xml.ts',
      // 前后缀不能共用字符；不成参数写法的花括号按字面匹配
      'resources/guides{$id}s.tsx',
      'resources/guid{$id}des.tsx',
      'resources/{-$}guides.tsx',
      'resources/{a}{$id}.tsx',
      '$slug.tsx',
    ])
      assert.match(
        await generate('/resources/guides/', {
          mine: ['resources/guides/$id.tsx'],
          other: [other],
        }),
        /= \['\/resources\/guides\/'\]/,
      )
    // 停用插件的页面不在站点里，不占地址
    assert.match(
      await generate(
        '/works/',
        { mine: ['works/$id.tsx'], other: ['works/$id.tsx'] },
        { enabled: ['mine'] },
      ),
      /= \['\/works\/'\]/,
    )
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})

test('类型检查生成的插件文件都随 Turbo 缓存恢复，且不进入任务哈希', () => {
  const problems = turboOutputProblems(readTurbo)
  assert.deepEqual(problems, [])
  // 漏写输出、把生成文件算进输入时报出要改的文件与写法
  const broken = (app) => {
    const turbo = readTurbo(app)
    const { typecheck } = turbo.tasks
    typecheck.outputs = typecheck.outputs.filter((glob) => !glob.includes('plugins'))
    typecheck.inputs = typecheck.inputs.filter((glob) => !/^!.*plugins\*\.gen/.test(glob))
    return turbo
  }
  const found = turboOutputProblems(broken).join('\n')
  assert.ok(found.includes(`apps/web/turbo.json：typecheck 的 outputs 加上 "src/plugins.gen.ts"`))
  assert.ok(
    found.includes(
      `apps/web/turbo.json：typecheck 的 outputs 加上 "$TURBO_ROOT$/${GENERATED_FILES.jobs}"`,
    ),
  )
  assert.ok(found.includes(`apps/jobs/turbo.json：typecheck 的 outputs 加上 "src/plugins.gen.ts"`))
  assert.ok(
    found.includes(
      `apps/jobs/turbo.json：typecheck 的 inputs 排除 "!$TURBO_ROOT$/${GENERATED_FILES.signIn}"`,
    ),
  )
})

test('读插件目录的任务都排除 Turbo 写在插件里的日志，否则跑过一次后哈希就变', () => {
  const log = 'plugins/agents/.turbo/turbo-typecheck.log'
  const prefix = '$TURBO_ROOT$/'
  let checked = 0
  for (const file of ['turbo.json', 'apps/web/turbo.json', 'apps/jobs/turbo.json']) {
    const { tasks } = parseJsonc(readFileSync(join(REPO_ROOT, file), 'utf8'))
    for (const [task, { inputs = [] }] of Object.entries(tasks)) {
      if (!inputs.includes(`${prefix}plugins/**`)) continue
      checked++
      assert.ok(
        inputs.some(
          (glob) =>
            glob.startsWith(`!${prefix}`) && globToRegExp(glob.slice(prefix.length + 1)).test(log),
        ),
        `${file}：${task} 的 inputs 加上 "!${prefix}plugins/*/.turbo/**"`,
      )
    }
  }
  assert.ok(checked > 0)
})

test('生成器导入的 scripts/plugins 之外的文件都是各构建与类型检查任务的输入', () => {
  const prefix = '$TURBO_ROOT$/'
  const outside = new Set()
  const seen = new Set()
  const visit = (file) => {
    if (seen.has(file)) return
    seen.add(file)
    if (!file.startsWith('scripts/plugins/')) outside.add(file)
    for (const [, spec] of readFileSync(join(REPO_ROOT, file), 'utf8').matchAll(
      /^(?:import|export)\s(?:[^'"`=]*\sfrom\s)?\s*['"](\.[^'"]+)['"]/gm,
    ))
      visit(posix.join(posix.dirname(file), spec))
  }
  visit('scripts/plugins/generate.mjs')
  assert.ok(outside.has('apps/web/src/features/i18n/locale-url.ts'))
  const shared = parseJsonc(readFileSync(join(REPO_ROOT, 'turbo.json'), 'utf8')).tasks
  const checked = []
  for (const app of ['web', 'jobs']) {
    const { tasks } = readTurbo(app)
    const { scripts } = JSON.parse(
      readFileSync(join(REPO_ROOT, 'apps', app, 'package.json'), 'utf8'),
    )
    for (const task of ['build', 'build:node', 'typecheck']) {
      // Turbo 只运行 package.json 里有的任务；删掉自托管的项目没有 build:node
      if (!scripts[task]) continue
      checked.push(`${app} ${task}`)
      const own = tasks[task]?.inputs ?? ['$TURBO_EXTENDS$']
      const inputs = own.flatMap((glob) =>
        glob === '$TURBO_EXTENDS$' ? (shared[task]?.inputs ?? []) : [glob],
      )
      const globs = inputs
        .filter((glob) => glob.startsWith(prefix))
        .map((glob) => globToRegExp(glob.slice(prefix.length)))
      // 本应用目录内的文件由 $TURBO_DEFAULT$ 覆盖
      for (const file of outside)
        assert.ok(
          file.startsWith(`apps/${app}/`) || globs.some((glob) => glob.test(file)),
          `apps/${app}/turbo.json：${task} 的 inputs 加上 "${prefix}${file}"，否则它变化后不会重新校验插件`,
        )
    }
  }
  for (const task of ['web build', 'web typecheck', 'jobs build', 'jobs typecheck'])
    assert.ok(checked.includes(task), task)
})

test('工具扩展点随 Cloudflare agents 启用，只在 Worker 启动时登记', async () => {
  const loaded = await loadPluginManifests(root)
  const other = loaded.find(({ manifest }) => manifest.id === 'cf-only')
  const agents = {
    dir: other.dir,
    manifest: { ...other.manifest, id: 'agents', entries: { worker: 'src/worker.ts' } },
  }
  const files = renderPluginFiles(
    root,
    resolveEnabledPlugins(config({ agents: {}, both: {} }), [...loaded, agents]),
  )

  assert.match(files[GENERATED_FILES.web], /import \* as bothAgentTools from /)
  assert.match(files[GENERATED_FILES.web], /\{ id: 'both', entry: bothAgentTools \}/)
  assert.match(
    files[GENERATED_FILES.worker],
    /registerPluginAgentTools\(agentToolPlugins, plugins\)/,
  )
  assert.doesNotMatch(files[GENERATED_FILES.webNode], /agentToolPlugins/)
  const withoutAgents = renderPluginFiles(root, resolveEnabledPlugins(config({ both: {} }), loaded))
  assert.doesNotMatch(withoutAgents[GENERATED_FILES.web], /agentToolPlugins/)
})

test('Media 与 Studio 的 MCP 工具只汇总到同时启用该插件与 admin-mcp 的 Web 目标', async () => {
  const loaded = await loadPluginManifests()
  for (const [plugins, expected] of [
    [{ media: {}, studio: {}, 'admin-mcp': {} }, '[mediaAdminMcpTools, studioAdminMcpTools]'],
    [{ media: {}, 'admin-mcp': {} }, '[mediaAdminMcpTools]'],
    [{ media: {}, studio: {} }, null],
  ]) {
    const { files } = await generatePlugins({ root, config: config(plugins), loaded, write: false })
    for (const file of [GENERATED_FILES.adminMcp, GENERATED_FILES.adminMcpNode]) {
      if (expected)
        assert.ok(
          files[file].includes(`adminMcpToolPlugins: `) && files[file].includes(`= ${expected}\n`),
        )
      else assert.doesNotMatch(files[file], /AdminMcpTools/)
    }
    for (const file of [GENERATED_FILES.web, GENERATED_FILES.webNode, GENERATED_FILES.worker]) {
      assert.doesNotMatch(files[file], /adminMcpTools/)
    }
  }
})

test('生成时拒绝 MCP 工具前缀错误及与内置、同插件、其他插件的重名', async () => {
  const fixture = mkdtempSync(join(tmpdir(), 'saas-plugins-admin-mcp-'))
  try {
    const builtin = join(fixture, 'plugins/admin-mcp/src/web/tools')
    mkdirSync(builtin, { recursive: true })
    writeFileSync(join(builtin, 'ping.ts'), "const ping = defineAdminTool({ name: 'ping' })")
    const loaded = [both, cfOnly].map((manifest) => {
      const slim = { id: manifest.id, targets: manifest.targets, entries: { web: 'web.ts' } }
      const dir = join(fixture, slim.id)
      mkdirSync(dir)
      return { manifest: slim, dir }
    })
    const writeTools = ({ dir }, names) => {
      const keys = names.map((name) => `${JSON.stringify(name)}: makeTool`).join(', ')
      writeFileSync(
        join(dir, 'web.ts'),
        `export const adminMcpTools = createServerOnlyFn(() => ({ ${keys} }))`,
      )
    }
    const options = {
      root: fixture,
      config: config({ both: {}, 'cf-only': {} }),
      loaded,
      write: false,
    }
    for (const [names, otherNames, error] of [
      [['wrong.list'], [], /plugin both: admin MCP tool wrong\.list must start with both\./],
      [['ping'], [], /Duplicate admin MCP tool ping.*built-in/],
      [['both.list', 'both.list'], [], /Duplicate admin MCP tool both\.list/],
      [['both.list'], ['both.list'], /Duplicate admin MCP tool both\.list.*cf-only and both/],
    ]) {
      writeTools(loaded[0], names)
      writeTools(loaded[1], otherNames)
      await assert.rejects(generatePlugins(options), error)
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})

test('路由与文案按目标挂载：Node 不挂仅 Cloudflare 插件的路由与文案', async () => {
  const plugins = resolveEnabledPlugins(
    config({ both: {}, 'cf-only': {} }),
    await loadPluginManifests(root),
  )
  assert.deepEqual(pluginRouteConfig(root, plugins, 'cloudflare'), {
    type: 'root',
    file: '__root.tsx',
    children: [
      { type: 'physical', pathPrefix: '', directory: '.' },
      { type: 'physical', pathPrefix: '', directory: '../../../../plugins/cf-only/routes' },
    ],
  })
  assert.deepEqual(pluginRouteConfig(root, plugins, 'node').children, [
    { type: 'physical', pathPrefix: '', directory: '.' },
  ])
  assert.deepEqual(pluginMessageDirs(plugins, 'cloudflare'), [
    join(root, 'plugins/cf-only/messages'),
  ])
  assert.deepEqual(pluginMessageDirs(plugins, 'node'), [])
})

test('同一配置输出确定；内容不变时不重写文件', async () => {
  const loaded = await loadPluginManifests(root)
  const options = { root, config: config({ both: {}, 'cf-only': {} }), loaded, notify: () => {} }
  const first = await generatePlugins(options)
  const mtime = statSync(join(root, GENERATED_FILES.web)).mtimeMs
  const second = await generatePlugins(options)
  assert.deepEqual(second.files, first.files)
  assert.equal(statSync(join(root, GENERATED_FILES.web)).mtimeMs, mtime)
  assert.equal(
    readFileSync(join(root, GENERATED_FILES.web), 'utf8'),
    first.files[GENERATED_FILES.web],
  )
})

test('配置错误与清单路径缺失时失败并指出插件', async () => {
  const loaded = await loadPluginManifests(root)
  assert.throws(
    () => resolveEnabledPlugins(config({ nope: {} }), loaded),
    /plugins\.nope: unknown plugin \(available: both, cf-only\)/,
  )
  const missing = [
    {
      manifest: { ...cfOnly, entries: { web: 'src/missing.ts' } },
      dir: join(root, 'plugins/cf-only'),
    },
  ]
  assert.throws(
    () => resolveEnabledPlugins(config({ 'cf-only': {} }), missing),
    /plugin cf-only: entries\.web src\/missing\.ts does not exist/,
  )
})

test('项目删除 Node 入口（只部署 Cloudflare）时不生成 Node 注册文件，并移除旧的生成文件', async () => {
  const cfRoot = mkdtempSync(join(tmpdir(), 'saas-plugins-cf-'))
  try {
    for (const manifest of [both, cfOnly]) {
      const dir = join(cfRoot, 'plugins', manifest.id)
      mkdirSync(dir, { recursive: true })
      for (const path of Object.values(manifest.entries ?? {})) {
        mkdirSync(join(dir, path, '..'), { recursive: true })
        writeFileSync(join(dir, path), '')
      }
      if (manifest.routes) {
        mkdirSync(join(dir, manifest.routes.dir), { recursive: true })
        mkdirSync(join(dir, manifest.messages, 'en'), { recursive: true })
      }
      writeFileSync(join(dir, 'plugin.ts'), `export default ${JSON.stringify(manifest)}\n`)
    }
    // 之前生成过的 Node 注册文件（同步模板前留下）应被移除
    for (const path of [
      GENERATED_FILES.webNode,
      GENERATED_FILES.adminMcpNode,
      GENERATED_FILES.signInNode,
      GENERATED_FILES.stylesNode,
      GENERATED_FILES.jobsNode,
    ]) {
      mkdirSync(join(cfRoot, path, '..'), { recursive: true })
      writeFileSync(join(cfRoot, path), 'stale')
    }
    const { files } = await generatePlugins({
      root: cfRoot,
      config: config({ both: {}, 'cf-only': {} }),
      loaded: await loadPluginManifests(cfRoot),
      notify: () => {},
    })
    assert.deepEqual(
      Object.keys(files).sort(),
      [
        GENERATED_FILES.adminMcp,
        GENERATED_FILES.jobs,
        GENERATED_FILES.signIn,
        GENERATED_FILES.styles,
        GENERATED_FILES.web,
        GENERATED_FILES.worker,
      ].sort(),
    )
    for (const path of [
      GENERATED_FILES.webNode,
      GENERATED_FILES.adminMcpNode,
      GENERATED_FILES.signInNode,
      GENERATED_FILES.stylesNode,
      GENERATED_FILES.jobsNode,
    ])
      assert.ok(!existsSync(join(cfRoot, path)), path)
    for (const content of Object.values(files)) assert.doesNotMatch(content, /node\/plugins/)

    // 只保留 jobs 的 Node 入口时只生成 jobs 侧的 Node 注册文件
    mkdirSync(join(cfRoot, 'apps/jobs/src/node'), { recursive: true })
    writeFileSync(join(cfRoot, NODE_PLUGIN_CONTRACTS.jobs), '')
    const jobsOnly = renderPluginFiles(
      cfRoot,
      resolveEnabledPlugins(config({ both: {} }), await loadPluginManifests(cfRoot)),
    )
    assert.ok(GENERATED_FILES.jobsNode in jobsOnly)
    assert.ok(!(GENERATED_FILES.webNode in jobsOnly))
  } finally {
    rmSync(cfRoot, { recursive: true, force: true })
  }
})

test('check-artifacts 在含空格与中文的路径下直接运行仍执行检查，不会静默通过', (t) => {
  // 不取真实路径：macOS 的 tmpdir 在 /var 符号链接下，入口判断（scripts/lib/is-main.mjs）须能解析它
  const dir = mkdtempSync(join(tmpdir(), '产物 检查 '))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // 仓库根按脚本位置的 ../../ 推算，所以复制到 <根>/scripts/plugins/ 下，并在 web 产物里放入要求不存在的字符串
  mkdirSync(join(dir, 'scripts', 'plugins'), { recursive: true })
  const script = join(dir, 'scripts', 'plugins', 'check-artifacts.mjs')
  copyFileSync(fileURLToPath(new URL('./check-artifacts.mjs', import.meta.url)), script)
  mkdirSync(join(dir, 'scripts', 'lib'))
  copyFileSync(
    fileURLToPath(new URL('../lib/is-main.mjs', import.meta.url)),
    join(dir, 'scripts', 'lib', 'is-main.mjs'),
  )
  mkdirSync(join(dir, 'apps', 'web', 'dist'), { recursive: true })
  writeFileSync(join(dir, 'apps', 'web', 'dist', 'a.js'), 'PLUGIN_MARKER_ABSENT\n')
  const child = spawnSync(
    process.execPath,
    [script, '--absent', 'PLUGIN_MARKER_ABSENT', '--only', 'web'],
    { encoding: 'utf8' },
  )
  assert.equal(child.status, 1, child.stderr)
  assert.match(child.stdout, /✗ web: PLUGIN_MARKER_ABSENT 命中 1 个文件（apps\/web\/dist\/a\.js）/)
})
