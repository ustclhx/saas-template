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
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { defineTemplateConfig } from '@saas/config'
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
  entries: { web: 'src/web.ts', worker: 'src/worker.ts', workerExports: 'src/worker-exports.ts' },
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

test('启用：生成文件导入启用插件入口，Worker 只导出类模块、jobs 原样导出具名类，绑定随注册传给运行时校验', async () => {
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
  // fetch 前置处理由入口按需加载，不能 `export *`：否则静态请求也要求值它们（Worker 入口顶层只导出类模块）
  assert.doesNotMatch(worker, /export \*/)
  // 生成文件头注释与空行之后：共享初始化从内部模块导入（不转发），只 `export *` 类模块
  assert.deepEqual(files[GENERATED_FILES.workerExports].split('\n').slice(2), [
    "import { setWorkerSetup } from '@saas/platform/cloudflare/worker-setup'",
    "export * from '../../../plugins/cf-only/src/worker-exports.ts'",
    '',
    "setWorkerSetup(async () => (await import('./plugins.worker.gen.ts')).setupWorkerPlugins())",
    '',
  ])
  // 登记副作用不在模块顶层：只在 setupWorkerPlugins 里逐个插件执行 setup，成功的不重复
  assert.match(
    worker,
    /export function setupWorkerPlugins\(\): void \{\n {2}for \(const \{ id, entry \} of plugins\) \{\n {4}if \(ready\.has\(id\) \|\| !entry\?\.setup\) continue\n {4}const result: unknown = entry\.setup\(\)\n.*\n.*must be synchronous.*\n {4}ready\.add\(id\)/,
  )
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
    if (path === GENERATED_FILES.workerExports) assert.doesNotMatch(content, /^export /m, path)
    else if (path.endsWith('.ts')) assert.match(content, /= \[\]\n/, path)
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

test('工具扩展点随 Cloudflare agents 启用，在共享初始化里登记，Durable Object 首轮对话前也能按需完成', async () => {
  const loaded = await loadPluginManifests(root)
  const other = loaded.find(({ manifest }) => manifest.id === 'cf-only')
  const agents = {
    dir: other.dir,
    manifest: {
      ...other.manifest,
      id: 'agents',
      entries: { worker: 'src/worker.ts', workerExports: 'src/worker-exports.ts' },
    },
  }
  const files = renderPluginFiles(
    root,
    resolveEnabledPlugins(config({ agents: {}, both: {} }), [...loaded, agents]),
  )

  assert.match(files[GENERATED_FILES.web], /import \* as bothAgentTools from /)
  assert.match(files[GENERATED_FILES.web], /\{ id: 'both', entry: bothAgentTools \}/)
  // 工具登记在共享初始化里（首个动态请求与实例首轮对话前共用），不在模块顶层
  const worker = files[GENERATED_FILES.worker]
  assert.match(
    worker,
    /export function setupWorkerPlugins\(\): void \{\n {2}if \(!ready\.has\(':agent-tools'\)\) \{\n {4}registerPluginAgentTools\(agentToolPlugins, plugins\)/,
  )
  assert.doesNotMatch(worker, /^registerPluginAgentTools/m)
  // 实例不经入口 fetch：类模块登记共享初始化，入口顶层仍只导出类
  assert.deepEqual(files[GENERATED_FILES.workerExports].split('\n').slice(2), [
    "import { setWorkerSetup } from '@saas/platform/cloudflare/worker-setup'",
    "export * from '../../../plugins/cf-only/src/worker-exports.ts'",
    '',
    "setWorkerSetup(async () => (await import('./plugins.worker.gen.ts')).setupWorkerPlugins())",
    '',
  ])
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
      manifest: { ...cfOnly, entries: { ...cfOnly.entries, web: 'src/missing.ts' } },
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
        GENERATED_FILES.styles,
        GENERATED_FILES.web,
        GENERATED_FILES.worker,
        GENERATED_FILES.workerExports,
      ].sort(),
    )
    for (const path of [
      GENERATED_FILES.webNode,
      GENERATED_FILES.adminMcpNode,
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

// 用实际生成器输出的 setupWorkerPlugins 与真实删号登记表（packages/auth）：插件 setup 写入一半后抛错、下一次重试，
// 登记结果仍各只有一份、顺序不变；返回 Promise 的 setup 按失败处理，不标记成功。
test('setupWorkerPlugins：插件写入后抛错，重试后各插件登记只有一份；异步 setup 不标记成功', async () => {
  const fixture = mkdtempSync(join(tmpdir(), 'saas-plugins-setup-'))
  const deletion = pathToFileURL(join(REPO_ROOT, 'packages/auth/src/deletion.ts')).href
  const plugin = (id, body) => {
    mkdirSync(join(fixture, 'plugins', id, 'src'), { recursive: true })
    writeFileSync(join(fixture, 'plugins', id, 'src/worker.ts'), body)
    return {
      manifest: { id, targets: ['cloudflare'], entries: { worker: 'src/worker.ts' } },
      dir: join(fixture, 'plugins', id),
    }
  }
  const generate = async (name, loaded) => {
    const { files } = await generatePlugins({
      root: fixture,
      config: config(Object.fromEntries(loaded.map(({ manifest }) => [manifest.id, {}]))),
      loaded,
      write: false,
      notify: () => {},
    })
    const file = join(fixture, GENERATED_FILES.worker.replace('.gen.ts', `.${name}.gen.ts`))
    mkdirSync(join(file, '..'), { recursive: true })
    writeFileSync(file, files[GENERATED_FILES.worker])
    return import(pathToFileURL(file).href)
  }
  try {
    const a = plugin(
      'setup-a',
      `import { registerDeletionStep } from '${deletion}'
export default { setup() { registerDeletionStep('account', 'setup-a:rows', {}) } }
`,
    )
    const b = plugin(
      'setup-b',
      `import { registerDeletionStep } from '${deletion}'
let calls = 0
export default {
  setup() {
    registerDeletionStep('account', 'setup-b:rows', {})
    registerDeletionStep('workspace', 'setup-b:rows', {})
    calls += 1
    if (calls === 1) throw new Error('setup-b first call fails')
  },
}
`,
    )
    const { deletionStepIds } = await import(deletion)
    const { setupWorkerPlugins } = await generate('retry', [a, b])
    assert.throws(() => setupWorkerPlugins(), /setup-b first call fails/)
    setupWorkerPlugins()
    setupWorkerPlugins()
    assert.deepEqual(deletionStepIds('account'), ['setup-a:rows', 'setup-b:rows'])
    assert.deepEqual(deletionStepIds('workspace'), ['setup-b:rows'])

    const async = plugin('setup-async', 'export default { async setup() {} }\n')
    const { setupWorkerPlugins: setupAsync } = await generate('async', [async])
    assert.throws(() => setupAsync(), /Plugin setup-async: setup\(\) must be synchronous/)
    // 未标记成功：下一次仍执行并报同样的错，不会当作已登记
    assert.throws(() => setupAsync(), /must be synchronous/)
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})
