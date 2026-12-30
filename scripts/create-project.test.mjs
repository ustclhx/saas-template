import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, posix, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import * as ts from 'typescript/unstable/ast'
import { createVirtualFileSystem } from 'typescript/unstable/fs'
import { API } from 'typescript/unstable/sync'
import { importsOfFiles } from './check-deps.mjs'
import { findCacheHazards, readRepo } from './check-turbo-inputs.mjs'
import { PLACEHOLDER_REGION } from './deploy/placement.mjs'
import { PLACEHOLDER_ID } from './deploy/resources-lib.mjs'
import { frontWorkerProblems } from './production/check-front-worker.mjs'
import { checkEnvs, parseJsonc } from './production/check-wrangler-envs.mjs'
import { SENTRY_RELEASE_SECRETS } from './production/release-policy.mjs'
import { themeNames } from './template-base.mjs'

const generatorSkip = existsSync(new URL('./create-project.mjs', import.meta.url))
  ? false
  : '衍生项目已移除 scripts/create-project.mjs，跳过生成器用例'
const {
  createProject: generateProject,
  describePlan,
  planProject,
  postprocessProject,
  projectOptions,
  projectText,
  projectWorkflow,
  sortLockfileImporters,
} = generatorSkip ? {} : await import('./create-project.mjs')
const generatorTest = (name, run) => test(name, { skip: generatorSkip }, run)

// 本文件每个生成组合都经过这里：计划中列出的生成文件必须与落盘内容逐字节一致。
// 执行阶段（含整理副本的编号与格式化）对这些文件做任何二次改写都会在此失败：
// 把改写挪进 planProject，让计划直接产出最终内容。
async function createProject(input, source) {
  const result = await generateProject(input, source)
  for (const [path, content] of Object.entries(result.plan.files)) {
    assert.equal(
      await readFile(join(result.target, path), 'utf8'),
      content,
      `${path} 落盘内容与计划不一致：执行阶段不得再改写计划中的文件，改动应放进 planProject`,
    )
  }
  return result
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bootstrap-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const source = join(dir, 'source')
  async function file(path, content) {
    await mkdir(dirname(join(source, path)), { recursive: true })
    await writeFile(join(source, path), content)
  }
  await file('package.json', JSON.stringify({ name: 'fixture-template' }))
  // 模板自带的应用本地配置示例：生成器保留原内容，不再用空值清单覆盖
  await file(
    'apps/web/.dev.vars.example',
    '# 本地认证密钥模板\nPAYMENT_MODE=test\nBETTER_AUTH_SECRET=\nBOOTSTRAP_ADMIN_EMAILS=\n',
  )
  await file('packages/config/package.json', JSON.stringify({ name: '@fixture/config' }))
  await file(
    'packages/db/migrations/meta/_journal.json',
    JSON.stringify({
      version: '7',
      dialect: 'postgresql',
      entries: [{ idx: 0, version: '7', when: 1, tag: '0000_fixture_init', breakpoints: true }],
    }),
  )
  await file(
    'template.config.ts',
    `export default defineTemplateConfig({
    app: { name: 'FixtureApp', url: 'https://fixture.example', supportEmail: 'support@fixture.example' },
    i18n: { locales: ['en', 'zh'], defaultLocale: 'en' },
    tenancy: { multiTenant: false }, auth: { oauth: ['google'], turnstile: true },
    billing: { providers: ['stripe'] }, ai: { text: { enabled: true, thinking: { default: 'off', userToggle: false }, reasoning: { display: false }, failedReplyRefund: 'no-visible-output' }, image: true, video: true },
    features: { blog: true },
    plugins: { media: { providers: ['fal', 'workers-ai'] } },
    ui: { preset: 'neutral', shape: 'rounded', density: 'default', appLayout: 'sidebar' },
  })`,
  )
  await file(
    'plugins/media/plugin.ts',
    `import { z } from 'zod'
    import { definePlugin } from '@fixture/config'
    const workflow = { name: 'AI_MEDIA_WORKFLOW', kind: 'workflow', className: 'AiMediaWorkflow' } as const
    const workersAi = { name: 'AI', kind: 'ai', optional: true } as const
    export default definePlugin({
      id: 'media', targets: ['cloudflare', 'node'],
      config: z.object({ providers: z.array(z.enum(['fal', 'workers-ai', 'replicate'])) }),
      bindings: { web: [workflow, workersAi], jobs: [workflow, workersAi] },
      secrets: ['FAL_KEY', 'MEDIA_WEBHOOK_SECRET', 'REPLICATE_API_TOKEN', 'REPLICATE_WEBHOOK_SECRET'],
    })`,
  )
  for (const app of ['web', 'jobs']) {
    await file(`apps/${app}/package.json`, JSON.stringify({ name: `@fixture/${app}` }))
    await file(
      `apps/${app}/wrangler.jsonc`,
      JSON.stringify({
        name: app,
        ...(app === 'web' ? { assets: { binding: 'ASSETS', directory: './dist/client' } } : {}),
        ai: { binding: 'AI' },
        r2_buckets: [{ binding: 'FILES', bucket_name: 'files' }],
        vars: { R2_FILES_BUCKET: 'files', PAYMENT_MODE: 'test' },
        hyperdrive: [{ binding: 'HYPERDRIVE', id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }],
        workflows: [{ name: 'ai-media', script_name: 'jobs', binding: 'AI_MEDIA_WORKFLOW' }],
        queues: { producers: [{ queue: 'email' }] },
        env: {
          staging: {
            name: `${app}-staging`,
            ai: { binding: 'AI' },
            r2_buckets: [{ binding: 'FILES', bucket_name: 'files-staging' }],
            vars: {
              APP_URL: 'https://old.workers.dev',
              PAYMENT_MODE: 'test',
              R2_FILES_BUCKET: 'files-staging',
              R2_ACCOUNT_ID: 'template-account',
              AI_GATEWAY_ACCOUNT_ID: 'template-account',
              AI_GATEWAY_ID: 'template-gateway',
            },
          },
          production: {
            name: `${app}-production`,
            routes: [{ pattern: 'app.template.example', custom_domain: true }],
            r2_buckets: [{ binding: 'FILES', bucket_name: 'files-production' }],
            hyperdrive: [{ binding: 'HYPERDRIVE', id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }],
            queues: { producers: [{ queue: 'email-production' }] },
            vars: {
              APP_URL: 'https://app.template.example',
              TURNSTILE_SITE_KEY: '0x4AAAAAAATemplateSiteKey',
              R2_FILES_BUCKET: 'files-production',
              R2_ACCOUNT_ID: 'template-account',
            },
          },
        },
      }),
    )
  }
  await file(
    'apps/jobs/src/index.ts',
    "const EMAIL_QUEUES = new Set(['email', 'email-staging'])\nconst EVENTS_QUEUES = new Set(['events', 'events-staging'])",
  )
  await file(
    'apps/jobs/test/queues.test.ts',
    "const queues = ['email', 'events-staging']; const lifecycle = ['queue.register:email']",
  )
  await file('apps/jobs/src/handlers.ts', "const queues = ['email', 'events-staging']")
  await file('apps/jobs/src/node/runtime.ts', "queues.register('email', consume)")
  await file('apps/web/src/node/runtime.ts', "createNodeQueueProducer(db, 'events')")
  await file(
    '.github/workflows/deploy-staging.yml',
    'env:\n  STAGING_URL: https://old.workers.dev\n',
  )
  await file(
    '.github/workflows/ci.yml',
    'jobs:\n  check:\n    steps:\n      - run: pnpm check\n      - if: always()\n        run: pnpm test:create-project\n      - run: pnpm typecheck\n',
  )
  await file(
    'scripts/deploy/files-cors.json',
    '{"origins":["https://staging-app.template.example","https://web-staging.old.workers.dev"]}',
  )
  return {
    dir,
    source,
    file,
    // 夹具默认走带预发的重新生成路径，覆盖 staging 段的改名与裁剪；新项目默认不带预发另有用例
    input: { name: 'acme', domain: 'acme.example', output: join(dir, 'acme'), staging: 'on' },
  }
}

// pnpm 自带命令，不是 package.json 脚本
const pnpmCommands = new Set(['add', 'dedupe', 'deploy', 'dlx', 'exec', 'install', 'store'])

// 生成副本的每个 workflow / action 里 `pnpm <脚本>`、`pnpm --filter <包> <脚本>` 都要在对应 package.json 里存在，
// 防止生成器删了脚本却留下调用它的步骤。
async function assertWorkflowScriptsExist(target) {
  const manifests = new Map()
  for (const dir of ['apps', 'packages', 'plugins']) {
    if (!existsSync(join(target, dir))) continue
    for (const name of await readdir(join(target, dir))) {
      const path = join(target, dir, name, 'package.json')
      if (!existsSync(path)) continue
      const manifest = JSON.parse(await readFile(path, 'utf8'))
      manifests.set(manifest.name, manifest)
    }
  }
  const root = JSON.parse(await readFile(join(target, 'package.json'), 'utf8'))
  const missing = []
  for (const path of (await files(join(target, '.github')))
    .map((path) => relative(target, path))
    .filter((path) => /\.ya?ml$/.test(path))) {
    const lines = (await readFile(join(target, path), 'utf8')).split('\n')
    lines.forEach((line, index) => {
      if (line.trimStart().startsWith('#')) return
      for (const match of line.matchAll(
        /\bpnpm +(?:--filter +(\S+) +)?(?:run +)?([a-z][\w:-]*)/g,
      )) {
        const [, filter, script] = match
        if (!filter && pnpmCommands.has(script)) continue
        if (filter && script === 'exec') continue
        const manifest = filter ? manifests.get(filter) : root
        if (!manifest?.scripts?.[script])
          missing.push(`${path}:${index + 1} pnpm ${filter ? `--filter ${filter} ` : ''}${script}`)
      }
    })
  }
  assert.deepEqual(missing, [], `生成副本的 workflow 调用了不存在的脚本：\n${missing.join('\n')}`)
}

async function files(path) {
  const entries = await readdir(path, { withFileTypes: true })
  return (
    await Promise.all(
      entries.map((entry) =>
        entry.isDirectory() ? files(join(path, entry.name)) : [join(path, entry.name)],
      ),
    )
  ).flat()
}

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

async function readBase(target) {
  return JSON.parse(await readFile(join(target, '.template-base.json'), 'utf8'))
}

test('生成器主题与预设 CSS 文件、配置允许值保持一致', async () => {
  const styles = new URL('../packages/ui/src/styles/presets/', import.meta.url)
  const cssThemes = (await readdir(styles))
    .filter((name) => name.endsWith('.css'))
    .map((name) => name.slice(0, -4))
    .sort()
  const config = await readFile(
    new URL('../packages/config/src/template.ts', import.meta.url),
    'utf8',
  )
  const declaration = config.match(/export const uiPresets\s*=\s*(\[[^\]]*\])\s*as const/)
  assert.ok(declaration, '配置应声明 uiPresets 常量名单')
  const configThemes = JSON.parse(declaration[1].replaceAll("'", '"'))
  assert.deepEqual([...themeNames].sort(), cssThemes)
  assert.deepEqual([...themeNames].sort(), configThemes.sort())
})

generatorTest('付款项目标识随生成名称更新，并符合长度限制', async (t) => {
  const f = await fixture(t)
  const path = 'template.config.ts'
  const first = await createProject(f.input, f.source)
  const firstConfig = await readFile(join(first.target, path), 'utf8')
  assert.match(firstConfig, /billing: \{[^}]*appId: 'acme'/)

  const sourceConfig = await readFile(join(f.source, path), 'utf8')
  await f.file(path, sourceConfig.replace("billing: { providers: ['stripe'] }, ", ''))
  const defaultBilling = await createProject(
    { ...f.input, name: 'default-billing', output: join(f.dir, 'default-billing') },
    f.source,
  )
  assert.match(
    await readFile(join(defaultBilling.target, path), 'utf8'),
    /billing: \{ enabled: true, appId: 'default-billing' \}/,
  )

  await f.file(path, sourceConfig.replace('billing: {', "billing: { appId: 'myapp',"))
  for (const [name, appId] of [
    ['a', 'a0'],
    ['long-project-name', 'long-projec-cb44'],
    ['long-project-name-other', 'long-projec-761e'],
  ]) {
    const result = await createProject({ ...f.input, name, output: join(f.dir, name) }, f.source)
    const config = await readFile(join(result.target, path), 'utf8')
    assert.deepEqual(
      Array.from(config.matchAll(/\bappId: '([^']+)'/g), (match) => match[1]),
      [appId],
    )
  }
})

