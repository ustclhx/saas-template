import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { defineTemplateConfig } from '@saas/config'
import { checkPlugins } from './check-plugins.mjs'

const sample = {
  id: 'sample',
  targets: ['cloudflare'],
  bindings: {
    web: [
      { name: 'CONVERSATION', kind: 'durable_object', className: 'Conversation' },
      { name: 'AI', kind: 'ai', optional: true },
    ],
    jobs: [{ name: 'REPORT_WORKFLOW', kind: 'workflow', className: 'ReportWorkflow' }],
  },
}

function withEnvironments(bindings) {
  return {
    ...bindings,
    env: { staging: structuredClone(bindings), production: structuredClone(bindings) },
  }
}

/** 声明了类绑定的插件默认带好类导出入口（web 的 workerExports、jobs 入口），各用例只关心自己检查的那一项 */
function withClassExports(manifest, write) {
  const classes = (side) =>
    (manifest.bindings?.[side] ?? []).flatMap(({ className }) => (className ? [className] : []))
  const entries = { ...manifest.entries }
  for (const [side, kind, file] of [
    ['web', 'workerExports', 'src/worker-exports.ts'],
    ['jobs', 'jobs', 'src/jobs.ts'],
  ]) {
    if (classes(side).length === 0 || entries[kind]) continue
    entries[kind] = file
    write(
      `plugins/${manifest.id}/${file}`,
      classes(side)
        .map((name) => `export class ${name} {}\n`)
        .join(''),
    )
  }
  return { ...manifest, entries }
}