generatorTest('官方主页属于各项目自己：从填过的项目生成时清空，保留字段', async (t) => {
  const f = await fixture(t)
  const path = 'template.config.ts'
  const source = await readFile(join(f.source, path), 'utf8')
  await f.file(
    path,
    source.replace('app: { name:', "app: { sameAs: ['https://github.com/fixture'], name:"),
  )
  const config = await readFile(join((await createProject(f.input, f.source)).target, path), 'utf8')
  assert.match(config, /sameAs['"]?:\s*\[\]/)
  assert.doesNotMatch(config, /github\.com\/fixture/)
})

const GEO_FACTS = 'apps/web/scripts/geo-facts.project.mjs'
const PRICING_PREVIEW = 'apps/web/src/features/marketing/pricing-preview.project.ts'
const repoFile = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8')

generatorTest('来源项目登记的上线文字与预告价格不带进新项目，写在导出上方的也不留', async (t) => {
  const f = await fixture(t)
  await f.file(
    GEO_FACTS,
    "const plans = ['$1234']\nexport const PROJECT_GEO_FACTS = {\n  '/plans': plans,\n}\n",
  )
  await f.file(
    PRICING_PREVIEW,
    "const projectPlan = { price: { month: 123456 } }\nexport const PROJECT_PRICING_PREVIEW = { currency: 'usd', plans: [projectPlan] }\n",
  )
  const { target } = await createProject(f.input, f.source)
  for (const [path, blank] of [
    [GEO_FACTS, 'export const PROJECT_GEO_FACTS = {}\n'],
    [PRICING_PREVIEW, 'export const PROJECT_PRICING_PREVIEW: PricingPreview | null = null\n'],
  ]) {
    const written = await readFile(join(target, path), 'utf8')
    assert.ok(written.endsWith(`\n${blank}`), path)
    assert.doesNotMatch(written, /1234/, path)
    // 衍生项目里这两个文件写着自己的内容，只在模板里核对
    if (!existsSync(new URL('../.template-base.json', import.meta.url)))
      assert.equal(
        written,
        await repoFile(path),
        `${path} 与 create-project.mjs 的 BLANK_PROJECT_FILES 要一起改`,
      )
  }
})

generatorTest('来源项目打开的预告开关不带进新项目，不论属性怎么写', async (t) => {
  for (const [index, fields] of [
    'marketing: { enabled: true, pricingPreview: true, stats: { items: [] } },',
    "marketing: { enabled: true, 'pricingPreview': true },",
    'marketing: { enabled: true, "pricingPreview"  :\n    true },',
    'marketing: { ...marketingDefaults, pricingPreview: true },',
    'marketing: { ...marketingDefaults /* pricingPreview: true */ },',
    '// marketing: { pricingPreview: true }\n',
    '"marketing": { enabled: true, pricingPreview: true },',
  ].entries()) {
    const f = await fixture(t)
    const config = await readFile(join(f.source, 'template.config.ts'), 'utf8')
    await f.file(
      'template.config.ts',
      config.replace('defineTemplateConfig({', `defineTemplateConfig({\n  ${fields}`),
    )
    const { target } = await createProject(
      { ...f.input, output: join(f.dir, `preview-${index}`) },
      f.source,
    )
    const written = await readFile(join(target, 'template.config.ts'), 'utf8')
    assert.match(written, /pricingPreview['"]?\s*:\s*false/, fields)
    assert.doesNotMatch(written, /pricingPreview['"]?\s*:\s*true/, fields)
  }
})

generatorTest('四套主题写入配置和基准；省略时使用 neutral', async (t) => {
  const f = await fixture(t)
  for (const theme of [undefined, ...themeNames]) {
    const result = await createProject(
      { ...f.input, theme, output: join(f.dir, theme ?? 'default') },
      f.source,
    )
    const preset = theme ?? 'neutral'
    assert.equal(result.options.theme, preset)
    assert.match(
      await readFile(join(result.target, 'template.config.ts'), 'utf8'),
      new RegExp(
        `ui: \\{ preset: '${preset}', shape: 'rounded', density: 'default', appLayout: 'sidebar' \\}`,
      ),
    )
    assert.equal((await readBase(result.target)).params.theme, preset)
  }
})

generatorTest('非法 CLI 主题列出预设且不写输出目录；help 说明主题参数', async (t) => {
  const f = await fixture(t)
  const command = fileURLToPath(new URL('./create-project.mjs', import.meta.url))
  const invalid = spawnSync(
    process.execPath,
    [
      command,
      '--name',
      'acme',
      '--domain',
      'acme.example',
      '--theme',
      'red',
      '--output',
      f.input.output,
      '--skip-check',
    ],
    { encoding: 'utf8' },
  )
  assert.equal(invalid.status, 1)
  assert.match(invalid.stderr, /--theme.*neutral, blue, violet, green/)
  await assert.rejects(stat(f.input.output), { code: 'ENOENT' })
  const help = spawnSync(process.execPath, [command, '--help'], { encoding: 'utf8' })
  assert.equal(help.status, 0)
  assert.match(help.stdout, /--theme neutral\|blue\|violet\|green（默认 neutral）/)
})

generatorTest('源配置的 ui 未设置 preset 时插入主题并保留其他选项', async (t) => {
  const f = await fixture(t)
  const config = await readFile(join(f.source, 'template.config.ts'), 'utf8')
  for (const [id, ui] of [
    ['shape', "ui: { shape: 'pill' }"],
    ['empty', 'ui: {}'],
    ['absent', ''],
  ]) {
    await f.file('template.config.ts', config.replace(/ui: \{[^}]+\},/, ui ? `${ui},` : ''))
    const result = await createProject(
      { ...f.input, theme: 'blue', output: join(f.dir, id) },
      f.source,
    )
    const generated = await readFile(join(result.target, 'template.config.ts'), 'utf8')
    assert.match(generated, /ui: \{[^}]*preset: 'blue'/)
    if (id === 'shape') assert.match(generated, /ui: \{[^}]*shape: 'pill'/)
    if (id === 'empty') assert.match(generated, /ui: \{ preset: 'blue' \}/)
  }
})

generatorTest('带连字符的项目名：下划线前缀按同一规则改名，从该副本再次生成也能对上', async (t) => {
  const f = await fixture(t)
  await f.file('scripts/probe.sql', "where datname ~ '^fixture_wt_'\nFIXTURE_KEY=1\nfixture-web\n")
  const first = await createProject(
    { ...f.input, name: 'review-scope', output: join(f.dir, 'review-scope') },
    f.source,
  )
  assert.equal(
    await readFile(join(first.target, 'scripts/probe.sql'), 'utf8'),
    "where datname ~ '^review_scope_wt_'\nREVIEW_SCOPE_KEY=1\nreview-scope-web\n",
  )
  const second = await createProject(
    { ...f.input, name: 'second-probe', output: join(f.dir, 'second-probe') },
    first.target,
  )
  assert.equal(
    await readFile(join(second.target, 'scripts/probe.sql'), 'utf8'),
    "where datname ~ '^second_probe_wt_'\nSECOND_PROBE_KEY=1\nsecond-probe-web\n",
  )
})

generatorTest('从生成副本再次生成仅更新一份主题与分析配置，保留其他 UI 选项', async (t) => {
  const f = await fixture(t)
  const config = await readFile(join(f.source, 'template.config.ts'), 'utf8')
  await f.file(
    'template.config.ts',
    config.replace("shape: 'rounded', density: 'default'", "shape: 'pill', density: 'compact'"),
  )
  const first = await createProject({ ...f.input, theme: 'blue', analytics: 'off' }, f.source)
  const second = await createProject(
    {
      ...f.input,
      name: 'second',
      output: join(f.dir, 'second'),
      target: 'selfhost',
      theme: 'violet',
      analytics: 'plausible',
      'plausible-domain': 'second-site',
      'plausible-host': 'https://analytics.second.example',
    },
    first.target,
  )
  const file = '/bootstrap/template.config.ts'
  const tsconfig = '/bootstrap/tsconfig.json'
  const api = new API({
    cwd: '/bootstrap',
    fs: createVirtualFileSystem({
      [tsconfig]: JSON.stringify({
        compilerOptions: { noLib: true, noResolve: true },
        files: [file],
      }),
      [file]: await readFile(join(second.target, 'template.config.ts'), 'utf8'),
    }),
  })
  try {
    const snapshot = api.updateSnapshot({ openProjects: [tsconfig] })
    try {
      const source = snapshot.getProject(tsconfig).program.getSourceFile(file)
      const root = source.statements.find(ts.isExportAssignment).expression.arguments[0]
      const property = (object, name) => {
        const matches = object.properties.filter((entry) => entry.name.text === name)
        assert.equal(matches.length, 1, `${name} 应只声明一次`)
        return matches[0].initializer
      }
      const ui = property(root, 'ui')
      assert.equal(property(ui, 'preset').text, 'violet')
      assert.equal(property(ui, 'shape').text, 'pill')
      assert.equal(property(ui, 'density').text, 'compact')
      const analytics = property(root, 'analytics')
      assert.equal(property(analytics, 'plausibleDomain').text, 'second-site')
      assert.equal(property(analytics, 'plausibleHost').text, 'https://analytics.second.example')
      assert.equal(property(property(root, 'features'), 'analytics').text, 'plausible')
    } finally {
      snapshot.dispose()
    }
  } finally {
    api.close()
  }
})

generatorTest(
  '初始化项目设计记录，保留模板组件和锁的字节，并改名、格式化项目自有扩展',
  async (t) => {
    const f = await fixture(t)
    const { devDependencies } = JSON.parse(
      await readFile(new URL('../package.json', import.meta.url)),
    )
    await f.file(
      'package.json',
      JSON.stringify({
        name: 'fixture-template',
        devDependencies: { '@biomejs/biome': devDependencies['@biomejs/biome'] },
      }),
    )
    await symlink(
      fileURLToPath(new URL('../node_modules', import.meta.url)),
      join(f.source, 'node_modules'),
    )
    await f.file(
      'biome.json',
      JSON.stringify({
        files: { includes: ['**', '!.template-base.json'] },
        formatter: { indentStyle: 'space', lineWidth: 100 },
        javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
      }),
    )
    const component = '// 可原样移植的模板组件\r\nexport const Button = () => null\r\n'
    const lock = '{"src/components/button.tsx":"0123456789abcdef"}\n'
    const extension = '// FixtureApp @fixture/ui\nexport const configure = () => ({})\n'
    await f.file('packages/ui/src/components/button.tsx', component)
    await f.file('packages/ui/components.lock.json', lock)
    const extensions = [
      'apps/web/src/features/theme/html-attributes.ts',
      'apps/web/src/features/share-cards/share-cards.sites.ts',
      'apps/web/src/features/share-cards/share-cards.project.ts',
      'apps/web/src/features/share-cards/share-cards.theme.ts',
      'apps/web/src/features/share-cards/share-cards.fonts.ts',
      'apps/web/src/features/ai/message-parts.project.tsx',
      'apps/web/src/features/ai/chat-composer.project.tsx',
      'apps/web/scripts/critical-css.project.mjs',
      'apps/web/scripts/vite-plugins.project.ts',
      'apps/web/src/features/seo/pages.project.ts',
      'apps/web/src/features/seo/private-paths.project.ts',
      'packages/db/src/settings.project.ts',
      'packages/ai/src/feature-models.project.ts',
      'packages/shared/src/token-params.project.ts',
      'apps/web/src/features/app-shell/nav.project.ts',
      'apps/web/src/front/project.ts',
      'apps/web/src/front/config.project.ts',
      'apps/web/src/features/app-shell/root-fallbacks.project.tsx',
      'apps/web/src/features/admin/step-up/step-up.project.ts',
      'apps/web/src/features/auth/auth-pages.project.ts',
      'plugins/studio/src/studio.project.ts',
      'plugins/studio/src/moderation.project.ts',
    ]
    for (const path of extensions) await f.file(path, extension)
    const fonts = 'apps/web/src/features/theme/fonts.project.ts'
    await f.file(
      fonts,
      "import type { OptionalProjectFontPreload, ProjectFontPreload } from '@fixture/ui/fonts'\n",
    )
    await f.file('docs/design-system/prototypes/review.html', 'TEMPLATE_PROTOTYPE_SENTINEL')
    await f.file('scripts/check-ui.allow.local.json', '{"exceptions":{"old-project":[]}}')
    const name = 'product-resources-with-long-scope'
    const result = await createProject({ ...f.input, name }, f.source)
    assert.deepEqual(
      JSON.parse(await readFile(join(result.target, 'scripts/check-ui.allow.local.json'), 'utf8')),
      { exceptions: {}, pendingReplacement: {} },
    )
    const readme = await readFile(join(result.target, 'docs/design/README.md'), 'utf8')
    for (const path of [
      'visual-system.md',
      'references/',
      'prototypes/',
      'prototypes/README.md',
      'forks.md',
      `@${name}/ui/project`,
      'scripts/check-ui.allow.local.json',
      'arbitrary-class',
      '按文件登记所需规则与原因',
    ])
      assert.ok(readme.includes(path), `缺少项目设计位置：${path}`)
    // 技能引用的项目原型索引随生成创建，只有表头
    const index = await readFile(join(result.target, 'docs/design/prototypes/README.md'), 'utf8')
    assert.match(index, /\| 页面 \/ 路由 \| 画布链接 \|/)
    assert.doesNotMatch(index, /TEMPLATE_PROTOTYPE_SENTINEL|JL1raENWEr8nomz7sqvHce/)
    await assert.rejects(stat(join(result.target, 'docs/design-system/prototypes')), {
      code: 'ENOENT',
    })
    assert.equal(
      await readFile(join(result.target, 'packages/ui/src/components/button.tsx'), 'utf8'),
      component,
    )
    assert.equal(
      await readFile(join(result.target, 'packages/ui/components.lock.json'), 'utf8'),
      lock,
    )
    for (const path of extensions)
      assert.equal(
        await readFile(join(result.target, path), 'utf8'),
        `// ${name} @${name}/ui\nexport const configure = () => ({})\n`,
      )
    assert.equal(
      await readFile(join(result.target, fonts), 'utf8'),
      `import type {\n  OptionalProjectFontPreload,\n  ProjectFontPreload,\n} from '@${name}/ui/fonts'\n`,
    )
    const generated = (await files(result.target)).sort()
    const before = await Promise.all(generated.map((path) => readFile(path)))
    await postprocessProject(result.target, { source: f.source })
    assert.deepEqual((await files(result.target)).sort(), generated)
    assert.deepEqual(await Promise.all(generated.map((path) => readFile(path))), before)
  },
)

generatorTest('模板组件与锁清单含需要改名的内容时拒绝生成', async (t) => {
  const f = await fixture(t)
  for (const [id, path, content] of [
    [
      'component',
      'packages/ui/src/components/button.tsx',
      "import { config } from '@fixture/config'\n",
    ],
    ['lock', 'packages/ui/components.lock.json', '{"fixture-template":"0123456789abcdef"}\n'],
  ]) {
    await t.test(id, async () => {
      await f.file(path, content)
      await assert.rejects(
        createProject({ ...f.input, output: join(f.dir, id) }, f.source),
        (error) => error.message.includes(path) && /需要项目改名/.test(error.message),
      )
      await rm(join(f.source, path))
    })
  }
})

generatorTest('模板基准记录来源状态、完整参数和实际迁移，不继承副本记录', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'bootstrap-base-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const source = join(temp, 'source')
  // 真实 HEAD 的独立 clone：tag、origin 与脏文件都只修改临时仓库。
  git(fileURLToPath(new URL('..', import.meta.url)), 'clone', '--quiet', '--no-local', '.', source)
  git(source, 'config', 'user.name', 'Template Personal Identity')
  git(source, 'config', 'user.email', 'personal-identity@example.invalid')
  for (const tag of git(source, 'tag', '--points-at', 'HEAD').split('\n').filter(Boolean)) {
    if (tag.startsWith('template-v')) git(source, 'tag', '-d', tag)
  }
  git(
    source,
    'remote',
    'set-url',
    'origin',
    'https://token-user:private-token@github.com/example/template.git',
  )
  const commit = git(source, 'rev-parse', 'HEAD')
  const input = { name: 'acme', domain: 'acme.example' }
  const clean = await createProject({ ...input, output: join(temp, 'clean') }, source)
  const base = await readBase(clean.target)
  assert.deepEqual(Object.keys(base).sort(), [
    'clean',
    'commit',
    'migrations',
    'params',
    'repository',
    'schemaVersion',
    'version',
  ])
  assert.equal(base.schemaVersion, 1)
  assert.equal(base.repository, 'https://github.com/example/template')
  assert.equal(base.commit, commit)
  assert.match(base.commit, /^[a-f0-9]{40}$/)
  assert.equal(base.clean, true)
  assert.equal(base.version, null)
  assert.deepEqual(base.params, {
    ai: ['text', 'image', 'video'],
    billing: ['stripe', 'paypal'],
    'billing-enabled': true,
    'credits-enabled': true,
    domain: 'https://acme.example',
    features: ['blog'],
    i18n: true,
    'image-namespace': 'ghcr.io/configure-owner/acme',
    locale: 'en',
    marketing: true,
    'media-providers': ['fal', 'workers-ai'],
    'multi-tenant': false,
    name: 'acme',
    oauth: ['google', 'github'],
    // 新项目不带预发，偏离缺省（on）所以写入记录
    staging: 'off',
    'support-email': 'support@acme.example',
    target: 'cloudflare',
    theme: 'neutral',
    turnstile: true,
  })
  const journal = JSON.parse(
    await readFile(join(clean.target, 'packages/db/migrations/meta/_journal.json'), 'utf8'),
  )
  assert.deepEqual(
    base.migrations,
    journal.entries.map((entry) => entry.tag),
  )
  assert.ok(base.migrations.length > 0)
  const serialized = JSON.stringify(base)
  for (const forbidden of [
    source,
    clean.target,
    temp,
    'token-user',
    'private-token',
    'Template Personal Identity',
    'personal-identity@example.invalid',
  ])
    assert.ok(!serialized.includes(forbidden), `基准记录泄露：${forbidden}`)

  // 记录由工具读写，不按 biome 排版；副本的 biome 配置必须排除它，否则衍生项目 pnpm check 失败。
  const biome = JSON.parse(await readFile(join(clean.target, 'biome.json'), 'utf8'))
  assert.ok(biome.files.includes.includes('!.template-base.json'))

  git(source, 'tag', '-a', 'template-v9.9.9', '-m', 'temporary test version')
  git(source, 'remote', 'set-url', 'origin', 'git@github.com:example/template.git')
  const tagged = await createProject({ ...input, output: join(temp, 'tagged') }, source)
  assert.deepEqual(await readBase(tagged.target), { ...base, version: '9.9.9' })

  await writeFile(join(source, 'UNCOMMITTED.txt'), 'temporary dirty source\n')
  const dirty = await createProject({ ...input, output: join(temp, 'dirty') }, source)
  assert.deepEqual(await readBase(dirty.target), { ...base, clean: false, version: '9.9.9' })

  // 原记录故意使用不同提交与迁移，重新生成必须从新源状态和输出 journal 建立记录。
  await writeFile(
    join(clean.target, '.template-base.json'),
    JSON.stringify({
      ...base,
      repository: 'https://example.invalid/stale',
      commit: 'f'.repeat(40),
      version: '1.0.0',
      clean: true,
      migrations: ['9999_stale'],
    }),
  )
  const regenerated = await createProject(
    { name: 'second', domain: 'second.example', output: join(temp, 'regenerated') },
    clean.target,
  )
  const next = await readBase(regenerated.target)
  assert.equal(next.clean, false)
  assert.equal(next.commit, null)
  assert.equal(next.repository, null)
  assert.equal(next.version, null)
  assert.equal(next.params.name, 'second')
  assert.equal(next.params.domain, 'https://second.example')
  const nextJournal = JSON.parse(
    await readFile(join(regenerated.target, 'packages/db/migrations/meta/_journal.json'), 'utf8'),
  )
  assert.deepEqual(
    next.migrations,
    nextJournal.entries.map((entry) => entry.tag),
  )
  assert.ok(!JSON.stringify(next).includes('9999_stale'))

  await rm(join(source, '.git'), { recursive: true, force: true })
  const unversioned = await createProject({ ...input, output: join(temp, 'no-git') }, source)
  assert.deepEqual(await readBase(unversioned.target), {
    ...base,
    repository: null,
    commit: null,
    clean: false,
    version: null,
  })
})

generatorTest('真实模板同源同参数在不同输出、umask 和环境下逐文件确定', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'bootstrap-deterministic-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const source = join(temp, 'source')
  git(fileURLToPath(new URL('..', import.meta.url)), 'clone', '--quiet', '--no-local', '.', source)
  const originalMask = process.umask()
  const environment = ['TZ', 'USER', 'HOSTNAME', 'SOURCE_DATE_EPOCH']
  const originalEnvironment = Object.fromEntries(environment.map((key) => [key, process.env[key]]))
  try {
    for (const target of ['cloudflare', 'selfhost']) {
      const input = {
        name: `deterministic-${target}`,
        domain: `${target}.example`,
        target,
        locale: 'zh',
        theme: 'violet',
        features: 'newsletter,waitlist',
        oauth: 'github',
        'media-providers': 'workers-ai',
        'image-namespace': `ghcr.io/example/deterministic-${target}`,
      }
      process.umask(0o022)
      Object.assign(process.env, {
        TZ: 'UTC',
        USER: 'first-user',
        HOSTNAME: 'first-host',
        SOURCE_DATE_EPOCH: '1',
      })
      const first = await createProject({ ...input, output: join(temp, `${target}-first`) }, source)
      process.umask(0o077)
      Object.assign(process.env, {
        TZ: 'Pacific/Honolulu',
        USER: 'second-user',
        HOSTNAME: 'second-host',
        SOURCE_DATE_EPOCH: '2000000000',
      })
      const second = await createProject(
        { ...input, output: join(temp, `${target}-second`) },
        source,
      )
      const firstFiles = (await files(first.target))
        .map((path) => relative(first.target, path))
        .sort()
      const secondFiles = (await files(second.target))
        .map((path) => relative(second.target, path))
        .sort()
      assert.deepEqual(firstFiles, secondFiles)
      await assertWorkflowScriptsExist(first.target)
      for (const path of [
        'PROJECT_SETUP.md',
        '.dev.vars.example',
        '.template-base.json',
        'scripts/check-ui.allow.local.json',
        'docs/design/README.md',
      ])
        assert.ok(firstFiles.includes(path), `必须比较生成文件：${path}`)
      for (const path of firstFiles) {
        const firstPath = join(first.target, path)
        const secondPath = join(second.target, path)
        assert.deepEqual(
          await readFile(firstPath),
          await readFile(secondPath),
          `${target} 内容不一致：${path}`,
        )
        assert.equal(
          (await stat(firstPath)).mode & 0o777,
          (await stat(secondPath)).mode & 0o777,
          `${target} 权限不一致：${path}`,
        )
      }
    }
  } finally {
    process.umask(originalMask)
    for (const key of environment) {
      if (originalEnvironment[key] === undefined) delete process.env[key]
      else process.env[key] = originalEnvironment[key]
    }
  }
})

generatorTest('副本跳过源项目清单、模板测试与发布材料，保留运行脚本', async (t) => {
  const excluded = [
    'docs/growth-sources.md',
    'scripts/deploy/resources-lib.test.mjs',
    'scripts/deploy/resources.test.mjs',
    'scripts/template-base.test.mjs',
    'scripts/template-sync.test.mjs',
    'scripts/template-sync/infer.test.mjs',
    'scripts/template-sync/migrations.test.mjs',
    'scripts/template-release.mjs',
    'scripts/template-release.test.mjs',
    '.github/workflows/template-release.yml',
    '.github/workflows/template-release-checks.yml',
  ]
  const runtime = [
    'scripts/deploy/resources.mjs',
    'scripts/deploy/resources-lib.mjs',
    'scripts/deploy/cloudflare-api.test.mjs',
    'scripts/deploy/verify-activation.mjs',
    'scripts/deploy/verify-activation.test.mjs',
    'scripts/template-base.mjs',
    'scripts/template-sync.mjs',
    'scripts/template-sync/infer.mjs',
    'scripts/template-sync/upgrades.mjs',
    'scripts/template-sync/migrations.mjs',
  ]
  for (const present of [false, true]) {
    const f = await fixture(t)
    for (const path of runtime) await f.file(path, '// runtime script\n')
    if (present) for (const path of excluded) await f.file(path, 'TEMPLATE_ONLY_SENTINEL\n')
    const result = await createProject(f.input, f.source)
    const generated = (await files(result.target)).map((path) => relative(result.target, path))
    for (const path of excluded) assert.ok(!generated.includes(path), `模板专用文件仍存在：${path}`)
    for (const path of runtime)
      assert.equal(await readFile(join(result.target, path), 'utf8'), '// runtime script\n')
    const ci = await readFile(join(result.target, '.github/workflows/ci.yml'), 'utf8')
    assert.match(ci, /run: pnpm check/)
    assert.match(ci, /- run: pnpm typecheck/)
    assert.doesNotMatch(ci, /test:create-project|if: always/)
  }
})

generatorTest('events-dlq 的默认、staging 和 production 队列与消费者一致改名', async (t) => {
  const f = await fixture(t)
  const name = 'my-events-dlq'
  const queues = (suffix) => ({
    producers: [{ queue: `events-dlq${suffix}`, binding: 'EVENTS_DLQ' }],
    consumers: [
      { queue: `events${suffix}`, dead_letter_queue: `events-dlq${suffix}` },
      { queue: `events-dlq${suffix}` },
    ],
  })
  await f.file(
    'apps/jobs/wrangler.jsonc',
    JSON.stringify({
      queues: queues(''),
      env: {
        staging: { queues: queues('-staging') },
        production: { queues: queues('-production') },
      },
    }),
  )
  const names = ['events-dlq', 'events-dlq-staging', 'events-dlq-production']
  await f.file(
    'apps/jobs/src/queues/events-dead-letter.ts',
    "export const sourceQueue = (queue) => queue.replace('events-dlq', 'events')\n",
  )
  for (const path of [
    'apps/jobs/src/handlers.ts',
    'apps/jobs/test/events-dead-letter.unit.test.ts',
  ])
    await f.file(path, `const queues = ${JSON.stringify(names)}\n`)
  await f.file(
    'docs/runbooks/production-neon.md',
    'wrangler queues create events-dlq-staging --env staging\n`events-dlq-staging` 已建\n',
  )
  const result = await createProject({ ...f.input, name }, f.source)
  assert.equal(
    await readFile(join(result.target, 'docs/runbooks/production-neon.md'), 'utf8'),
    `wrangler queues create ${name}-events-dlq-staging --env staging\n\`events-dlq-staging\` 已建\n`,
  )
  const config = JSON.parse(await readFile(join(result.target, 'apps/jobs/wrangler.jsonc'), 'utf8'))
  for (const [environment, suffix] of [
    [config, ''],
    [config.env.staging, '-staging'],
    [config.env.production, '-production'],
  ]) {
    assert.deepEqual(environment.queues, {
      producers: [{ queue: `${name}-events-dlq${suffix}`, binding: 'EVENTS_DLQ' }],
      consumers: [
        { queue: `${name}-events${suffix}`, dead_letter_queue: `${name}-events-dlq${suffix}` },
        { queue: `${name}-events-dlq${suffix}` },
      ],
    })
  }
  for (const path of [
    'apps/jobs/src/handlers.ts',
    'apps/jobs/test/events-dead-letter.unit.test.ts',
  ])
    assert.equal(
      await readFile(join(result.target, path), 'utf8'),
      `const queues = ${JSON.stringify(names.map((queue) => `${name}-${queue}`))}\n`,
    )
  const mapping = await readFile(
    join(result.target, 'apps/jobs/src/queues/events-dead-letter.ts'),
    'utf8',
  )
  const { sourceQueue } = await import(`data:text/javascript,${encodeURIComponent(mapping)}`)
  for (const suffix of ['', '-staging', '-production'])
    assert.equal(sourceQueue(`${name}-events-dlq${suffix}`), `${name}-events${suffix}`)
})

generatorTest('生成副本带上「向模板反馈问题」规则入口与 template-sync 技能两份', async (t) => {
  const f = await fixture(t)
  const repo = fileURLToPath(new URL('..', import.meta.url))
  const paths = [
    'AGENTS.md',
    '.agents/skills/template-sync/SKILL.md',
    '.claude/skills/template-sync/SKILL.md',
  ]
  for (const path of paths) await f.file(path, await readFile(join(repo, path), 'utf8'))
  const result = await createProject(f.input, f.source)
  for (const path of paths) {
    const text = await readFile(join(result.target, path), 'utf8')
    assert.match(text, /脱敏报告/, path)
    assert.match(text, /经同意|同意后/, path)
  }
})

generatorTest('生成副本改名与配置，排除各级密钥、链接和产物', async (t) => {
  const f = await fixture(t)
  for (const path of [
    '.git/config',
    '.dev.vars',
    '.dev.vars.staging',
    '.env.local',
    '.env.worktree',
    'image-artifacts/web.tar',
    'image-set/image-set.json',
    'secrets/auth_secret',
    'certs/server/private',
    '.data/job-owners/executor.json',
    'apps/jobs/.data/job-owners/executor.json',
    'apps/jobs/job-owners/executor.json',
    'apps/web/.dev.vars',
    'apps/jobs/.env.production',
    'node_modules/secret',
    '.wrangler/state/data',
    'apps/web/wrangler.deploy.json',
    'apps/jobs/wrangler.deploy.json',
    'apps/web/dist/out',
    '.turbo/cache',
    'coverage/out',
    'openspec/changes/pending/tasks.md',
    'release-bundle/release.json',
    'deploy/selfhost/release/__pycache__/bundle.cpython-312.pyc',
    'selfhost-release-fixture.tar.gz',
    'scripts/probes/x/results/config.json',
  ]) {
    await f.file(path, 'SENSITIVE_SENTINEL')
    await chmod(join(f.source, path), 0o000)
  }
  await f.file(
    'docs/fixture-template.md',
    'fixture-template FixtureApp @fixture/config fixture_dev',
  )
  await f.file('assets/icon.bin', Buffer.from([255, 216, 255]))
  await f.file('infra/.env.example', 'PASSWORD=\n')
  const external = join(f.dir, 'secret.txt')
  await writeFile(external, 'SENSITIVE_SENTINEL')
  await symlink(external, join(f.source, 'linked-secret'))
  const result = await createProject(
    {
      ...f.input,
      locale: 'zh',
      ai: 'text',
      features: 'waitlist,newsletter',
      billing: '',
      oauth: '',
      turnstile: 'false',
    },
    f.source,
  )
  const generated = await files(result.target)
  for (const path of generated) {
    assert.doesNotMatch(path, /fixture-template/)
    const content = await readFile(path)
    if (!content.includes(0)) {
      assert.doesNotMatch(
        content.toString(),
        /fixture-template|FixtureApp|@fixture\/|SENSITIVE_SENTINEL/,
      )
    }
  }
  assert.deepEqual(
    await readFile(join(result.target, 'assets/icon.bin')),
    Buffer.from([255, 216, 255]),
  )
  const config = await readFile(join(result.target, 'template.config.ts'), 'utf8')
  assert.match(config, /defaultLocale: 'zh'/)
  assert.match(config, /image: false/)
  assert.match(config, /"waitlist":true/)
  const wrangler = JSON.parse(
    await readFile(join(result.target, 'apps/web/wrangler.jsonc'), 'utf8'),
  )
  assert.equal(wrangler.name, 'acme-web')
  assert.equal(wrangler.hyperdrive[0].id, '00000000000000000000000000000000')
  assert.equal(wrangler.env.staging.vars.APP_URL, 'https://staging.acme.example')
  assert.equal(wrangler.env.production.vars.APP_URL, 'https://acme.example')
  assert.equal(wrangler.vars.PAYMENT_MODE, 'test')
  assert.equal(wrangler.env.staging.vars.PAYMENT_MODE, 'test')
  // 生成副本可带 production 环境块，但不得预置支付模式（payment-mode：缺省即关闭支付，live 需另行配置）
  assert.equal(wrangler.env.production.vars.PAYMENT_MODE, undefined)
  assert.equal(wrangler.workflows, undefined)
  assert.equal(wrangler.ai, undefined)
  assert.equal(wrangler.env.staging.ai, undefined)
  for (const [env, bucket] of [
    [wrangler, 'acme-files'],
    [wrangler.env.staging, 'acme-files-staging'],
  ]) {
    assert.equal(env.r2_buckets[0].bucket_name, bucket)
    assert.equal(env.vars.R2_FILES_BUCKET, bucket)
  }
  for (const key of ['R2_ACCOUNT_ID', 'AI_GATEWAY_ACCOUNT_ID', 'AI_GATEWAY_ID']) {
    assert.equal(wrangler.env.staging.vars[key], '')
  }
  assert.match(result.report, /R2：查找或创建 `FILES` 绑定的私有桶，例如 `acme-files-staging`/)
  assert.match(result.report, /SENTRY_DSN/)
  assert.match(result.report, /SENTRY_AUTH_TOKEN/)
  assert.match(result.report, /BOOTSTRAP_ADMIN_EMAILS（可选，仅 web/)
  assert.match(result.report, /已验证且未封禁才提升/)
  assert.match(result.report, /移除名单不会自动撤销/)
  assert.match(result.report, /admin\/billing\/plans/)
  assert.match(
    await readFile(join(result.target, 'apps/web/.dev.vars.example'), 'utf8'),
    /^BOOTSTRAP_ADMIN_EMAILS=$/m,
  )
  // 应用的 .dev.vars.example 原样保留模板内容（含假值与说明），不能被生成器改写成空值骨架；
  // 模板没有的应用示例（如 jobs）也不能凭空生成（MemeWhirl 生成后发现）
  for (const app of ['web', 'jobs']) {
    const source = join(f.source, `apps/${app}/.dev.vars.example`)
    const generated = join(result.target, `apps/${app}/.dev.vars.example`)
    if (existsSync(source))
      assert.equal(
        await readFile(generated, 'utf8'),
        await readFile(source, 'utf8'),
        `apps/${app}/.dev.vars.example 必须与模板逐字节一致`,
      )
    else assert.ok(!existsSync(generated), `模板没有 apps/${app}/.dev.vars.example，副本不应生成`)
  }
  // 本地 .dev.vars 从各应用的 .dev.vars.example 复制：其中生效的键不能与 wrangler.jsonc 的 vars 同名，
  // 否则空值会盖掉 wrangler 变量，本地开发与浏览器测试启动即失败（MemeWhirl 生成后发现）
  for (const app of ['web', 'jobs']) {
    const examplePath = join(result.target, `apps/${app}/.dev.vars.example`)
    if (!existsSync(examplePath)) continue
    const vars = Object.keys(
      parseJsonc(await readFile(join(result.target, `apps/${app}/wrangler.jsonc`), 'utf8')).vars ??
        {},
    )
    const emptyOverrides = (await readFile(examplePath, 'utf8'))
      .split('\n')
      .map((line) => /^([A-Z0-9_]+)=(.*)$/.exec(line))
      .filter((match) => match && match[2] === '' && vars.includes(match[1] ?? ''))
      .map((match) => match?.[1])
    assert.deepEqual(
      emptyOverrides,
      [],
      `apps/${app}/.dev.vars.example 不能用空值覆盖 wrangler vars`,
    )
  }
  assert.doesNotMatch(result.report, /R2_SECRET_ACCESS_KEY/)
  const worker = await readFile(join(result.target, 'apps/jobs/src/index.ts'), 'utf8')
  assert.match(worker, /new Set\(\['acme-email', 'acme-email-staging'\]\)/)
  assert.match(worker, /new Set\(\['acme-events', 'acme-events-staging'\]\)/)
  const queueFixtures = await readFile(join(result.target, 'apps/jobs/test/queues.test.ts'), 'utf8')
  assert.match(queueFixtures, /\['acme-email', 'acme-events-staging'\]/)
  assert.match(queueFixtures, /\['queue.register:acme-email'\]/)
  assert.match(
    await readFile(join(result.target, 'apps/jobs/src/handlers.ts'), 'utf8'),
    /\['acme-email', 'acme-events-staging'\]/,
  )
  assert.match(
    await readFile(join(result.target, 'apps/jobs/src/node/runtime.ts'), 'utf8'),
    /queues.register\('acme-email'/,
  )
  assert.match(
    await readFile(join(result.target, 'apps/web/src/node/runtime.ts'), 'utf8'),
    /createNodeQueueProducer\(db, 'acme-events'\)/,
  )
  const ci = await readFile(join(result.target, '.github/workflows/deploy-staging.yml'), 'utf8')
  assert.match(ci, /STAGING_URL: https:\/\/configure-staging-url\.invalid/)
  assert.doesNotMatch(ci, /old\.workers\.dev/)
  assert.deepEqual(
    JSON.parse(await readFile(join(result.target, 'scripts/deploy/files-cors.json'), 'utf8'))
      .origins,
    ['https://acme.example'],
  )
  assert.doesNotMatch(
    result.report,
    /FAL_KEY|Workflow：|STRIPE_SECRET|GOOGLE_CLIENT|第三方登录密钥/,
  )
  assert.deepEqual(wrangler.env.production.routes, [
    { pattern: 'configure-production-domain.invalid', custom_domain: true },
  ])
  const example = await readFile(join(result.target, '.dev.vars.example'), 'utf8')
  for (const line of example.split('\n').filter((line) => line && !line.startsWith('#'))) {
    if (line.startsWith('APP_URL=')) assert.equal(line, 'APP_URL=https://acme.example')
    else if (line.startsWith('PAYMENT_MODE=')) assert.equal(line, 'PAYMENT_MODE=test')
    else assert.match(line, /^[A-Z_]+=$/)
  }
  assert.match(example, /SENTRY_DSN=\n/)
  assert.match(result.report, /PAYMENT_MODE/)
  assert.match(result.report, /营销页面已启用，\/ 为营销首页/)
  assert.match(result.report, /多语言已启用，默认语言 zh/)
  assert.match(example, /^PAYMENT_MODE=test$/m)
  assert.doesNotMatch(
    example,
    /SENTRY_AUTH_TOKEN|SENTRY_ORG|SENTRY_PROJECT|STAGING_MIGRATION_DATABASE_URL/,
  )
  // 生成的模板也可以继续作为源，不依赖未加引号的对象键。
  await createProject({ ...f.input, name: 'next', output: join(f.dir, 'next') }, result.target)
})

generatorTest('交付只保留项目基线与必需夹具，模板历史及远程验收不复制', async (t) => {
  const f = await fixture(t)
  const omitted = [
    'docs/runbooks/evidence/selfhost/report.json',
    'docs/08-roadmap.md',
    'docs/09-parallel-plan.md',
    'docs/runbooks/selfhost-a-final.md',
    'docs/runbooks/selfhost-delivery-handoff.md',
    'docs/runbooks/p2-acceptance-stripe.md',
    'docs/runbooks/p2-acceptance-paypal.md',
    'docs/runbooks/p2-offline-acceptance.md',
    'docs/runbooks/staging-acceptance.md',
    'docs/runbooks/hyperdrive-tunnel.md',
    'docs/runbooks/selfhost-c-profile-resources.json',
    'scripts/orca/setup.sh',
    'scripts/probes/latency/run.mjs',
    'orca.yaml',
    '.worktreeinclude',
    'apps/web/e2e/staging-acceptance/acceptance.spec.ts',
    'apps/web/e2e/staging-acceptance/playwright.config.ts',
    'apps/web/e2e/staging-acceptance/local-setup.ts',
    'apps/web/src/plugins.worker.gen.ts',
    'apps/web/src/styles/plugins.node.gen.css',
    '.github/workflows/selfhost-features.yml',
    '.github/workflows/selfhost-release-acceptance.yml',
    'scripts/selfhost-features.mjs',
    'scripts/selfhost-features-routes.mjs',
    'scripts/create-project.test.mjs',
    'scripts/create-project.verify.test.mjs',
    'scripts/check-plugin-paths.baseline.json',
    'feature-artifacts/report.json',
  ]
  for (const path of omitted) await f.file(path, 'TEMPLATE_HISTORY_SENTINEL')
  const kept = [
    'openspec/specs/auth/spec.md',
    'openspec/config.yaml',
    '.agents/skills/new-module/SKILL.md',
    '.claude/skills/openspec-propose/SKILL.md',
    'packages/billing/src/paypal/fixtures/recorded/webhook.json',
    'apps/web/e2e/staging-acceptance/local-text-model.ts',
    'apps/web/e2e/staging-acceptance/accounts.ts',
    'apps/web/e2e/staging-acceptance/support.ts',
    'apps/web/e2e/staging-acceptance/fault-local-media.ts',
    'apps/web/e2e/staging-acceptance/fault-local-runtime.ts',
    'docs/runbooks/selfhost-deploy.md',
    'docs/runbooks/staging-neon.md',
    'docs/runbooks/production-neon.md',
    'docs/runbooks/p2-staging-preparation.md',
    'scripts/deploy/wait-healthy.mjs',
  ]
  for (const path of kept) await f.file(path, 'PROJECT_BASELINE_SENTINEL')
  await f.file(
    'docs/mixed.md',
    [
      '# 操作说明',
      '<!-- template-only:start -->',
      'product-res-ecs saas-template-evidence 170a06d37ad50396b19943eb6b77a21d',
      '<!-- template-only:end -->',
      '[历史](./08-roadmap.md) 与 [历史探针](../scripts/probes/latency/README.md)',
      '私有证据库 `saas-template-evidence:selfhost/report.json`',
      '[通用部署](./runbooks/selfhost-deploy.md)',
    ].join('\n'),
  )
  await f.file(
    '.agents/skills/quick-start/SKILL.md',
    '需完整矩阵时才运行 `pnpm test:create-project:verify`，\n其真实副本、CI 环境与清理模式见 `scripts/create-project.verify.test.mjs`。',
  )
  await f.file(
    '.claude/skills/add-ai-model/SKILL.md',
    '修改生成器时执行 `pnpm test:create-project`；用 `pnpm test:create-project:verify` 验收。',
  )
  await f.file(
    'package.json',
    JSON.stringify({
      name: 'fixture-template',
      scripts: {
        'create-project': 'node scripts/create-project',
        'test:create-project': 'node --test scripts/create-project.test.mjs',
        'test:create-project:verify': 'node --test scripts/create-project.verify.test.mjs',
        check: 'node scripts/deploy/wait-healthy.mjs',
      },
    }),
  )
  const result = await createProject(f.input, f.source)
  const paths = (await files(result.target)).map((path) => path.slice(result.target.length + 1))
  for (const path of omitted) assert.ok(!paths.includes(path), `模板材料仍被复制：${path}`)
  for (const path of kept) assert.ok(paths.includes(path), `项目基线被误排除：${path}`)
  const text = await readFile(join(result.target, 'docs/mixed.md'), 'utf8')
  assert.doesNotMatch(
    text,
    /TEMPLATE_HISTORY|saas-template-evidence|product-res-ecs|170a06d37ad50396b19943eb6b77a21d|template-only|08-roadmap|scripts\/probes/,
  )
  assert.match(text, /项目自身的私有验收记录/)
  assert.match(text, /\[通用部署\]\(\.\/runbooks\/selfhost-deploy.md\)/)
  for (const path of [
    '.agents/skills/quick-start/SKILL.md',
    '.claude/skills/add-ai-model/SKILL.md',
  ])
    assert.doesNotMatch(
      await readFile(join(result.target, path), 'utf8'),
      /test:create-project|create-project.verify.test/,
    )
  const manifest = JSON.parse(await readFile(join(result.target, 'package.json'), 'utf8'))
  assert.equal(manifest.scripts['test:create-project'], undefined)
  assert.equal(manifest.scripts['test:create-project:verify'], undefined)
  assert.equal(manifest.scripts['create-project'], 'node scripts/create-project')
})

generatorTest(
  '不带预发的副本：文档、技能、工作流与常用入口不再引导预发步骤，上线说明与实际一致',
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'bootstrap-no-staging-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const result = await createProject({
      name: 'acme',
      domain: 'acme.example',
      target: 'cloudflare',
      output: join(dir, 'acme'),
    })
    const problems = []
    const read = (rel) => readFile(join(result.target, rel), 'utf8')
    const scan = async (rel, test) =>
      (await read(rel)).split('\n').forEach((line, index) => {
        const problem = test(line)
        if (problem) problems.push(`${rel}:${index + 1} ${problem}：${line.slice(0, 120)}`)
      })
    // 预发操作步骤的写法（drop-derived-staging）。例外只有两种：写明只对「带预发 / 保留预发」的项目成立，
    // 或说明新项目「不再带」哪些预发材料；不能靠出现「模板」二字放过
    const step =
      /--env staging|deploy-staging|STAGING_URL|staging-neon|p2-staging-preparation|staging:check-secrets|deploy:staging|staging 验收|预发验收|先(?:上|发|部署到)预发|在预发(?:运行|验收|跑)|-staging\b/
    const qualified = /带预发|保留预发|不再带/
    // 生产与连接串操作的回归：生产写资源必须带 --allow-production；连接串不进 psql 参数；Hyperdrive 用资源计划的名字
    const unsafe = (line) =>
      (/deploy:resources --env production --apply/.test(line) && !/--allow-production/.test(line)
        ? '生产写资源命令缺 --allow-production'
        : '') ||
      (/psql\s+"?(?:\$\{?\w*(?:URL|DSN)|postgres(?:ql)?:\/\/)/.test(line)
        ? '连接串不能作为 psql 参数（用 pg_as 转成 PG* 环境变量）'
        : '') ||
      (/(?<!add-cloud)-production-neon/.test(line)
        ? 'Hyperdrive 名称应为 <前缀>hyperdrive[-cached]<后缀>'
        : '')
    for (const path of await files(result.target)) {
      const rel = relative(result.target, path)
      if (!rel.endsWith('.md')) continue
      if (!/^(?:docs|\.agents|\.claude)\/|^(?:README|PROJECT_SETUP|AGENTS)\.md$/.test(rel)) continue
      // 0.25.0 之前的升级说明是历史记录，按当时带预发的流程写；0.25.0 起的说明面向不带预发的项目
      const version = /^docs\/upgrades\/(\d+)\.(\d+)\.(\d+)\.md$/.exec(rel)
      if (version && Number(version[1]) === 0 && Number(version[2]) < 25) continue
      await scan(rel, (line) => {
        if (/<!-- (?:template|staging)-only:/.test(line)) return '残留标记'
        if (step.test(line) && !qualified.test(line)) return '预发步骤'
        return unsafe(line)
      })
    }
    // 工作流里的提示：只许写明「带预发时」，或兼容迁移前旧提交的脚本路径回退
    for (const name of await readdir(join(result.target, '.github/workflows')))
      await scan(`.github/workflows/${name}`, (line) =>
        /staging/i.test(line) &&
        !/带预发|if present|if the repo has staging|script=scripts\/staging\//.test(line)
          ? '工作流预发提示'
          : '',
      )
    // 常用入口：根与各应用的 package.json 脚本
    for (const rel of ['package.json', 'apps/web/package.json', 'apps/jobs/package.json']) {
      const scripts = JSON.parse(await read(rel)).scripts ?? {}
      for (const [name, command] of Object.entries(scripts))
        if (/staging/.test(`${name} ${command}`)) problems.push(`${rel} 脚本 ${name} 仍指向预发`)
    }
    // 首次上线核对与实际行为一致：收录、收款在核对通过前关闭；版本占比只在流水线有这一步时核对
    const gate = await read('docs/runbooks/launch-gate.md')
    const firstLaunch = /^## 正式环境首次上线核对\n([\s\S]*?)\n## /m.exec(gate)?.[1] ?? ''
    const row = (title) =>
      firstLaunch.split('\n').find((line) => line.startsWith(`| ${title} |`)) ?? ''
    if (!/INDEXNOW_KEY/.test(firstLaunch) || !/PAYMENT_MODE/.test(firstLaunch))
      problems.push('launch-gate 首次上线：要写明核对通过前不配 INDEXNOW_KEY、不设 PAYMENT_MODE')
    if (!/正式环境默认不收款/.test(row('支付')))
      problems.push('launch-gate 支付：正式环境默认不收款，主人决定开放后才切 live')
    const production = await read('.github/workflows/deploy-production.yml')
    if (
      /占 100%/.test(row('迁移与版本')) &&
      !/100%/.test(production) &&
      !/步骤时/.test(row('迁移与版本'))
    )
      problems.push('launch-gate 迁移与版本：发布流水线没有版本占比核对，不能无条件要求')
    if (!/都不配[\s\S]*只配了一部分[\s\S]*只缺 `SENTRY_DSN`/.test(row('错误追踪')))
      problems.push('launch-gate 错误追踪：按上传三项都不配、只配一部分、只缺 DSN 三种情况说明')
    for (const line of gate.split('\n'))
      if (/stripe listen/.test(line) && !/不能指定版本/.test(line))
        problems.push(
          'launch-gate：本地 Stripe 回调用带 api_version 的接口端点，stripe listen 不能指定版本',
        )
    assert.deepEqual(
      problems,
      [],
      '不带预发的副本里有预发步骤或与实际不符的上线说明：改成按正式环境写，或注明「带预发的项目」，或把整段包进 <!-- staging-only:start/end -->',
    )
  },
)

generatorTest('template-only / staging-only 标记嵌套或不成对时生成失败', () => {
  const options = { staging: 'off' }
  const nested =
    '<!-- template-only:start -->\na\n<!-- template-only:start -->\nb\n<!-- template-only:end -->\n<!-- template-only:end -->\n'
  assert.throws(() => projectText(nested, 'docs/x.md', options), /template-only 标记嵌套或不成对/)
  assert.throws(
    () => projectText('<!-- staging-only:start -->\na\n', 'docs/x.md', options),
    /staging-only 标记不成对/,
  )
  const cloudflare = 'a\n<!-- cloudflare-only:start -->\nfront\n<!-- cloudflare-only:end -->\nb\n'
  assert.equal(projectText(cloudflare, 'docs/x.md', { target: 'selfhost' }), 'a\nb\n')
  assert.equal(projectText(cloudflare, 'docs/x.md', { target: 'cloudflare' }), 'a\nfront\nb\n')
  const text = 'keep\n<!-- staging-only:start -->\nstaging step\n<!-- staging-only:end -->\nend\n'
  assert.equal(projectText(text, 'docs/x.md', { staging: 'off' }), 'keep\nend\n')
  assert.equal(projectText(text, 'docs/x.md', { staging: 'on' }), 'keep\nstaging step\nend\n')
})

// 引用了被去掉的文件、但在副本里不会出错的几处；处理掉以后要从这里删除
const droppedImportsAllowed = {
  // 运行时先判断有没有前置，自托管走不到这一句
  'apps/web/scripts/check-critical-css.mjs': ['apps/web/scripts/local-site.ts'],
  'apps/web/scripts/check-links.mjs': ['apps/web/scripts/local-site.ts'],
  'apps/web/scripts/local-demo.mjs': [
    'apps/web/scripts/build-front.ts',
    'apps/web/scripts/local-site.ts',
  ],
  'scripts/check-worker-budget.test.mjs': ['apps/web/scripts/build-front.ts'],
  // 同步脚本始终从模板仓库的克隆运行，不用副本里的这一份
  'scripts/template-sync.mjs': ['scripts/template-release.mjs'],
  'scripts/template-sync/generate.mjs': ['scripts/template-release.mjs'],
  'scripts/template-sync/upgrades.mjs': ['scripts/template-release.mjs'],
}

/** 副本保留的代码里，引用了来源有、副本没有的文件的每一处 */
async function droppedImports(target, sourceFiles) {
  const dropped = new Set(sourceFiles.filter((path) => !existsSync(join(target, path))))
  const kept = sourceFiles.filter((path) => /\.[cm]?[jt]sx?$/.test(path) && !dropped.has(path))
  const texts = await Promise.all(
    kept.map(async (path) => [path, await readFile(join(target, path), 'utf8')]),
  )
  const found = []
  for (const [file, imports] of importsOfFiles(Object.fromEntries(texts)))
    for (const { specifier, line } of imports) {
      const [bare] = specifier.split(/[?#]/, 1)
      const path = bare.startsWith('.')
        ? posix.join(posix.dirname(file), bare)
        : bare.startsWith('@web/') && `apps/web/src/${bare.slice('@web/'.length)}`
      const hit =
        path && ['', '.ts', '.tsx', '.mjs', '/index.ts'].find((end) => dropped.has(path + end))
      if (typeof hit === 'string') found.push({ file, line, path: path + hit })
    }
  return found
}

// 不装依赖、不构建：真实副本类型检查要等 Nightly 才跑，这里先拦住
for (const target of ['selfhost', 'cloudflare'])
  generatorTest(`${target} 副本保留的文件不引用被生成器去掉的文件，缓存输入也完整`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'bootstrap-dropped-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const root = fileURLToPath(new URL('..', import.meta.url))
    const sourceFiles = git(root, 'ls-files', '-co', '--exclude-standard')
      .split('\n')
      .filter((path) => existsSync(join(root, path)))
    const { target: output } = await createProject({
      name: 'acme',
      domain: 'acme.example',
      target,
      output: join(dir, 'acme'),
    })
    const found = await droppedImports(output, sourceFiles)
    const problems = found.filter(({ file, path }) => !droppedImportsAllowed[file]?.includes(path))
    assert.deepEqual(
      problems,
      [],
      `${problems
        .map(({ file, line, path }) => `${file}:${line} 引用了 ${path}，${target} 副本里没有后者`)
        .join(
          '\n',
        )}\n把用到它的部分移到同样会被去掉的文件里，或让 scripts/create-project.mjs 保留它。`,
    )
    // 副本比模板多出 .template-base.json 等文件，引用它们时模板自己的检查看不到
    git(output, 'init', '--quiet')
    git(output, 'add', '--all')
    assert.deepEqual(findCacheHazards(readRepo(output)), [])
    // 自托管去掉的最多，上面几处在这里都应出现；没出现说明名单过期
    if (target === 'selfhost')
      for (const [file, paths] of Object.entries(droppedImportsAllowed))
        for (const path of paths)
          assert.ok(
            found.some((item) => item.file === file && item.path === path),
            `${file} 已不再引用 ${path}，从 droppedImportsAllowed 删掉`,
          )
  })

generatorTest('自托管副本不带前置 Worker，再次作为来源也能生成', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bootstrap-selfhost-front-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const input = { domain: 'acme.example', target: 'selfhost' }
  const first = await createProject({ ...input, name: 'acme', output: join(dir, 'acme') })
  const second = await createProject(
    { ...input, name: 'second', output: join(dir, 'second') },
    first.target,
  )
  for (const { target } of [first, second]) {
    const paths = (await files(target)).map((path) => relative(target, path))
    assert.deepEqual(
      paths.filter((path) =>
        /wrangler\.front|vitest\.front|(?:src|test)\/front\/|build-front|local-site|local-worker|check-front-worker\.test/.test(
          path,
        ),
      ),
      [],
    )
    // 本地演示的命令留着，启动说明把它写在第一步
    const { scripts } = JSON.parse(await readFile(join(target, 'apps/web/package.json'), 'utf8'))
    assert.ok(scripts['dev:demo'] && scripts['preview:demo'])
    const setup = await readFile(join(target, 'PROJECT_SETUP.md'), 'utf8')
    assert.match(setup, /^# [^\n]*\n\n## 第一步：[^#]*pnpm dev:demo/)
    // 命令、流水线、体积上限与手册里都没有要用前置的步骤
    for (const path of ['package.json', 'apps/web/package.json', '.github/workflows/ci.yml'])
      assert.doesNotMatch(
        await readFile(join(target, path), 'utf8'),
        /build-front|check-front-worker|test:(?:front|demo)|preview:front|run: .*check:links/,
        path,
      )
    const budget = JSON.parse(await readFile(join(target, 'scripts/worker-budget.json'), 'utf8'))
    assert.deepEqual(Object.keys(budget), ['web', 'limiter', 'jobs'])
    for (const path of paths.filter((path) => /^docs\/(?!upgrades\/).*\.md$/.test(path)))
      assert.doesNotMatch(
        await readFile(join(target, path), 'utf8'),
        /test:(?:front|demo)|preview:front|local-site|cloudflare-only/,
        path,
      )
    // 这些文档里只讲前置的段落用 cloudflare-only 标记裁掉
    for (const path of [
      'AGENTS.md',
      'apps/web/src/features/seo/README.md',
      'docs/07-infrastructure.md',
      'docs/plugins.md',
    ])
      assert.doesNotMatch(
        await readFile(join(target, path), 'utf8'),
        /wrangler\.front|src\/front|dist\/front|deploy-web|前置 Worker|cloudflare-only/,
        path,
      )
    // CI 指南只留自托管自己的发布：不提 Cloudflare 的发布流程与脚本，提到的工作流都在
    const ci = await readFile(join(target, 'docs/ci.md'), 'utf8')
    assert.doesNotMatch(
      ci,
      /deploy-web|deploy-production|deploy-staging|backup-production|check-release|check-rollback|verify-activation/,
    )
    assert.match(ci, /`selfhost-publish\.yml` 手动发布/)
    for (const [, name] of ci.matchAll(/`(?:\.github\/workflows\/)?([\w-]+\.yml)`/g))
      assert.ok(paths.includes(`.github/workflows/${name}`), `docs/ci.md 提到的 ${name} 不存在`)
    // 登录类页面只讲 Cloudflare 的段落裁掉，自托管的说明留下
    const authDoc = await readFile(join(target, 'docs/04-auth-and-tenancy.md'), 'utf8')
    assert.doesNotMatch(authDoc, /前置 Worker|密钥名称|TURNSTILE_SITE_KEY|auth-pages\.project/)
    assert.match(authDoc, /自托管的这三页始终动态/)
    // 两个登录脚本自托管仍要用：Node 构建核对产物里没有登录类静态页，保留的发布脚本引用密钥名称核对
    const web = JSON.parse(await readFile(join(target, 'apps/web/package.json'), 'utf8'))
    assert.match(web.scripts['build:node'], /check-auth-html\.mjs --node/)
    for (const path of ['apps/web/scripts/check-auth-html.mjs', 'scripts/deploy/oauth-secrets.mjs'])
      assert.ok(paths.includes(path), path)
    await assertWorkflowScriptsExist(target)
    // 链接与关键样式检查照常可用，但要给出已启动的站点地址
    for (const script of ['check-links.mjs', 'check-critical-css.mjs'])
      assert.match(
        await readFile(join(target, 'apps/web/scripts', script), 'utf8'),
        /本项目没有前置 Worker：先启动站点/,
      )
  }
})

generatorTest('真实副本保留 Cloudflare 操作步骤，技能文档引用存在且没有重复占位文字', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bootstrap-docs-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const result = await createProject({
    name: 'acme',
    domain: 'acme.example',
    target: 'cloudflare',
    output: join(dir, 'acme'),
  })
  const bootstrapDocs = await readFile(join(result.target, 'docs/create-project.md'), 'utf8')
  assert.doesNotMatch(bootstrapDocs, /ustclhx/)
  assert.match(
    bootstrapDocs,
    /git clone --branch template-v\S+ "\$\(node -p "require\('\.\/\.template-base\.json'\)\.repository"\)" \/tmp\/template/,
  )
  for (const path of await files(result.target)) {
    if (!path.endsWith('.md')) continue
    const text = await readFile(path, 'utf8')
    assert.doesNotMatch(text, /staging-acceptance\.md/, `仍引用已排除的 runbook：${path}`)
    if (!/[/](?:\.agents|\.claude)[/]skills[/]/.test(path)) continue
    assert.doesNotMatch(text, /项目维护约定[、，\s`]+项目维护约定/, `技能包含重复占位文字：${path}`)
    for (const [reference] of text.matchAll(/docs\/[\w./{},-]+\.md/g)) {
      // 项目设计目录按需创建；模板设计稿目录不复制到副本
      if (/^docs\/(?:design|design-system\/prototypes)\//.test(reference)) continue
      const group = reference.match(/\{([^}]+)\}/)
      const targets = group
        ? group[1].split(',').map((name) => reference.replace(group[0], name))
        : [reference]
      for (const target of targets) {
        await assert.doesNotReject(
          () => readFile(join(result.target, target)),
          `${path} 引用不存在的文档：${target}`,
        )
      }
    }
  }
  const skill = await readFile(
    join(result.target, '.agents/skills/deploy-cloudflare/SKILL.md'),
    'utf8',
  )
  assert.equal(
    skill,
    await readFile(join(result.target, '.claude/skills/deploy-cloudflare/SKILL.md'), 'utf8'),
  )
  assert.doesNotMatch(skill, /项目维护约定|按 staging-neon/)
  const production = await readFile(join(result.target, 'docs/runbooks/production-neon.md'), 'utf8')
  assert.doesNotMatch(
    production,
    /template-only|saas-template-evidence|170a06d3|ezarouter\.cc|ustclhx|2026-10-\d\d|br-(?:royal|cold|lucky)|org-ancient|super-resonance|ancient-hill|项目维护约定/,
  )
  // 正式手册自包含：不带预发的项目没有 staging-neon.md
  assert.doesNotMatch(production, /staging-neon/)
  assert.match(production, /CREATE ROLE app LOGIN NOSUPERUSER/)
  assert.match(production, /acme-hyperdrive-cached-production/)
  assert.match(production, /--name acme-production/)
  assert.match(production, /acme_production/)
  assert.match(production, /age-keygen/)
  assert.match(production, /acme-production-backups/)
  assert.match(production, /production-backup/)
  assert.match(production, /gh workflow run deploy-production\.yml/)
  assert.match(production, /TURNSTILE_SECRET_KEY|Turnstile secret/)

  // 新项目不带预发：预发配置、工作流、脚本、冒烟用例与 runbook 都不复制（drop-derived-staging）
  for (const path of [
    '.github/workflows/deploy-staging.yml',
    'scripts/staging',
    'apps/web/e2e/staging',
    'docs/runbooks/staging-neon.md',
    'docs/runbooks/p2-staging-preparation.md',
  ])
    assert.equal(existsSync(join(result.target, path)), false, `新项目不应带预发材料：${path}`)
  for (const app of ['web', 'jobs']) {
    const config = parseJsonc(
      await readFile(join(result.target, `apps/${app}/wrangler.jsonc`), 'utf8'),
    )
    assert.equal(config.env.staging, undefined, `${app} 不应有 env.staging`)
    assert.deepEqual(checkEnvs(app, config), [])
    const manifest = JSON.parse(
      await readFile(join(result.target, `apps/${app}/package.json`), 'utf8'),
    )
    assert.equal(manifest.scripts['deploy:staging'], undefined)
  }
  const rootManifest = JSON.parse(await readFile(join(result.target, 'package.json'), 'utf8'))
  assert.equal(rootManifest.scripts['staging:check-secrets'], undefined)
  assert.doesNotMatch(rootManifest.scripts.check, /scripts\/staging/)
  assert.doesNotMatch(
    await readFile(join(result.target, 'apps/web/playwright.config.ts'), 'utf8'),
    /STAGING_URL|stagingURL|\*\*\/staging\/\*\*|e2e\/staging'/,
  )
  const setup = await readFile(join(result.target, 'PROJECT_SETUP.md'), 'utf8')
  assert.doesNotMatch(setup, /staging|STAGING/)
  assert.match(setup, /pnpm deploy:resources --env production --apply --allow-production/)
  assert.match(setup, /PRODUCTION_MIGRATION_DATABASE_URL/)
  // 只看 GitHub production environment 小节：Worker Secrets 里也有 SENTRY_DSN，全文匹配会漏掉缺项
  const githubSection =
    /^## GitHub production environment Secrets[^\n]*\n([\s\S]*?)(?=\n## |\n[^-\n])/m.exec(
      setup,
    )?.[1]
  assert.ok(githubSection, 'PROJECT_SETUP.md 缺少 GitHub production environment 小节')
  const githubSecrets = githubSection.match(/^- (\S+)/gm).map((line) => line.slice(2))
  for (const name of SENTRY_RELEASE_SECRETS)
    assert.ok(githubSecrets.includes(name), `GitHub production 清单缺少发布门禁要求的 ${name}`)
  assert.match(setup, /正式环境首次上线核对/)
  assert.doesNotMatch(bootstrapDocs, /--env staging|STAGING_URL|deploy-staging/)

  // 已有带预发项目的重新生成（template-sync 传 --staging on）保留预发材料
  const legacy = await createProject({
    name: 'acme',
    domain: 'acme.example',
    target: 'cloudflare',
    staging: 'on',
    output: join(dir, 'legacy'),
  })
  const staging = await readFile(join(legacy.target, 'docs/runbooks/staging-neon.md'), 'utf8')
  const preparation = await readFile(
    join(legacy.target, 'docs/runbooks/p2-staging-preparation.md'),
    'utf8',
  )
  for (const text of [staging, preparation]) {
    assert.doesNotMatch(
      text,
      /template-only|saas-template-evidence|170a06d3|ezarouter\.cc|ustclhx|2026-10-\d\d|br-(?:royal|cold|lucky)|org-ancient|super-resonance|ancient-hill|项目维护约定/,
    )
  }
  assert.match(staging, /CREATE ROLE app LOGIN NOSUPERUSER/)
  assert.match(staging, /acme-staging-neon-cached/)
  assert.match(staging, /acme-files-staging/)
  assert.match(staging, /STAGING_MIGRATION_DATABASE_URL/)
  assert.match(preparation, /queues create acme-events-staging/)
  assert.match(preparation, /pnpm --filter @acme\/db db:migrate/)
  assert.ok(existsSync(join(legacy.target, '.github/workflows/deploy-staging.yml')))
  assert.ok(existsSync(join(legacy.target, 'scripts/staging/check-secrets.mjs')))
  for (const app of ['web', 'jobs']) {
    const config = parseJsonc(
      await readFile(join(legacy.target, `apps/${app}/wrangler.jsonc`), 'utf8'),
    )
    assert.equal(config.env.staging.vars.APP_URL, 'https://staging.acme.example')
    assert.equal(config.env.staging.routes, undefined, `${app} 不写域名，域名在前置`)
    assert.deepEqual(checkEnvs(app, config), [])
  }
  // 两种副本的任何文本文件都不含模板的域名与预发旧地址
  for (const target of [result.target, legacy.target])
    for (const path of await files(target)) {
      const content = await readFile(path)
      if (content.includes(0)) continue
      assert.doesNotMatch(
        content.toString(),
        /ezarouter\.cc|web-staging\.saas-jobs/,
        `副本带上了模板的预发地址：${relative(target, path)}`,
      )
    }
  assert.equal((await readBase(legacy.target)).params.staging, undefined)

  // 前置与主 Worker 一起改名、改绑定目标，域名换成占位；不带预发的副本两份都没有 env.staging
  for (const [copy, environments] of [
    [result.target, ['production']],
    [legacy.target, ['staging', 'production']],
  ]) {
    assert.deepEqual(frontWorkerProblems(copy), [])
    const text = await readFile(join(copy, 'apps/web/wrangler.front.jsonc'), 'utf8')
    const front = parseJsonc(text)
    assert.doesNotMatch(text, /ezarouter/)
    assert.equal(front.name, 'acme-web-front')
    assert.deepEqual(Object.keys(front.env), environments)
    for (const name of environments) {
      assert.equal(front.env[name].name, `acme-web-front-${name}`)
      assert.equal(front.env[name].services[0].service, `acme-web-${name}`)
    }
    // 计数 Worker 同样改名并去掉预发；主 Worker 的绑定指向改名后的它（frontWorkerProblems 逐环境核对）
    const limiter = parseJsonc(
      await readFile(join(copy, 'apps/web/wrangler.limiter.jsonc'), 'utf8'),
    )
    assert.equal(limiter.name, 'acme-web-limiter')
    assert.deepEqual(
      Object.entries(limiter.env).map(([name, env]) => [name, env.name]),
      environments.map((name) => [name, `acme-web-limiter-${name}`]),
    )
    for (const name of environments)
      assert.deepEqual(front.env[name].routes, [
        { pattern: `configure-${name}-domain.invalid`, custom_domain: true },
      ])
    // 清单与两份手册都把域名指到前置、放置地区指到主 Worker
    const setup = await readFile(join(copy, 'PROJECT_SETUP.md'), 'utf8')
    assert.equal(
      /预发段 routes 的 configure-staging-domain\.invalid/.test(setup),
      environments.includes('staging'),
    )
    assert.match(
      setup,
      /把 apps\/web\/wrangler\.front\.jsonc 生产段 routes 的 configure-production-domain/,
    )
    assert.match(setup, /apps\/web\/wrangler\.jsonc 生产段 placement 的 configure:database-region/)
    for (const path of ['docs/create-project.md', 'docs/runbooks/production-neon.md']) {
      const guide = await readFile(join(copy, path), 'utf8')
      assert.match(guide, /apps\/web\/wrangler\.front\.jsonc/, path)
      assert.match(guide, /placement-regions\.json/, path)
      assert.doesNotMatch(guide, /绑定失败而不会覆盖/, path)
    }
    const main = parseJsonc(await readFile(join(copy, 'apps/web/wrangler.jsonc'), 'utf8'))
    assert.deepEqual(main.env.production.placement, { region: PLACEHOLDER_REGION })
  }
})

generatorTest('来源的 Cloudflare 账号与数据库地区不带进新项目，不放置的选择保留', async (t) => {
  const f = await fixture(t)
  const account = 'e'.repeat(32)
  const paths = [
    'apps/web/wrangler.jsonc',
    'apps/web/wrangler.front.jsonc',
    'apps/web/wrangler.limiter.jsonc',
    'apps/jobs/wrangler.jsonc',
  ]
  for (const path of paths)
    await f.file(
      path,
      `{
  "account_id": "${account}", // 某某的账号
  "name": "web",
  "env": {
    "staging": { "account_id": "${account}", "name": "web-staging", "placement": { "mode": "off" } },
    "production": {
      "name": "web-production",
      "placement": { "region": "aws:us-east-1" },
      "services": [{ "binding": "X", "service": "jobs", "account_id": "${account}" }],
      "account_id": "${account}"
    }
  }
}
`,
    )
  const { files } = await planProject(f.input, f.source)
  for (const path of paths) {
    assert.doesNotMatch(files[path], /account_id|eeee|某某/, path)
    const { env } = parseJsonc(files[path])
    const worker =
      { front: 'web-front', limiter: 'web-limiter', jobs: 'jobs' }[
        /front|limiter|jobs/.exec(path)?.[0]
      ] ?? 'web'
    assert.equal(env.production.name, `acme-${worker}-production`)
    assert.deepEqual(env.staging.placement, { mode: 'off' })
  }
  assert.deepEqual(parseJsonc(files['apps/web/wrangler.jsonc']).env.production.placement, {
    region: PLACEHOLDER_REGION,
  })
})

generatorTest('来源项目改过资源名称、配了多个域名与统计时，新项目一样都不沿用', async (t) => {
  const f = await fixture(t)
  const id = 'c'.repeat(32)
  const stats = {
    PLAUSIBLE_HOST: 'https://stats.source.example',
    PLAUSIBLE_DOMAIN: 'source-site',
    PLAUSIBLE_SITES: 'source.example=source-site',
    PVUV_SITE: 'source-pvuv',
    PVUV_SITES: 'source.example=source-pvuv',
    SENTRY_DSN: 'https://source@sentry.example/1',
  }
  const main = (env) => ({
    name: `custom-source-main${env}`,
    services: [{ binding: 'AUTH_NEAR_DB', service: 'custom-source-auth' }],
    workflows: [
      {
        name: `custom-source-flow${env}`,
        binding: 'AI_MEDIA_WORKFLOW',
        script_name: `custom-source-jobs${env}`,
      },
    ],
    queues: { producers: [{ binding: 'EMAIL_QUEUE', queue: `custom-source-mail${env}` }] },
    r2_buckets: [
      { binding: 'FILES', bucket_name: `custom-source-files${env}` },
      { binding: 'EXPORTS', bucket_name: 'custom-source-exports' },
    ],
    kv_namespaces: [{ binding: 'CACHE', id, preview_id: id }],
    d1_databases: [{ binding: 'OLD', database_name: 'custom-source-d1', database_id: id }],
    vars: { ...stats, R2_FILES_BUCKET: `custom-source-files${env}` },
    durable_objects: {
      bindings: [
        {
          name: 'RATE_LIMITER',
          class_name: 'RateLimitCounter',
          script_name: `custom-source-counter${env}`,
        },
      ],
    },
  })
  const limiter = (env) => ({ name: `custom-source-counter${env}` })
  const front = (env) => ({
    name: `custom-source-edge${env}`,
    services: [{ binding: 'MAIN', service: `custom-source-main${env}` }],
    routes: [
      { pattern: 'source.example', custom_domain: true },
      { pattern: 'www.source.example', custom_domain: true },
    ],
  })
  const jobs = (env) => ({
    name: `custom-source-jobs${env}`,
    queues: {
      producers: [{ binding: 'EMAIL_QUEUE', queue: `custom-source-mail${env}` }],
      consumers: [{ queue: `custom-source-mail${env}`, dead_letter_queue: 'custom-source-dead' }],
    },
    vars: stats,
  })
  const environments = (config) => ({
    ...config(''),
    env: { staging: config('-pre'), production: config('-live') },
  })
  const source = {
    'apps/web/wrangler.jsonc': environments(main),
    'apps/web/wrangler.front.jsonc': environments(front),
    'apps/web/wrangler.limiter.jsonc': environments(limiter),
    'apps/jobs/wrangler.jsonc': environments(jobs),
  }
  for (const [path, config] of Object.entries(source)) await f.file(path, JSON.stringify(config))
  await f.file(
    'apps/jobs/src/handlers.ts',
    "const queues = ['custom-source-mail', 'custom-source-mail-live']",
  )
  await f.file(
    'deploy/selfhost/.env.example',
    Object.entries({ ...stats, INDEXNOW_KEY: 'source-key' })
      .map((pair) => `${pair.join('=')}\n`)
      .join(''),
  )
  const { target } = await createProject(f.input, f.source)
  const read = async (path) => readFile(join(target, path), 'utf8')
  const copied = {}
  for (const path of Object.keys(source)) {
    assert.doesNotMatch(
      await read(path),
      /"custom-source|source\.example|source-(?:site|pvuv)|cccc/,
      path,
    )
    copied[path] = parseJsonc(await read(path))
  }
  const [web, edge, counter, worker] = Object.values(copied)
  for (const [env, suffix] of [
    [web, ''],
    [web.env.staging, '-staging'],
    [web.env.production, '-production'],
  ]) {
    assert.equal(env.name, `acme-web${suffix}`)
    assert.equal(env.workflows[0].name, `acme-ai-media${suffix}`)
    assert.equal(env.workflows[0].script_name, `acme-jobs${suffix}`)
    assert.equal(env.durable_objects.bindings[0].script_name, `acme-web-limiter${suffix}`)
    assert.equal(env.queues.producers[0].queue, `acme-email${suffix}`)
    assert.equal(env.vars.R2_FILES_BUCKET, env.r2_buckets[0].bucket_name)
    assert.equal(env.r2_buckets[0].bucket_name, `acme-files${suffix}`)
    assert.equal(env.r2_buckets[1].bucket_name, 'acme-custom-source-exports')
    for (const key of ['PLAUSIBLE_SITES', 'PVUV_SITE', 'PVUV_SITES', 'SENTRY_DSN'])
      assert.equal(env.vars[key], '', key)
  }
  for (const name of ['staging', 'production']) {
    assert.equal(edge.env[name].name, `acme-web-front-${name}`)
    assert.equal(edge.env[name].services[0].service, web.env[name].name)
    assert.equal(counter.env[name].name, `acme-web-limiter-${name}`)
    assert.deepEqual(edge.env[name].routes, [
      { pattern: `configure-${name}-domain.invalid`, custom_domain: true },
    ])
    assert.equal(worker.env[name].queues.consumers[0].queue, `acme-email-${name}`)
  }
  assert.match(await read('apps/jobs/src/handlers.ts'), /\['acme-email', 'acme-email-production'\]/)
  assert.doesNotMatch(await read('deploy/selfhost/.env.example'), /source/)
})

generatorTest('媒体功能与支付开启时，清单和 Worker 引用同步生成', async (t) => {
  const f = await fixture(t)
  const result = await createProject(f.input, f.source)
  const wrangler = JSON.parse(
    await readFile(join(result.target, 'apps/web/wrangler.jsonc'), 'utf8'),
  )
  assert.equal(wrangler.workflows[0].name, 'acme-ai-media')
  assert.equal(wrangler.workflows[0].script_name, 'acme-jobs')
  assert.match(result.report, /FAL_KEY/)
  assert.match(result.report, /R2_SECRET_ACCESS_KEY/)
  assert.match(result.report, /STRIPE_WEBHOOK_SECRET/)
  assert.doesNotMatch(result.report, /PAYPAL_ENV/)
  assert.match(result.report, /GOOGLE_CLIENT_SECRET/)
})

generatorTest('拒绝覆盖、源树递归复制、非法名称和无效功能输入', async (t) => {
  const f = await fixture(t)
  await assert.rejects(createProject({ ...f.input, output: f.source }, f.source), /模板目录内/)
  await assert.rejects(
    createProject({ ...f.input, output: join(f.source, 'child') }, f.source),
    /模板目录内/,
  )
  await assert.rejects(
    createProject({ ...f.input, output: join(f.source, '..hidden') }, f.source),
    /模板目录内/,
  )
  assert.equal(
    projectOptions({ ...f.input, output: undefined }).output,
    resolve('..', f.input.name),
  )
  await mkdir(f.input.output)
  await assert.rejects(createProject(f.input, f.source), /目标已存在/)
  assert.throws(() => projectOptions({ ...f.input, name: '../escape' }), /名称/)
  assert.throws(() => projectOptions({ ...f.input, domain: 'acme.example/path' }), /域名/)
  assert.throws(() => projectOptions({ ...f.input, features: 'unknown' }), /features/)
  assert.throws(
    () => projectOptions({ ...f.input, 'media-providers': 'unknown' }),
    /media-providers/,
  )
  assert.throws(
    () => projectOptions({ ...f.input, 'media-providers': 'fal,fal' }),
    /media-providers/,
  )
  const result = spawnSync(process.execPath, ['scripts/create-project', '--name', 'acme'], {
    cwd: new URL('..', import.meta.url),
    encoding: 'utf8',
    input: '',
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /非交互模式/)
})

for (const providers of ['fal', 'workers-ai', 'replicate', '']) {
  generatorTest(`媒体服务商 ${providers || 'empty'} 的配置、密钥和所有环境绑定一致`, async (t) => {
    const f = await fixture(t)
    const result = await createProject({ ...f.input, 'media-providers': providers }, f.source)
    const config = await readFile(join(result.target, 'template.config.ts'), 'utf8')
    const list = providers ? providers.split(',') : []
    assert.ok(config.includes(`plugins: { "media": { providers: ${JSON.stringify(list)} } }`))
    const example = await readFile(join(result.target, '.dev.vars.example'), 'utf8')
    assert.equal(example.includes('FAL_KEY='), list.includes('fal'))
    assert.equal(
      example.includes('MEDIA_WEBHOOK_SECRET='),
      list.includes('fal') || list.includes('replicate'),
    )
    for (const name of ['REPLICATE_API_TOKEN=', 'REPLICATE_WEBHOOK_SECRET='])
      assert.equal(example.includes(name), list.includes('replicate'))
    assert.equal(result.report.includes('Replicate 账号'), list.includes('replicate'))
    assert.equal(result.report.includes('fal.ai 账号'), list.includes('fal'))
    assert.equal(result.report.includes('Workers AI：'), list.includes('workers-ai'))
    assert.doesNotMatch(example, /(?:^|\n)AI=/)
    for (const app of ['web', 'jobs']) {
      const wrangler = JSON.parse(
        await readFile(join(result.target, 'apps', app, 'wrangler.jsonc'), 'utf8'),
      )
      for (const env of [wrangler, wrangler.env.staging]) {
        assert.deepEqual(env.ai, list.includes('workers-ai') ? { binding: 'AI' } : undefined)
      }
    }
  })
}

async function pluginFixture(t) {
  const f = await fixture(t)
  const configPath = join(f.source, 'template.config.ts')
  const config = await readFile(configPath, 'utf8')
  await f.file(
    'template.config.ts',
    config.replace(
      "providers: ['fal', 'workers-ai'] } },",
      "providers: ['fal', 'workers-ai'] }, 'story-agent': { prompts: { welcome: 'Hello, {user}' } } },",
    ),
  )
  for (const app of ['web', 'jobs']) {
    const scope = {
      workflows: [
        { name: 'ai-media', binding: 'AI_MEDIA_WORKFLOW', class_name: 'AiMediaWorkflow' },
        ...(app === 'jobs'
          ? [{ name: 'story', binding: 'STORY_WORKFLOW', class_name: 'StoryWorkflow' }]
          : []),
        { name: 'core', binding: 'CORE_WORKFLOW', class_name: 'CoreWorkflow' },
      ],
      ai: { binding: 'AI' },
      queues: {
        ...(app === 'web' ? { producers: [{ binding: 'STORY_QUEUE', queue: 'story' }] } : {}),
        consumers: [{ queue: 'core' }],
      },
      durable_objects: {
        bindings: [
          {
            name: 'STORY_AGENT',
            class_name: 'StoryAgent',
            ...(app === 'jobs' ? { script_name: 'web' } : {}),
          },
          ...(app === 'web' ? [{ name: 'STORY_ARCHIVE', class_name: 'StoryArchive' }] : []),
          { name: 'CORE_ACTOR', class_name: 'CoreActor' },
        ],
      },
      ...(app === 'web'
        ? {
            migrations: [
              { tag: 'initial', new_sqlite_classes: ['StoryAgent', 'CoreActor'] },
              { tag: 'story-only', new_sqlite_classes: ['StoryArchive'] },
            ],
          }
        : {}),
    }
    await f.file(
      `apps/${app}/wrangler.jsonc`,
      `// 保留其他绑定（如 {CORE_WORKFLOW}）\n${JSON.stringify(
        {
          name: app,
          ...scope,
          env: { staging: scope, production: scope },
        },
        null,
        2,
      )}\n`,
    )
  }
  await f.file(
    'plugins/story-agent/plugin.ts',
    `import { definePlugin } from '@fixture/config'
    import { z } from 'zod'
    export default definePlugin({
      id: 'story-agent', targets: ['cloudflare'],
      requires: { features: ['billing', 'credits'] },
      config: z.object({ prompts: z.object({ welcome: z.string() }) }),
      bindings: {
        web: [{ name: 'STORY_AGENT', kind: 'durable_object', className: 'StoryAgent' },
          { name: 'STORY_ARCHIVE', kind: 'durable_object', className: 'StoryArchive' },
          { name: 'STORY_QUEUE', kind: 'queue' }],
        jobs: [{ name: 'STORY_AGENT', kind: 'durable_object', className: 'StoryAgent' },
          { name: 'STORY_WORKFLOW', kind: 'workflow', className: 'StoryWorkflow' }],
      },
      secrets: ['STORY_SECRET'],
    })`,
  )
  return f
}

generatorTest('显式选择插件时保留默认配置段和各环境的插件绑定', async (t) => {
  const f = await pluginFixture(t)
  const result = await createProject({ ...f.input, ai: 'text', plugins: 'story-agent' }, f.source)
  const config = await readFile(join(result.target, 'template.config.ts'), 'utf8')
  assert.match(
    config,
    /plugins: \{ "story-agent": \{ prompts: \{ welcome: 'Hello, \{user\}' \} \} \}/,
  )
  assert.match(
    result.report,
    /### story-agent\n[\s\S]*配置绑定 `web` 的 `STORY_AGENT`[\s\S]*标注 story-agent 插件的密钥/,
  )
  assert.match(result.report, /^- STORY_SECRET（story-agent 插件）$/m)
  assert.doesNotMatch(result.report, /### media|FAL_KEY|AI_MEDIA_WORKFLOW/)
  const example = await readFile(join(result.target, '.dev.vars.example'), 'utf8')
  assert.match(example, /^STORY_SECRET=$/m)
  const base = JSON.parse(await readFile(join(result.target, '.template-base.json'), 'utf8'))
  assert.equal(Object.hasOwn(base.params, 'plugins'), false)
  for (const app of ['web', 'jobs']) {
    const source = await readFile(join(result.target, `apps/${app}/wrangler.jsonc`), 'utf8')
    assert.match(source, /^\/\/ 保留其他绑定/)
    const wrangler = parseJsonc(source)
    for (const env of [wrangler, wrangler.env.staging, wrangler.env.production]) {
      assert.deepEqual(
        env.workflows.map(({ binding }) => binding),
        app === 'jobs' ? ['STORY_WORKFLOW', 'CORE_WORKFLOW'] : ['CORE_WORKFLOW'],
      )
      assert.equal(env.ai, undefined)
      assert.ok(env.durable_objects.bindings.some(({ name }) => name === 'STORY_AGENT'))
      if (app === 'web')
        assert.deepEqual(
          env.migrations.map(({ tag }) => tag),
          ['initial', 'story-only'],
        )
    }
  }
  assert.ok(existsSync(join(result.target, 'plugins/media/plugin.ts')))
})

async function snapshot(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true })
  return Promise.all(
    entries
      .map((entry) => join(entry.parentPath, entry.name))
      .sort()
      .map(async (path) => {
        const info = await lstat(path)
        return `${path} ${info.mode} ${info.size} ${info.mtimeMs}`
      }),
  )
}

// 生产段有效绑定：按 Wrangler 环境规则，assets 未在环境段声明时继承顶层，其余绑定不继承。
function productionBindings(source) {
  const config = parseJsonc(source)
  const env = config.env.production
  const assets = env.assets ?? config.assets
  return [
    ...(env.ai ? [env.ai.binding] : []),
    ...(assets?.binding ? [assets.binding] : []),
    ...(env.r2_buckets ?? []).map(({ binding }) => binding),
    ...(env.kv_namespaces ?? []).map(({ binding }) => binding),
    ...(env.hyperdrive ?? []).map(({ binding }) => binding),
    ...(env.workflows ?? []).map(({ binding }) => binding),
    ...(env.queues?.producers ?? []).map(({ binding }) => binding),
    ...(env.durable_objects?.bindings ?? []).map(({ name }) => name),
    ...(env.services ?? []).map(({ binding }) => binding),
    ...(env.send_email ?? []).map(({ name }) => name),
  ].sort()
}

async function assertPlanMatches(summary, result) {
  assert.equal(summary.target, result.target)
  // 预览、PROJECT_SETUP.md 的密钥段与根目录 .dev.vars.example 的键名完全相同（双向）。
  const example = await readFile(join(result.target, '.dev.vars.example'), 'utf8')
  const exampleKeys = [...example.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map(([, key]) => key)
  assert.deepEqual(exampleKeys.sort(), [...new Set([...summary.vars, ...summary.secrets])].sort())
  const report = await readFile(join(result.target, 'PROJECT_SETUP.md'), 'utf8')
  const heading = result.options.target === 'selfhost' ? '## 密钥（' : '## Worker Secrets'
  const section = report.split(heading)[1]?.split('\n## ')[0]
  assert.ok(section, `PROJECT_SETUP.md 缺少 ${heading} 段`)
  const reportKeys = [...section.matchAll(/^- ([A-Z][A-Z0-9_]*)/gm)].map(([, key]) => key)
  assert.deepEqual(reportKeys, summary.secrets)
  assert.deepEqual(summary.params, (await readBase(result.target)).params)
  assert.deepEqual(summary.plugins.enabled.map(({ id }) => id).sort(), result.options.plugins)
  assert.deepEqual(summary.plugins.skipped, result.options.skippedPlugins)
  for (const app of ['web', 'jobs']) {
    if (result.options.target === 'selfhost') {
      assert.deepEqual(summary.apps[app].bindings, [])
      continue
    }
    const source = await readFile(join(result.target, `apps/${app}/wrangler.jsonc`), 'utf8')
    assert.deepEqual(
      summary.apps[app].bindings.map(({ name }) => name).sort(),
      productionBindings(source),
      `${app} 预览绑定与生成副本不一致`,
    )
  }
}

generatorTest('--plan 预览不写任何文件、不运行 git，选择结果与实际生成一致', async (t) => {
  const f = await pluginFixture(t)
  t.mock.method(console, 'warn', () => {})
  // 来源是 Git 仓库：预览前后 .git 也不能有任何变化。
  git(f.source, 'init', '--quiet')
  git(f.source, 'add', '-A')
  git(
    f.source,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'fixture',
  )
  const cases = [
    {},
    { ai: 'text', plugins: 'story-agent' },
    { ai: 'image', plugins: '' },
    { target: 'selfhost', ai: '' },
  ]
  for (const [index, extra] of cases.entries()) {
    // 输出放在尚不存在的多级目录下，预览也不能建出上级目录。
    const input = { ...f.input, ...extra, output: join(f.dir, `nested-${index}`, 'out', 'acme') }
    const before = await snapshot(f.dir)
    const summary = describePlan(await planProject(input, f.source))
    assert.deepEqual(await snapshot(f.dir), before, '预览不得建目录、写文件或改动 .git')
    assert.equal(summary.ok, true)
    assert.deepEqual(summary.conflicts, [])
    if (extra.ai === 'image')
      assert.deepEqual(summary.plugins.enabled, [
        { id: 'media', reason: '启用了图片或视频 AI，自动加入' },
      ])
    await assertPlanMatches(summary, await createProject(input, f.source))
  }
})

generatorTest('从副本再生成时，预览与生成的绑定一致（改名与继承的 assets）', async (t) => {
  const f = await fixture(t)
  t.mock.method(console, 'warn', () => {})
  const copy = await createProject(
    { ...f.input, name: 'ai-media', ai: 'image', output: join(f.dir, 'ai-media') },
    f.source,
  )
  const input = { ...f.input, ai: 'image', output: join(f.dir, 'regenerated') }
  const summary = describePlan(await planProject(input, copy.target))
  assert.ok(
    summary.apps.web.bindings.some(({ kind, name }) => kind === 'assets' && name === 'ASSETS'),
  )
  await assertPlanMatches(summary, await createProject(input, copy.target))
})

generatorTest('符号链接形式的 wrangler 配置：预览与生成一致地跳过', async (t) => {
  const f = await fixture(t)
  t.mock.method(console, 'warn', () => {})
  // web 的配置文件本身是链接；jobs 整个目录是链接。复制时两者都不落盘，预览也不能承诺其绑定。
  const outside = join(f.dir, 'outside')
  await mkdir(join(outside, 'jobs'), { recursive: true })
  await writeFile(
    join(outside, 'web.jsonc'),
    await readFile(join(f.source, 'apps/web/wrangler.jsonc')),
  )
  await rm(join(f.source, 'apps/web/wrangler.jsonc'))
  await symlink(join(outside, 'web.jsonc'), join(f.source, 'apps/web/wrangler.jsonc'))
  await rm(join(f.source, 'apps/jobs'), { recursive: true })
  await symlink(join(outside, 'jobs'), join(f.source, 'apps/jobs'))
  const plan = await planProject(f.input, f.source)
  assert.deepEqual(Object.keys(plan.files), [])
  assert.deepEqual(plan.apps.web.bindings, [])
  assert.deepEqual(plan.apps.jobs.bindings, [])
  const result = await createProject(f.input, f.source)
  assert.equal(existsSync(join(result.target, 'apps/web/wrangler.jsonc')), false)
  assert.equal(existsSync(join(result.target, 'apps/jobs')), false)
})

generatorTest('--plan 列出目标冲突，生成按同一结果拒绝', async (t) => {
  const f = await fixture(t)
  const codes = async (output) =>
    describePlan(await planProject({ ...f.input, output }, f.source)).conflicts.map(
      ({ code }) => code,
    )
  await mkdir(f.input.output)
  assert.deepEqual(await codes(f.input.output), ['target-exists'])
  await assert.rejects(createProject(f.input, f.source), /目标已存在/)
  assert.deepEqual(await codes(join(f.source, 'child')), ['inside-template'])
  await writeFile(join(f.dir, 'file'), '')
  assert.deepEqual(await codes(join(f.dir, 'file', 'acme')), ['parent-not-directory'])
  // 中间某级是普通文件（ENOTDIR）与上级是失效链接（ENOENT）也是结构化冲突，不抛异常。
  assert.deepEqual(await codes(join(f.dir, 'file', 'sub', 'acme')), ['parent-not-directory'])
  await symlink(join(f.dir, 'missing'), join(f.dir, 'dangling'))
  assert.deepEqual(await codes(join(f.dir, 'dangling', 'acme')), ['parent-not-directory'])
  // 循环链接（ELOOP）与无权访问（EACCES）同样是结构化冲突。
  await symlink(join(f.dir, 'loop-b'), join(f.dir, 'loop-a'))
  await symlink(join(f.dir, 'loop-a'), join(f.dir, 'loop-b'))
  assert.deepEqual(await codes(join(f.dir, 'loop-a', 'acme')), ['parent-not-directory'])
  if (process.getuid?.() !== 0) {
    await mkdir(join(f.dir, 'locked'))
    await chmod(join(f.dir, 'locked'), 0o000)
    const locked = await codes(join(f.dir, 'locked', 'sub', 'acme'))
    await chmod(join(f.dir, 'locked'), 0o755)
    assert.deepEqual(locked, ['parent-not-directory'])
  }
  await assert.rejects(
    createProject({ ...f.input, output: join(f.dir, 'dangling', 'acme') }, f.source),
    /不可用/,
  )
})

generatorTest('命令行 --plan --json：只输出 JSON，冲突与缺参数以非零状态退出', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bootstrap-plan-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const script = fileURLToPath(new URL('./create-project.mjs', import.meta.url))
  const run = (...args) =>
    spawnSync(process.execPath, [script, '--plan', '--json', ...args], {
      encoding: 'utf8',
      input: '',
    })
  const fresh = run('--name', 'acme', '--domain', 'acme.example', '--output', join(dir, 'acme'))
  assert.equal(fresh.status, 0, fresh.stderr)
  const summary = JSON.parse(fresh.stdout)
  assert.equal(summary.ok, true)
  assert.equal(Object.hasOwn(summary, 'rateLimitNamespaceIds'), false)
  assert.deepEqual(await readdir(dir), [])
  for (const name of ['BETTER_AUTH_SECRET', 'GOOGLE_CLIENT_SECRET', 'RESEND_API_KEY'])
    assert.ok(summary.secrets.includes(name), name)
  const taken = run('--name', 'acme', '--domain', 'acme.example', '--output', dir)
  assert.equal(taken.status, 1)
  assert.deepEqual(
    JSON.parse(taken.stdout).conflicts.map(({ code }) => code),
    ['target-exists'],
  )
  // selfhost 的 web 与 jobs 都经 loadNodeEnv 校验：启动必需的密钥都要在清单里。
  const selfhost = JSON.parse(
    run(
      '--name',
      'acme',
      '--domain',
      'acme.example',
      '--target',
      'selfhost',
      '--output',
      join(dir, 'acme'),
    ).stdout,
  )
  for (const name of [
    'BETTER_AUTH_SECRET',
    'DATABASE_URL',
    'VALKEY_URL',
    'GOOGLE_CLIENT_SECRET',
    'TURNSTILE_SECRET_KEY',
  ])
    assert.ok(selfhost.secrets.includes(name), name)
  const missing = run('--domain', 'acme.example')
  assert.equal(missing.status, 1)
  assert.equal(missing.stdout, '')
  assert.match(missing.stderr, /--name 与 --domain/)
})

generatorTest('图片自动启用 media，selfhost 剔除未选插件的绑定并拒绝显式选择', async (t) => {
  const f = await pluginFixture(t)
  const notices = t.mock.method(console, 'warn', () => {})
  await assert.rejects(
    createProject({ ...f.input, target: 'selfhost', plugins: 'story-agent' }, f.source),
    /story-agent.*只支持 cloudflare/,
  )
  assert.equal(existsSync(f.input.output), false)
  const result = await createProject(
    { ...f.input, target: 'selfhost', ai: 'image', 'media-providers': 'fal' },
    f.source,
  )
  const config = await readFile(join(result.target, 'template.config.ts'), 'utf8')
  assert.match(config, /plugins: \{ "media": \{ providers: \["fal"\] \} \}/)
  assert.match(result.report, /### media\n[\s\S]*标注 media 插件的密钥/)
  assert.match(result.report, /^- FAL_KEY（media 插件）$/m)
  assert.doesNotMatch(result.report, /STORY_SECRET|### story-agent|配置绑定/)
  assert.match(notices.mock.calls[0].arguments[0], /story-agent.*仅支持 cloudflare/)
  const base = JSON.parse(await readFile(join(result.target, '.template-base.json'), 'utf8'))
  assert.equal(Object.hasOwn(base.params, 'plugins'), false)
  const wrangler = parseJsonc(
    await readFile(join(result.target, 'apps/web/wrangler.jsonc'), 'utf8'),
  )
  for (const env of [wrangler, wrangler.env.staging, wrangler.env.production]) {
    assert.equal(env.ai, undefined)
    assert.deepEqual(
      env.durable_objects.bindings.map(({ name }) => name),
      ['CORE_ACTOR'],
    )
    assert.deepEqual(env.migrations, [{ tag: 'initial', new_sqlite_classes: ['CoreActor'] }])
    assert.deepEqual(env.queues, { consumers: [{ queue: 'acme-core' }] })
    assert.deepEqual(
      env.workflows.map(({ binding }) => binding),
      ['AI_MEDIA_WORKFLOW', 'CORE_WORKFLOW'],
    )
  }
  const jobs = parseJsonc(await readFile(join(result.target, 'apps/jobs/wrangler.jsonc'), 'utf8'))
  for (const env of [jobs, jobs.env.staging, jobs.env.production]) {
    assert.deepEqual(
      env.durable_objects.bindings.map(({ name }) => name),
      ['CORE_ACTOR'],
    )
    assert.deepEqual(
      env.workflows.map(({ binding }) => binding),
      ['AI_MEDIA_WORKFLOW', 'CORE_WORKFLOW'],
    )
  }
})

generatorTest('关闭计费或积分时自动跳过不满足依赖的插件及其 Durable Object 配置', async (t) => {
  const notices = t.mock.method(console, 'warn', () => {})
  for (const creditsEnabled of ['true', 'false']) {
    const f = await pluginFixture(t)
    const result = await createProject(
      { ...f.input, ai: '', 'billing-enabled': 'false', 'credits-enabled': creditsEnabled },
      f.source,
    )
    assert.deepEqual(result.options.plugins, [])
    assert.match(await readFile(join(result.target, 'template.config.ts'), 'utf8'), /plugins: \{\}/)
    assert.doesNotMatch(result.report, /STORY_SECRET|story-agent/)
    assert.ok(existsSync(join(result.target, 'plugins/story-agent/plugin.ts')))
    for (const app of ['web', 'jobs']) {
      const wrangler = parseJsonc(
        await readFile(join(result.target, `apps/${app}/wrangler.jsonc`), 'utf8'),
      )
      for (const env of [wrangler, wrangler.env.staging, wrangler.env.production]) {
        assert.deepEqual(
          env.durable_objects.bindings.map(({ name }) => name),
          ['CORE_ACTOR'],
        )
        assert.deepEqual(
          env.migrations,
          app === 'web' ? [{ tag: 'initial', new_sqlite_classes: ['CoreActor'] }] : undefined,
        )
      }
    }
  }
  assert.deepEqual(
    notices.mock.calls.map(({ arguments: [message] }) => message),
    [
      '已跳过插件 story-agent，需要启用 billing',
      '已跳过插件 story-agent，需要启用 billing、credits',
    ],
  )
})

generatorTest('显式空插件列表覆盖模板默认插件并写入模板基准', async (t) => {
  const f = await pluginFixture(t)
  const result = await createProject({ ...f.input, ai: 'text', plugins: '' }, f.source)
  assert.deepEqual(result.options.plugins, [])
  assert.deepEqual((await readBase(result.target)).params.plugins, [])
})

generatorTest('显式选择 studio 时保留 media，清空插件选择时移除 studio 配置', async (t) => {
  for (const [requested, target, expected] of [
    ['studio', 'selfhost', ['media', 'studio']],
    ['', 'cloudflare', ['media']],
  ]) {
    const f = await fixture(t)
    const sourceConfig = await readFile(join(f.source, 'template.config.ts'), 'utf8')
    await f.file(
      'template.config.ts',
      sourceConfig.replace('plugins: { media:', 'plugins: { studio: {}, media:'),
    )
    await f.file(
      'plugins/studio/plugin.ts',
      `export default definePlugin({
        id: 'studio', targets: ['cloudflare', 'node'],
        requires: { plugins: ['media'], features: ['billing', 'credits'] },
      })`,
    )
    const result = await createProject(
      { ...f.input, ai: 'image', plugins: requested, target },
      f.source,
    )
    const config = await readFile(join(result.target, 'template.config.ts'), 'utf8')
    assert.deepEqual(result.options.plugins, expected)
    assert.deepEqual(
      (await readBase(result.target)).params.plugins,
      requested === 'studio' ? undefined : expected,
    )
    assert.equal(config.includes('"studio": {}'), requested === 'studio')
  }
})

generatorTest('文件桶签名白名单与生成项目的桶名一致，备份桶名不受影响', async (t) => {
  const f = await fixture(t)
  await f.file(
    'packages/storage/src/cloudflare/presign.ts',
    "if (!['files', 'files-staging', 'files-production'].includes(bucket)) throw new Error('no')\n",
  )
  await f.file(
    'packages/storage/test/presign.unit.test.ts',
    "const env = { R2_FILES_BUCKET: 'files-staging' }\nexpect(path).toBe(`/files-staging/${key}`)\nconst denied = 'saas-production-backups'\n",
  )
  const result = await createProject(f.input, f.source)
  const source = await readFile(
    join(result.target, 'packages/storage/src/cloudflare/presign.ts'),
    'utf8',
  )
  assert.match(source, /\['acme-files', 'acme-files-staging', 'acme-files-production'\]/)
  const spec = await readFile(
    join(result.target, 'packages/storage/test/presign.unit.test.ts'),
    'utf8',
  )
  assert.match(spec, /R2_FILES_BUCKET: 'acme-files-staging'/)
  assert.match(spec, /`\/acme-files-staging\/\$\{key\}`/)
  assert.match(spec, /'saas-production-backups'/)
})

generatorTest('模板 production 环境改名、重置 ID 并替换自定义域名', async (t) => {
  const f = await fixture(t)
  const result = await createProject(f.input, f.source)
  const name = JSON.parse(
    await readFile(join(result.target, 'apps/web/wrangler.jsonc'), 'utf8'),
  ).name.replace(/-web$/, '')
  for (const app of ['web', 'jobs']) {
    const production = JSON.parse(
      await readFile(join(result.target, 'apps', app, 'wrangler.jsonc'), 'utf8'),
    ).env.production
    assert.equal(production.name, `${name}-${app}-production`)
    assert.equal(production.r2_buckets[0].bucket_name, `${name}-files-production`)
    assert.equal(production.vars.R2_FILES_BUCKET, `${name}-files-production`)
    assert.equal(production.queues.producers[0].queue, `${name}-email-production`)
    assert.equal(production.hyperdrive[0].id, `${'0'.repeat(31)}1`)
    assert.equal(production.vars.R2_ACCOUNT_ID, '')
    assert.deepEqual(production.routes, [
      { pattern: 'configure-production-domain.invalid', custom_domain: true },
    ])
    assert.notEqual(production.vars.APP_URL, 'https://app.template.example')
    assert.equal(production.vars.TURNSTILE_SITE_KEY, '')
  }
})

// 新名称含源 scope 前缀时，插入的资源名也不能再经过全局替换。
generatorTest('项目名包含旧 scope 前缀时资源只改名一次', async (t) => {
  const f = await fixture(t)
  const result = await createProject({ ...f.input, name: 'fixture-smoke' }, f.source)
  const config = JSON.parse(await readFile(join(result.target, 'apps/web/wrangler.jsonc'), 'utf8'))
  assert.equal(config.name, 'fixture-smoke-web')
  assert.equal(config.r2_buckets[0].bucket_name, 'fixture-smoke-files')
  assert.equal(config.queues.producers[0].queue, 'fixture-smoke-email')
  const worker = await readFile(join(result.target, 'apps/jobs/src/index.ts'), 'utf8')
  assert.match(worker, /'fixture-smoke-email-staging'/)
  assert.doesNotMatch(worker, /fixture-smoke-smoke/)
})

generatorTest('文本对象开关按 ai 列表裁剪并保留 reasoning 策略', async (t) => {
  for (const ai of ['', 'text']) {
    const f = await fixture(t)
    const result = await createProject({ ...f.input, ai }, f.source)
    const config = await readFile(join(result.target, 'template.config.ts'), 'utf8')
    assert.match(config, new RegExp(`text: \\{ enabled: ${ai === 'text'}`))
    assert.match(config, /thinking: \{ default: 'off', userToggle: false \}/)
    assert.match(config, /failedReplyRefund: 'no-visible-output'/)
  }
})

generatorTest('部署目标默认为 Cloudflare，拒绝旧路径并提示 output，参数依赖明确', async (t) => {
  const f = await fixture(t)
  assert.equal(projectOptions(f.input).target, 'cloudflare')
  assert.throws(() => projectOptions({ ...f.input, target: '../old' }), /--output/)
  assert.throws(() => projectOptions({ ...f.input, target: 'unknown' }), /cloudflare 或 selfhost/)
  assert.throws(
    () => projectOptions({ ...f.input, 'image-namespace': 'registry.example/team/project' }),
    /当前发布 CI/,
  )
  assert.throws(
    () => projectOptions({ ...f.input, 'image-namespace': 'ghcr.io/Owner/project' }),
    /小写/,
  )
  const billingOff = { ...f.input, 'billing-enabled': 'false' }
  assert.deepEqual(projectOptions(billingOff).ai, [])
  assert.throws(() => projectOptions({ ...billingOff, ai: 'text' }), /不能启用 AI/)
  assert.throws(
    () => projectOptions({ ...f.input, 'credits-enabled': 'false' }),
    /必须启用 credits/,
  )
  assert.equal(projectOptions(billingOff).creditsEnabled, true)
  // 关闭计费同时清空支付渠道：生成项目的测试按实际配置断言，这个组合由 verify 矩阵的 billing-off 副本实跑
  assert.deepEqual(projectOptions({ ...billingOff, billing: '' }).billing, [])
})

generatorTest('selfhost 继承发布和运维材料，排除真值，并再次生成 namespace', async (t) => {
  const f = await fixture(t)
  await f.file(
    'deploy/selfhost/.env.example',
    'COMPOSE_PROJECT_NAME=fixture-selfhost\n# billing 开启时 PAYMENT_MODE 必填\nPAYMENT_MODE=\nIMAGE_NAMESPACE=ghcr.io/old/fixture\nWEB_IMAGE=fixture-selfhost/web:old\nAPP_URL=https://old.example\nAPP_DOMAIN=old.example\n',
  )
  await f.file('deploy/selfhost/secrets.example', '# 每个 secret 一个文件\n')
  for (const name of ['deploy.sh', 'init-server.sh', 'restore.sh', 'restore-drill.sh']) {
    await f.file(`deploy/selfhost/${name}`, '#!/bin/sh\n# owner 的交付脚本\n')
  }
  await f.file(
    'deploy/selfhost/compose.yaml',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: Compose 插值必须保留字面量。
    'name: ${COMPOSE_PROJECT_NAME:-fixture-selfhost}\nx-app-env:\n  PAYMENT_MODE: ${PAYMENT_MODE:-}\n  GOOGLE_CLIENT_ID: ${GOOGLE_CLIENT_ID:?required}\n  GOOGLE_CLIENT_SECRET_FILE: /run/secrets/google_client_secret\n  TURNSTILE_SECRET_KEY_FILE: /run/secrets/turnstile_secret\nx-app-secrets:\n  - google_client_secret\n  - turnstile_secret\nservices:\n  web:\n    image: ${WEB_IMAGE}\nsecrets:\n  google_client_secret: {file: secrets/google_client_secret}\n  turnstile_secret: {file: secrets/turnstile_secret}\n',
  )
  await f.file(
    '.github/workflows/selfhost-publish.yml',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: 保留 GitHub Actions 运行时输入。
    'on:\n  workflow_dispatch:\n    inputs:\n      namespace:\n        required: true\n        type: string\nenv:\n  IMAGE_NAMESPACE: ${{ inputs.namespace }}\n',
  )
  await f.file(
    '.github/workflows/deploy-production.yml',
    'env: { PRODUCTION_URL: https://old.example }\n',
  )
  await f.file('.github/workflows/backup-production.yml', 'name: Neon backup\n')
  await f.file('.github/workflows/selfhost-images.yml', 'permissions: { contents: read }\n')
  await f.file(
    'deploy/selfhost/images/catalog.json',
    JSON.stringify({ pendingServices: ['backup'], services: [{ name: 'web' }] }),
  )
  await f.file(
    'template.config.ts',
    (await readFile(join(f.source, 'template.config.ts'), 'utf8'))
      .replace(
        "thinking: { default: 'off', userToggle: false }",
        "thinking: { default: 'on', userToggle: true }",
      )
      .replace('reasoning: { display: false }', 'reasoning: { display: true }')
      .replace("failedReplyRefund: 'no-visible-output'", "failedReplyRefund: 'all'"),
  )
  for (const path of [
    'secrets/auth_secret',
    'secrets/app_database_url',
    'certs/caddy/private',
    'ownership/executor.json',
    'backups/base.tar',
    'releases/current/manifest.json',
    'release-state/previous',
    'state/backup.json',
  ]) {
    await f.file(`deploy/selfhost/${path}`, 'SELFHOST_SENSITIVE_SENTINEL')
  }
  await f.file('deploy/selfhost/id_ed25519', 'SELFHOST_SENSITIVE_SENTINEL')
  const input = {
    ...f.input,
    target: 'selfhost',
    ai: '',
    'billing-enabled': 'false',
    'credits-enabled': 'false',
    marketing: 'false',
    i18n: 'false',
    oauth: '',
    turnstile: 'false',
  }
  const result = await createProject(input, f.source)
  for (const workflow of ['deploy-staging.yml', 'deploy-production.yml', 'backup-production.yml'])
    assert.ok(!(await files(result.target)).some((path) => path.endsWith(workflow)))
  assert.doesNotMatch(
    result.report,
    /BLOCKED|STRIPE_SECRET|PAYPAL_CLIENT|billing:seed|admin\/billing\/plans|CLOUDFLARE_API_TOKEN/,
  )
  assert.match(result.report, /billing=false \/ credits=false \/ marketing=false \/ i18n=false/)
  assert.match(
    result.report,
    /外部应用 S3\/R2：.*compose\.s3\.yaml.*release bundle.*_FILE.*配置缺口/,
  )
  assert.match(result.report, /待交付：deploy\/selfhost\/compose\.s3\.yaml/)
  assert.match(result.report, /独立凭据恢复副本目标（允许不同供应商\/账号）/)
  assert.match(
    result.report,
    /同一 R2 账号方案.*独立桶与桶级独立 token.*供应商独立性.*账号级共同故障/,
  )
  assert.match(result.report, /副本 token 无主桶权限/)
  assert.doesNotMatch(result.report, /第二供应商独立凭据/)
  assert.match(
    result.report,
    /BACKUP_REPLICA_MAX_AGE_SECONDS.*大于 BACKUP_REPLICA_INTERVAL_SECONDS.*间隔 3 倍.*完整同步.*余量.*300\/3600.*显式旧值/,
  )
  assert.match(result.report, /营销页面关闭，\/ 重定向至 \/app/)
  assert.match(result.report, /仅编译所选默认语言 en/)
  assert.match(result.report, /其他语言前缀返回 404/)
  assert.match(result.report, /不显示语言控件，忽略账号语言、cookie 与 Accept-Language/)
  assert.doesNotMatch(
    await readFile(join(result.target, 'deploy/selfhost/compose.yaml'), 'utf8'),
    /GOOGLE_CLIENT|TURNSTILE_|google_client_secret|turnstile_secret|PAYMENT_MODE/,
  )
  assert.doesNotMatch(
    await readFile(join(result.target, 'deploy/selfhost/.env.example'), 'utf8'),
    /PAYMENT_MODE/,
  )
  const config = await readFile(join(result.target, 'template.config.ts'), 'utf8')
  for (const section of ['billing', 'credits', 'marketing', 'i18n'])
    assert.match(config, new RegExp(`${section}:\\s*\\{ enabled: false`))
  assert.match(
    config,
    /text: \{ enabled: false, thinking: \{ default: 'on', userToggle: true \}, reasoning: \{ display: true \}, failedReplyRefund: 'all' \}/,
  )
  assert.match(
    await readFile(join(result.target, 'deploy/selfhost/.env.example'), 'utf8'),
    /WEB_IMAGE=ghcr.io\/configure-owner\/acme\/web:<full-40-character-sha>/,
  )
  assert.match(
    await readFile(join(result.target, '.github/workflows/selfhost-publish.yml'), 'utf8'),
    /default: ghcr.io\/configure-owner\/acme/,
  )
  for (const path of await files(result.target))
    assert.doesNotMatch((await readFile(path)).toString(), /SELFHOST_SENSITIVE_SENTINEL/)
  const next = await createProject(
    {
      ...input,
      name: 'second',
      output: join(f.dir, 'second'),
      'image-namespace': 'ghcr.io/second-owner/second',
    },
    result.target,
  )
  assert.match(
    await readFile(join(next.target, 'deploy/selfhost/.env.example'), 'utf8'),
    /WEB_IMAGE=ghcr.io\/second-owner\/second\/web:/,
  )
  assert.match(
    await readFile(join(next.target, '.github/workflows/selfhost-publish.yml'), 'utf8'),
    /default: ghcr.io\/second-owner\/second/,
  )
  assert.match(next.report, /second-selfhost|second-owner\/second/)
})

generatorTest('Cloudflare 生成副本的资源清单与占位 ID', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'bootstrap-resources-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  for (const [name, folder] of [
    ['acme', 'first'],
    ['globex', 'second'],
  ]) {
    const { target, report } = await createProject({
      name,
      domain: `${name}.example`,
      output: join(temp, folder),
    })
    for (const app of ['web', 'jobs']) {
      const config = parseJsonc(await readFile(join(target, `apps/${app}/wrangler.jsonc`), 'utf8'))
      assert.deepEqual(checkEnvs(app, config), [])
      // 新项目不带预发：只有顶层与 production
      assert.equal(config.env.staging, undefined)
      for (const scope of [config, config.env.production]) {
        for (const resource of [...(scope.kv_namespaces ?? []), ...(scope.hyperdrive ?? [])]) {
          assert.match(resource.id, PLACEHOLDER_ID)
        }
      }
    }

    if (folder === 'first') {
      const setup = await readFile(join(target, 'PROJECT_SETUP.md'), 'utf8')
      assert.equal(setup, report)
      assert.equal(
        setup.split('### 自动解析\n\n')[1]?.split('\n\n### 需要提供')[0],
        [
          '- KV：按绑定名查找或创建，例如 `CACHE` 对应 `acme-cache-production`',
          '- R2：查找或创建 `FILES` 绑定的私有桶，例如 `acme-files-production`',
          '- Queues：按配置名称查找或创建邮件、事件与死信队列',
          '- R2_ACCOUNT_ID 与 AI_GATEWAY_ACCOUNT_ID 为空时由 CLOUDFLARE_ACCOUNT_ID 补齐',
          '',
          '在项目根目录运行只读计划：',
          '',
          '    pnpm deploy:resources --env production',
          '',
          '先录入已启用的第三方登录密钥，再创建资源：在 apps/web 目录逐个运行 `pnpm exec wrangler secret put <名称> --env production`，名称为 GOOGLE_CLIENT_ID、GOOGLE_CLIENT_SECRET、GITHUB_CLIENT_ID、GITHUB_CLIENT_SECRET。主 Worker 还不存在时命令会问要不要建一个空的，答是。顺序反了，下面带 `--apply` 的创建会停下，什么都不建。',
          '',
          '在当前进程环境提供 CLOUDFLARE_API_TOKEN 与 CLOUDFLARE_ACCOUNT_ID。plan 列出资源来源和缺项，资源齐全时生成部署配置。保留 wrangler.jsonc 中的占位 ID。生产发布流水线只查找不创建：首次正式发布前，在本机用有写权限的令牌运行 `pnpm deploy:resources --env production --apply --allow-production` 创建缺失的 KV、R2 桶和队列。',
        ].join('\n'),
      )
      const required = setup.split('### 需要提供\n\n')[1]?.split('\n\n## Worker Secrets')[0]
      assert.match(required, /Hyperdrive：提供数据库 app 账号连接串/)
      assert.match(required, /域名 \/ DNS/)
      assert.match(required, /Turnstile 站点与 TURNSTILE_SITE_KEY/)
      assert.match(required, /AI Gateway 与 AI_GATEWAY_ID/)
    }
  }
})

// 默认副本里不跑的脚本测试：只登记确需安装子包依赖的文件并写明原因，由 verify 的真实安装覆盖。
// 目录下其余测试一律交给 Node 直接跑，新出现的缺依赖（ERR_MODULE_NOT_FOUND 等）会让用例失败；
// 登记的文件在副本里不存在同样失败，名单不会过期。
const NEEDS_INSTALL = {
  'scripts/production/migration-safety.test.mjs':
    '经 createRequire 从 packages/db 加载 postgres 与 drizzle-orm，副本未安装子包依赖',
  'scripts/deploy/cloudflare-api-dns.test.mjs':
    '导入工作区包（副本里改名为 @acme/*）与 packages/shared 的 uuid，副本未安装依赖',
}

/**
 * 从 TAP 输出里取出每个 not ok 段（测试名、异常、位置）与文件级报错行（如加载失败的 ERR_MODULE_NOT_FOUND，
 * TAP 以 # 注释输出），截断前先保留，合并前日志能直接定位。
 */
function failedTapBlocks(output) {
  const blocks = []
  let indent = null
  for (const line of output.split('\n')) {
    if (indent === null) {
      if (/^\s*# .*\b(?:Error|ERR_[A-Z_]+)\b/.test(line)) {
        blocks.push([line])
        continue
      }
      const match = /^(\s*)not ok /.exec(line)
      if (!match) continue
      indent = match[1]
      blocks.push([line])
      continue
    }
    blocks.at(-1).push(line)
    if (line === `${indent}  ...`) indent = null
  }
  return blocks.map((block) => block.join('\n')).join('\n')
}

test('默认（不带预发）副本里，发布与环境相关的脚本测试在不安装依赖时直接通过', {
  skip: generatorSkip,
  timeout: 300_000,
}, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'bootstrap-scripts-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const root = fileURLToPath(new URL('..', import.meta.url))
  const result = await createProject(
    { name: 'acme', domain: 'acme.example', output: join(temp, 'acme') },
    root,
  )
  const web = parseJsonc(await readFile(join(result.target, 'apps/web/wrangler.jsonc'), 'utf8'))
  assert.equal(web.env.staging, undefined, '默认副本应不带预发')
  await symlink(join(root, 'node_modules'), join(result.target, 'node_modules'))
  for (const [path, reason] of Object.entries(NEEDS_INSTALL))
    assert.ok(
      existsSync(join(result.target, path)),
      `NEEDS_INSTALL 登记的 ${path} 在默认副本里不存在（原因：${reason}）：文件已删除或改名时同步更新登记表`,
    )
  // 这些目录的测试读副本自己的 wrangler 与 workflow 配置：写死 env.staging 的用例在这里就会失败，不必等 nightly 的 verify
  const files = []
  for (const dir of ['scripts/production', 'scripts/ci', 'scripts/deploy', 'scripts/staging']) {
    if (!existsSync(join(result.target, dir))) continue
    for (const name of (await readdir(join(result.target, dir))).sort()) {
      const path = `${dir}/${name}`
      if (name.endsWith('.test.mjs') && !name.includes('.integration.') && !NEEDS_INSTALL[path])
        files.push(path)
    }
  }
  for (const required of [
    'scripts/production/production.test.mjs',
    'scripts/ci/workflows.test.mjs',
  ])
    assert.ok(files.includes(required), `${required} 应在默认副本里直接运行`)
  // 子进程的临时文件写进本用例会清理的目录；去掉父进程的测试上下文，子进程按独立 node --test 运行
  const childTemp = join(temp, 'tmp')
  await mkdir(childTemp)
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env
  const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...files], {
    cwd: result.target,
    encoding: 'utf8',
    env: { ...env, TMPDIR: childTemp, TMP: childTemp, TEMP: childTemp },
    maxBuffer: 64 * 1024 * 1024,
  })
  if (run.status === 0) return
  assert.fail(
    [
      '默认（不带预发）副本里脚本测试失败。环境要从实际配置取（Object.keys(config.env)），只在有 staging 时检查 staging；',
      '报 ERR_MODULE_NOT_FOUND 时：改成不依赖子包或模板专用文件，确需安装依赖的登记进 NEEDS_INSTALL 并写原因。',
      `失败用例：\n${failedTapBlocks(run.stdout).slice(0, 20_000) || '（未解析到 not ok 段）'}`,
      `输出末尾：\n${run.stdout.slice(-3000)}\n${run.stderr.slice(-3000)}`,
    ].join('\n'),
  )
})

generatorTest('Plausible 一站一 site，staging 不沿用生产域名，长期词站可关闭', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'bootstrap-analytics-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const source = fileURLToPath(new URL('..', import.meta.url))
  const wrangler = async (target, app) =>
    parseJsonc(await readFile(join(target, 'apps', app, 'wrangler.jsonc'), 'utf8'))
  const on = await createProject(
    {
      name: 'acme',
      domain: 'acme.example',
      output: join(temp, 'on'),
      'plausible-host': 'https://p.example/x',
      features: 'blog,guides',
      plugins: 'admin-mcp',
    },
    source,
  )
  for (const app of ['web', 'jobs']) {
    const config = await wrangler(on.target, app)
    assert.deepEqual(checkEnvs(app, config), [])
    assert.equal(config.env.production.vars.PLAUSIBLE_DOMAIN, 'acme')
    assert.equal(config.env.production.vars.PLAUSIBLE_HOST, 'https://p.example')
    assert.equal(config.env.production.vars.APP_URL, 'https://acme.example')
    // 新项目不带预发，没有 staging 段，也就没有 staging 地址与 -staging site
    assert.equal(config.env.staging, undefined)
    assert.doesNotMatch(JSON.stringify(config), /staging/)
  }
  const config = await readFile(join(on.target, 'template.config.ts'), 'utf8')
  assert.match(config, /analytics: 'plausible'/)
  assert.match(config, /guides: true/)
  const setup = await readFile(join(on.target, 'PROJECT_SETUP.md'), 'utf8')
  assert.equal(
    setup.split('## 首次部署后的增长接入\n\n')[1]?.split('\n\n完成后审阅')[0],
    [
      '在本机项目根目录先运行 `pnpm growth:provision` 查看计划。核对目标和动作后，运行 `pnpm growth:provision --apply`。下列项目专用条目以 `acme` 为例，运行前核对命令显示的项目名。项目名以显式设置或 git origin 的仓库名优先。',
      '',
      '- 管理员 MCP 需要数据库 app 角色的非 pooled TLS 直连串，放入 `growth-db-acme`，引导管理员邮箱放 `growth-admin-email`。命令生成的只读令牌进入 `growth-admin-mcp-acme`。',
      '- 准备 Plausible 实例的 SSH 访问，把属主邮箱放入 `growth-plausible-owner-email`。',
      '- 将可建站的 pvuv 全站点令牌放入 `pvuv-provision-token`。',
      '- 将 Google 桌面 OAuth 客户端 JSON 放入 `growth-google-oauth-client`，运行 `pnpm growth:provision login google` 生成 `growth-google-refresh-token`。External 应用须发布为 In production，否则刷新令牌 7 天后过期。',
      '- 将 Cloudflare 通用 API 令牌放入 `cloudflare-api-token`，目标 zone 需要 Zone Read 与 DNS Edit。',
      '- 将 Bing Webmaster API key 放入 `bing-webmaster-api-key`。',
    ].join('\n'),
  )
  assert.doesNotMatch(setup, /staging/i)
  for (const text of [
    'https://p.example',
    'Google Search Console',
    'Bing Webmaster',
    '从 GSC 导入',
    'docs/growth-sources.md',
    'https://acme.example/sitemap.xml',
    'INDEXNOW_KEY',
    'app.supportEmail',
  ])
    assert.ok(setup.includes(text), text)

  const off = await createProject(
    {
      name: 'acme',
      domain: 'acme.example',
      output: join(temp, 'off'),
      analytics: 'off',
    },
    source,
  )
  assert.equal((await wrangler(off.target, 'web')).env.production.vars.PLAUSIBLE_DOMAIN, '')
  assert.match(await readFile(join(off.target, 'template.config.ts'), 'utf8'), /analytics: false/)
  // 多站映射不随生成器继承，关闭分析时同样为空。
  for (const target of [on.target, off.target])
    assert.match(await readFile(join(target, 'template.config.ts'), 'utf8'), /plausibleSites: ''/)
  assert.equal(
    (await readFile(join(off.target, 'PROJECT_SETUP.md'), 'utf8')).includes('Plausible'),
    false,
  )
  assert.throws(
    () => projectOptions({ name: 'acme', domain: 'a.example', analytics: 'x' }),
    /--analytics/,
  )
  assert.throws(
    () =>
      projectOptions({ name: 'acme', domain: 'a.example', 'plausible-host': 'http://p.example' }),
    /--plausible-host/,
  )
})

generatorTest('仓库里的文件都不在 .gitignore 里：生成的项目按它提交，会漏掉这些文件', () => {
  const ignored = execFileSync('git', ['ls-files', '--cached', '--ignored', '--exclude-standard'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    encoding: 'utf8',
  })
  assert.equal(ignored, '', '在 .gitignore 里为这些文件逐个加例外（!/完整路径）')
  // 例外只给这几个文件：别处叫 .env.<名字>.example 的可能装着真实配置，仍要忽略
  const others = ['.env.prod.example', 'apps/web/.env.a.example', 'deploy/selfhost/.env.b.example']
  assert.deepEqual(
    execFileSync('git', ['check-ignore', '--no-index', ...others], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      encoding: 'utf8',
    })
      .trim()
      .split('\n'),
    others,
  )
})

generatorTest('改名后锁文件依赖按新包名重排，模板自身不变', async () => {
  const lock = await readFile(fileURLToPath(new URL('../pnpm-lock.yaml', import.meta.url)), 'utf8')
  assert.equal(sortLockfileImporters(lock), lock)
  // @saas 改成 @memewhirl 后应排在 @modelcontextprotocol 之前（MemeWhirl 生成后 pnpm dedupe --check 报红）
  const renamed = sortLockfileImporters(lock.replaceAll('@saas/', '@memewhirl/'))
  const block = renamed.slice(renamed.indexOf('\n  plugins/admin-mcp:'))
  assert.ok(block.indexOf("'@memewhirl/ai':") < block.indexOf("'@modelcontextprotocol/server':"))
  assert.equal(renamed.length, lock.replaceAll('@saas/', '@memewhirl/').length)
})

test('生成时去掉调用模板专用脚本的步骤：单行、带 if、多行三种写法都只删本步骤', {
  skip: generatorSkip,
}, () => {
  const workflow = [
    'jobs:',
    '  lint:',
    '    steps:',
    '      - uses: actions/checkout@v4',
    '      - run: pnpm test:create-project',
    '      - name: keep a',
    '        run: pnpm check',
    "      - if: needs.changes.outputs.mode != 'docs'",
    '        run: pnpm test:create-project',
    '      - name: multi',
    '        run: |',
    '          echo start',
    '          pnpm run test:create-project:verify',
    '      - name: keep b',
    '        run: pnpm test',
    '',
  ].join('\n')
  const out = projectWorkflow(workflow, '.github/workflows/ci.yml')
  assert.doesNotMatch(out, /test:create-project/)
  assert.match(out, /actions\/checkout@v4/)
  assert.match(out, /keep a\n {8}run: pnpm check/)
  assert.match(out, /keep b\n {8}run: pnpm test\n/)
})