function fixture(t, { manifests = [sample], plugins = { sample: {} }, classExports = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'saas-check-plugins-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  function write(file, content) {
    const path = join(root, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  const config = defineTemplateConfig({
    app: { name: 'Test', url: 'https://example.com', supportEmail: 'test@example.com' },
    plugins,
  })
  write('template.config.ts', `export default ${JSON.stringify(config)}\n`)
  for (const manifest of manifests)
    write(
      `plugins/${manifest.id}/plugin.ts`,
      `export default ${JSON.stringify(classExports ? withClassExports(manifest, write) : manifest)}\n`,
    )

  const web = withEnvironments({
    durable_objects: { bindings: [{ name: 'CONVERSATION', class_name: 'Conversation' }] },
  })
  const jobs = withEnvironments({
    workflows: [{ name: 'report', binding: 'REPORT_WORKFLOW', class_name: 'ReportWorkflow' }],
  })
  function check() {
    for (const [app, wrangler] of Object.entries({ web, jobs })) {
      const json = JSON.stringify(wrangler, null, 2)
      write(`apps/${app}/wrangler.jsonc`, `{\n  // 本地检查用配置${json.slice(1, -2)},\n}\n`)
    }
    return checkPlugins(root)
  }
  return { web, jobs, write, check }
}

test('对应 Worker 的三个环境各自声明必需绑定，可选绑定允许省略', async (t) => {
  const { web, jobs, check } = fixture(t)
  web.env.staging.ai = { binding: 'AI' }
  jobs.workflows.push({ name: 'other', binding: 'CORE_WORKFLOW', class_name: 'CoreWorkflow' })

  assert.deepEqual(await check(), [])
})

test('不带预发的配置只检查顶层与 production，production 缺绑定仍报告', async (t) => {
  const { web, jobs, check } = fixture(t)
  delete web.env.staging
  delete jobs.env.staging
  assert.deepEqual(await check(), [])
  delete web.env.production.durable_objects
  assert.deepEqual(await check(), [
    'apps/web/wrangler.jsonc env.production: plugin sample binding CONVERSATION is missing (expected durable_object)',
  ])
})

test('逐环境报告 web 和 jobs 缺失或类型错误的绑定', async (t) => {
  const { web, jobs, check } = fixture(t)
  delete web.durable_objects
  delete web.env.staging.durable_objects
  web.env.staging.r2_buckets = [{ binding: 'CONVERSATION' }]
  delete web.env.production
  delete jobs.workflows
  jobs.services = [{ binding: 'REPORT_WORKFLOW' }]
  delete jobs.env.staging.workflows
  delete jobs.env.production.workflows
  jobs.env.production.queues = { producers: [{ binding: 'REPORT_WORKFLOW' }] }

  assert.deepEqual(await check(), [
    'apps/web/wrangler.jsonc top-level: plugin sample binding CONVERSATION is missing (expected durable_object)',
    'apps/web/wrangler.jsonc env.staging: plugin sample binding CONVERSATION has kind r2, expected durable_object',
    'apps/web/wrangler.jsonc env.production: plugin sample binding CONVERSATION is missing (expected durable_object)',
    'apps/jobs/wrangler.jsonc top-level: plugin sample binding REPORT_WORKFLOW has kind service, expected workflow',
    'apps/jobs/wrangler.jsonc env.staging: plugin sample binding REPORT_WORKFLOW is missing (expected workflow)',
    'apps/jobs/wrangler.jsonc env.production: plugin sample binding REPORT_WORKFLOW has kind queue, expected workflow',
  ])
})

test('只供插件使用的限流绑定在任一环境缺失时报告（public-site-availability：运行时只让该插件 503）', async (t) => {
  const limited = {
    id: 'limited',
    targets: ['cloudflare'],
    bindings: { web: [{ name: 'RL_PLUGIN', kind: 'rate_limit' }] },
  }
  const { web, check } = fixture(t, {
    manifests: [sample, limited],
    plugins: { sample: {}, limited: {} },
  })
  const ratelimit = { name: 'RL_PLUGIN', namespace_id: '1001', simple: { limit: 10, period: 60 } }
  web.ratelimits = [ratelimit]
  web.env.staging.ratelimits = [{ ...ratelimit, namespace_id: '1002' }]

  assert.deepEqual(await check(), [
    'apps/web/wrangler.jsonc env.production: plugin limited binding RL_PLUGIN is missing (expected rate_limit)',
  ])
})

test('报告可选绑定的种类错误及类绑定引用了不同的类', async (t) => {
  const { web, check } = fixture(t)
  web.env.staging.kv_namespaces = [{ binding: 'AI' }]
  web.env.production.durable_objects.bindings[0].class_name = 'DifferentConversation'

  assert.deepEqual(await check(), [
    'apps/web/wrangler.jsonc env.staging: plugin sample binding AI has kind kv, expected ai',
    'apps/web/wrangler.jsonc env.production: plugin sample binding CONVERSATION references DifferentConversation, expected Conversation',
  ])
})

test('报告跨 Worker 且改名后仍引用未启用插件的 Durable Object 和 Workflow 绑定', async (t) => {
  const { web, jobs, check } = fixture(t, { plugins: {} })
  web.env = {
    preview: {
      workflows: [
        { binding: 'EXTERNAL_WORKFLOW', class_name: 'ReportWorkflow', script_name: 'jobs' },
      ],
    },
  }
  delete web.durable_objects
  delete jobs.workflows
  jobs.env = {
    production: {
      durable_objects: {
        bindings: [{ name: 'EXTERNAL_OBJECT', class_name: 'Conversation', script_name: 'web' }],
      },
    },
  }

  assert.deepEqual(await check(), [
    'apps/web/wrangler.jsonc env.preview: remove workflow binding EXTERNAL_WORKFLOW (ReportWorkflow belongs to disabled plugin sample)',
    'apps/jobs/wrangler.jsonc env.production: remove durable_object binding EXTERNAL_OBJECT (Conversation belongs to disabled plugin sample)',
  ])
})

test('本地 Durable Object / Workflow 的类须从对应入口导出；跨 Worker（script_name）绑定不要求本 Worker 导出', async (t) => {
  const room = {
    id: 'room',
    targets: ['cloudflare'],
    entries: { worker: 'src/worker.ts', workerExports: 'src/exports.ts' },
    bindings: {
      web: [
        { name: 'ROOM', kind: 'durable_object', className: 'RoomObject' },
        { name: 'REPORT', kind: 'workflow', className: 'RoomReport' },
      ],
    },
  }
  // 另一个插件只有 worker 前置处理，Durable Object 由独立的对象 Worker 导出
  const remote = {
    id: 'remote',
    targets: ['cloudflare'],
    entries: { worker: 'src/worker.ts' },
    bindings: { web: [{ name: 'REMOTE', kind: 'durable_object', className: 'RemoteObject' }] },
  }
  const { web, write, check } = fixture(t, {
    manifests: [room, remote],
    plugins: { room: {}, remote: {} },
    classExports: false,
  })
  // 类导出模块经 export * 转发 Durable Object；Workflow 类留在了 worker 入口
  write('plugins/room/src/exports.ts', "export * from './room-object.ts'\n")
  write('plugins/room/src/room-object.ts', 'export class RoomObject {}\n')
  write('plugins/room/src/worker.ts', 'export class RoomReport {}\nexport default {}\n')
  write('plugins/remote/src/worker.ts', 'export default {}\n')
  const bindings = {
    durable_objects: {
      bindings: [
        { name: 'ROOM', class_name: 'RoomObject' },
        { name: 'REMOTE', class_name: 'RemoteObject', script_name: 'objects' },
      ],
    },
    workflows: [{ name: 'room-report', binding: 'REPORT', class_name: 'RoomReport' }],
  }
  Object.assign(web, withEnvironments(bindings))

  assert.deepEqual(await check(), [
    'plugins/room/plugin.ts: web workflow binding REPORT is local (no script_name), but RoomReport is exported from entries.worker (src/worker.ts), which the web Worker entry no longer exports; move the class export into entries.workerExports',
  ])

  // 本地绑定的类完全没有导出时，指出缺的入口
  write('plugins/room/src/worker.ts', 'export default {}\n')
  write('plugins/room/src/room-object.ts', 'export class OtherObject {}\n')
  assert.deepEqual(await check(), [
    'plugins/room/plugin.ts: web durable_object binding ROOM is local (no script_name), but RoomObject is not exported from entries.workerExports (src/exports.ts); export the class there, or set script_name if another Worker exports it',
    'plugins/room/plugin.ts: web workflow binding REPORT is local (no script_name), but RoomReport is not exported from entries.workerExports (src/exports.ts); export the class there, or set script_name if another Worker exports it',
  ])
})

test('清单中声明的入口必须是文件，路由和文案必须是目录', async (t) => {
  const { write, check } = fixture(t, {
    manifests: [
      {
        ...sample,
        entries: { web: 'missing.ts', worker: 'worker.ts' },
        routes: { dir: 'routes', mount: '' },
        messages: 'messages',
      },
      { id: 'inactive', targets: ['node'], messages: 'missing-messages' },
    ],
  })
  write('plugins/sample/worker.ts/child.ts', '')
  write('plugins/sample/routes', '')
  write('plugins/sample/messages/en/test.json', '{}')

  assert.deepEqual(await check(), [
    'plugins/inactive/plugin.ts: messages missing-messages does not exist',
    'plugins/sample/plugin.ts: entries.web missing.ts does not exist',
    'plugins/sample/plugin.ts: entries.worker worker.ts must be a file',
    'plugins/sample/plugin.ts: routes.dir routes must be a directory',
  ])
})

test('后台文案目录固定为 messages-admin：有目录却没声明时报告', async (t) => {
  const { write, check } = fixture(t)
  write('plugins/sample/messages-admin/en/sample.json', '{}')
  assert.deepEqual(await check(), [
    "plugins/sample/plugin.ts: has messages-admin/ but does not declare adminMessages: 'messages-admin'",
  ])
})

test('复用插件配置校验，拒绝缺少的依赖和非法部署目标', async (t) => {
  const { check } = fixture(t, {
    manifests: [{ ...sample, targets: ['unknown'], requires: { plugins: ['dependency'] } }],
  })

  await assert.rejects(check, {
    name: 'PluginConfigError',
    issues: [
      'plugin sample: targets must be a non-empty list of cloudflare / node',
      'plugins.sample requires plugin dependency; add plugins.dependency',
    ],
  })
})

test('后台菜单写 0.x 旧分组、未声明的栏目或与核心同名的新栏目时报出改法（admin-charts-console 决策 6）', async (t) => {
  const manifest = { ...sample, entries: { web: 'src/web.ts' } }
  const { write, check } = fixture(t, { manifests: [manifest] })
  write(
    'plugins/sample/src/web.ts',
    `export default {
  adminSections: [{ id: 'developer', label: 'x', order: 85 }, { id: 'reports', label: 'x', order: 45 }],
  adminNav: [
    { section: 'operations', to: '/admin/sample', label: 'x' },
    { section: 'reports', to: '/admin/sample/reports', label: 'x' },
    { section: 'unknown', to: '/admin/sample/other', label: 'x' },
  ],
}
`,
  )
  const problems = await check()
  assert.equal(problems.length, 3)
  assert.match(problems[0], /与核心栏目同名的「developer」/)
  assert.match(problems[1], /旧分组，改为 section: developer（开发与对接）或 audit/)
  assert.match(problems[2], /不存在的栏目「unknown」.*adminSections/)
})

test('后台菜单栏目写成变量时要求字面量', async (t) => {
  const manifest = { ...sample, entries: { web: 'src/web.ts' } }
  const { write, check } = fixture(t, { manifests: [manifest] })
  write(
    'plugins/sample/src/web.ts',
    `const s = 'users'\nexport default { adminNav: [{ section: s, to: '/admin/sample', label: 'x' }] }\n`,
  )
  assert.deepEqual(await check(), [
    'plugins/sample/src/web.ts: adminNav.section 须写字符串字面量，插件检查才能核对栏目',
  ])
})

test('插件登记的 matches 与核心页面、其他插件菜单冲突时写明插件、别名与冲突对象', async (t) => {
  const other = { ...sample, id: 'other', entries: { web: 'src/web.ts' } }
  const manifest = { ...sample, entries: { web: 'src/web.ts' } }
  const { write, check } = fixture(t, {
    manifests: [manifest, other],
    plugins: { sample: {}, other: {} },
  })
  write('apps/web/src/routes/admin/models.tsx', '')
  write('apps/web/src/routes/admin/billing/index.tsx', '')
  write(
    'plugins/other/src/web.ts',
    `export default { adminNav: [{ section: 'developer', to: '/admin/confirm', label: 'x' }] }\n`,
  )
  write(
    'plugins/sample/src/web.ts',
    `export default {
  adminNav: [
    { section: 'users', to: '/admin/sample', label: 'x', matches: ['/admin/models', '/admin/billing', '/admin/confirm', '/admin/sample-detail'] },
  ],
}
`,
  )
  const problems = await check()
  assert.equal(problems.length, 3)
  assert.match(
    problems[0],
    /插件 sample 的后台菜单 \/admin\/sample 登记的 matches「\/admin\/models」与核心后台地址 \/admin\/models冲突/,
  )
  assert.match(problems[1], /「\/admin\/billing」与核心后台地址 \/admin\/billing冲突/)
  assert.match(problems[2], /「\/admin\/confirm」与插件 other 的后台菜单 \/admin\/confirm冲突/)
})
