import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createProject } from '../create-project.mjs'
import { normalizeParams, paramsToArgs, readBaseRecord } from '../template-base.mjs'
import { cloneTemplate, generateAt } from './generate.mjs'
import { inferCommand, inferParams, runInfer } from './infer.mjs'

const params = normalizeParams({
  name: 'acme',
  url: 'https://acme.example',
  locale: 'zh',
  theme: 'blue',
  ai: ['text', 'video'],
  features: ['docs', 'blog'],
  oauth: ['github'],
  mediaProviders: ['fal'],
  billing: ['paypal'],
  multiTenant: true,
  turnstile: false,
})
const gitAt = (date, dir, ...args) =>
  execFileSync(
    'git',
    ['-C', dir, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', ...args],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
      },
    },
  ).trim()
const git = (dir, ...args) => gitAt('2026-10-19T12:00:00Z', dir, ...args)
async function files(dir, entries) {
  for (const [path, text] of Object.entries(entries)) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), text)
  }
}
const generator = `import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
const args = process.argv.slice(2)
const out = args[args.indexOf('--output') + 1]
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
mkdirSync(out)
for (const entry of readdirSync(root)) if (entry !== 'scripts') cpSync(join(root, entry), join(out, entry), { recursive: true })
writeFileSync(join(out, '.template-base.json'), 'excluded metadata')
`
async function fixture(t, initialGenerator = generator) {
  const root = await mkdtemp(join(tmpdir(), 'template-infer-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const template = join(root, 'template')
  await mkdir(template)
  git(template, 'init', '--quiet', '--initial-branch=main')
  git(template, 'remote', 'add', 'origin', 'https://user:password@example.com/templates/base.git')
  const config = {
    app: { supportEmail: params['support-email'] },
    i18n: { enabled: params.i18n, defaultLocale: params.locale },
    ui: { preset: params.theme },
    marketing: { enabled: params.marketing },
    billing: { enabled: params['billing-enabled'], providers: params.billing },
    credits: { enabled: params['credits-enabled'] },
    auth: { oauth: params.oauth, turnstile: params.turnstile },
    tenancy: { multiTenant: params['multi-tenant'] },
    ai: {
      text: { enabled: true },
      image: false,
      video: true,
      mediaProviders: params['media-providers'],
    },
    features: Object.fromEntries(
      ['publicApi', 'blog', 'docs', 'waitlist', 'newsletter'].map((key) => [
        key,
        params.features.includes(key),
      ]),
    ),
  }
  await files(template, {
    'scripts/create-project.mjs': initialGenerator,
    'template.config.ts': `export default defineTemplateConfig(${JSON.stringify(config, null, 2)})\n`,
    'package.json': '{"name":"@acme/root"}\n',
    // 带预发的老副本：env.staging 存在时推断不写 staging 键
    'apps/web/wrangler.jsonc':
      '{"vars":{"APP_URL":"https://acme.example"},"env":{"staging":{"vars":{}}}}\n',
    '.github/workflows/deploy-staging.yml': 'name: staging\n',
    '.github/workflows/deploy-production.yml': 'name: production\n',
    '.github/workflows/selfhost-publish.yml': `inputs:\n      namespace:\n        default: ${params['image-namespace']}\n`,
    'packages/db/migrations/meta/_journal.json': '{"entries":[{"tag":"0000_init"}]}\n',
    'app.txt': 'correct version\n',
  })
  const commit = (title, date = '2026-10-19T12:00:00Z') => {
    git(template, 'add', '--all')
    gitAt(date, template, 'commit', '--quiet', '-m', title)
    return git(template, 'rev-parse', 'HEAD')
  }
  const first = commit('correct')
  git(template, 'tag', '-a', 'template-v0.2.0', '-m', 'release')
  const project = join(root, 'project')
  const clone = await cloneTemplate(template)
  try {
    await generateAt(clone, first, params, project)
  } finally {
    await clone.cleanup()
  }
  await rm(join(project, '.template-base.json'))
  await files(project, { 'project-only.md': 'not template\n'.repeat(100) })
  git(project, 'init', '--quiet', '--initial-branch=main')
  git(project, 'add', '--all')
  git(project, 'commit', '--quiet', '-m', 'generated')
  const initial = git(project, 'rev-parse', 'HEAD')
  return { root, template, project, first, initial, commit, config }
}
const options = (f, extra = {}) => ({
  project: f.project,
  template: f.template,
  log() {},
  ...extra,
})
const inferCli = (f, ...args) =>
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL('../template-sync.mjs', import.meta.url)),
      'infer-base',
      '--project',
      f.project,
      '--template',
      f.template,
      ...args,
    ],
    { encoding: 'utf8' },
  )

test('recovers every parameter from the root tree with provenance and ignores later edits', async (t) => {
  const f = await fixture(t)
  await files(f.project, {
    'package.json': '{"name":"@different/root"}',
    'template.config.ts': 'not config',
  })
  git(f.project, 'add', '--all')
  git(f.project, 'commit', '--quiet', '-m', 'customization')
  const restored = inferParams(f.project, f.initial)
  // 功能配置只保存集合语义；生成器写出固定的功能键顺序。
  assert.deepEqual(restored.params, { ...params, features: ['blog', 'docs'] })
  assert.match(restored.sources.name, /:package.json$/)
  assert.match(restored.sources['media-providers'], /:template.config.ts$/)
  assert.match(restored.sources.theme, /:template.config.ts$/)
  assert.equal(restored.sources.target.includes('deploy-staging'), true)
  assert.equal((await runInfer(options(f))).candidates[0].score, 0)
  assert.equal(existsSync(join(f.project, '.template-base.json')), false)
})

test('uses a selected generation commit in a repository with unrelated roots', async (t) => {
  const f = await fixture(t)
  git(f.project, 'switch', '--quiet', '--orphan', 'legacy')
  await files(f.project, { 'legacy.py': 'print("legacy")\n' })
  git(f.project, 'add', '--all')
  gitAt('2020-01-01T12:00:00Z', f.project, 'commit', '--quiet', '-m', 'legacy application')
  await assert.rejects(runInfer(options(f, { generationCommit: f.initial })), /HEAD 的祖先/)

  gitAt(
    '2026-10-20T12:00:00Z',
    f.project,
    'merge',
    '--quiet',
    '--allow-unrelated-histories',
    '--no-edit',
    'main',
  )
  const generationCommit = git(f.project, 'rev-parse', 'HEAD')
  const logs = []
  await assert.rejects(
    runInfer(options(f, { log: (message) => logs.push(message) })),
    /无法从生成提交还原参数/,
  )
  assert.match(logs.join('\n'), /多个根提交.*--generation-commit/)
  await assert.rejects(
    runInfer(options(f, { generationCommit: generationCommit.slice(0, 12) })),
    /完整的提交 SHA/,
  )

  const output = inferCli(
    f,
    '--generation-commit',
    generationCommit,
    '--param',
    'domain=acme.example',
  )
  assert.match(output, /domain="https:\/\/acme\.example"（--param）/)
  await files(f.project, { 'package.json': '{"name":"@different/root"}' })
  git(f.project, 'add', '--all')
  gitAt('2026-10-21T12:00:00Z', f.project, 'commit', '--quiet', '-m', 'customization')
  const result = await runInfer(options(f, { generationCommit }))
  assert.equal(result.params.name, 'acme')
  assert.equal(result.since, '2026-10-17T12:00:00.000Z')
  assert.equal(result.until, '2026-10-23T12:00:00.000Z')
  assert.equal(result.candidates[0].commit, f.first)
  assert.equal(result.candidates[0].score, 0)
  assert.deepEqual(result.candidates[0].projectOnly, ['legacy.py', 'project-only.md'])
})

test('older root configurations omit theme while explicit overrides remain available', async (t) => {
  const f = await fixture(t)
  delete f.config.ui
  await files(f.project, {
    'template.config.ts': `const config = defineTemplateConfig(${JSON.stringify(f.config)})\nexport default config\n`,
  })
  git(f.project, 'add', '--all')
  git(f.project, 'commit', '--quiet', '--amend', '--no-edit')
  const root = git(f.project, 'rev-parse', 'HEAD')
  const restored = inferParams(f.project, root)
  assert.equal(Object.hasOwn(restored.params, 'theme'), false)
  assert.equal(Object.hasOwn(restored.sources, 'theme'), false)
  assert.equal(paramsToArgs(restored.params).includes('--theme'), false)
  const overridden = inferParams(f.project, root, ['theme=green'])
  assert.equal(overridden.params.theme, 'green')
  assert.equal(overridden.sources.theme, '--param')
})

test('infers plugin keys and migrated media providers without running the configuration', async (t) => {
  const f = await fixture(t)
  delete f.config.ai.mediaProviders
  f.config.plugins = { media: { providers: ['workers-ai', 'fal'] }, 'other-plugin': {} }
  const commit = async () => {
    const config = JSON.stringify(f.config).replace('"other-plugin":{}', '"other-plugin": options')
    await files(f.project, {
      'plugins/media/plugin.ts': 'media manifest exists in the generated tree\n',
      'template.config.ts': `throw new Error('do not execute this module')\nexport default defineTemplateConfig(${config})\n`,
    })
    git(f.project, 'add', '--all')
    git(f.project, 'commit', '--quiet', '-m', 'plugin configuration')
    return git(f.project, 'rev-parse', 'HEAD')
  }
  const explicit = inferParams(f.project, await commit())
  assert.deepEqual(explicit.params.plugins, ['media', 'other-plugin'])
  assert.match(explicit.sources.plugins, /:template.config.ts$/)
  assert.deepEqual(explicit.params['media-providers'], ['workers-ai', 'fal'])

  delete f.config.plugins['other-plugin']
  const implicit = inferParams(f.project, await commit())
  assert.deepEqual(implicit.plugins, ['media'])
  assert.equal(paramsToArgs(implicit.params).includes('--plugins'), false)

  await files(f.project, { 'plugins/other-plugin/plugin.ts': 'unused manifest\n' })
  const pinned = inferParams(f.project, await commit())
  assert.deepEqual(pinned.params.plugins, ['media'])
})

test('rebuilds a project that explicitly disabled all default plugins', async (t) => {
  const f = await fixture(t)
  f.config.app = { ...f.config.app, name: 'acme', url: 'https://acme.example' }
  f.config.ai.video = false
  delete f.config.ai.mediaProviders
  f.config.plugins = { agents: {} }
  const config = JSON.stringify(f.config, null, 2).replace(/^(\s*)"(\w+)":/gm, '$1$2:')
  const createProjectUrl = new URL('../create-project.mjs', import.meta.url).href
  await files(f.template, {
    'template.config.ts': `export default defineTemplateConfig(${config})\n`,
    'plugins/agents/plugin.ts': `export default definePlugin({ id: 'agents', targets: ['cloudflare'] })\n`,
    'scripts/create-project.mjs': `import { fileURLToPath } from 'node:url'
import { createProject } from ${JSON.stringify(createProjectUrl)}
const args = process.argv.slice(2, -1)
const input = {}
for (let i = 0; i < args.length; i += 2) input[args[i].slice(2)] = args[i + 1]
await createProject(input, fileURLToPath(new URL('..', import.meta.url)))
`,
  })
  const target = f.commit('enable agents by default', '2026-11-01T12:00:00Z')
  const project = join(f.root, 'no-plugins')
  const generated = await createProject(
    { name: 'acme', domain: 'acme.example', ai: 'text', plugins: '', output: project },
    f.template,
  )
  assert.deepEqual(generated.options.defaultPlugins, ['agents'])
  await rm(join(project, '.template-base.json'))
  git(project, 'init', '--quiet', '--initial-branch=main')
  git(project, 'add', '--all')
  gitAt('2026-11-01T12:00:00Z', project, 'commit', '--quiet', '-m', 'generated')

  const result = await runInfer(options(f, { project, write: target, threshold: 0 }))
  assert.deepEqual(result.record.params.plugins, [])
  assert.equal(result.candidates[0].score, 0)
})

test('项目域名按结构只取生产段，没有生产段时取顶层；与各环境的先后顺序无关', async (t) => {
  const f = await fixture(t)
  const staging = {
    routes: [{ pattern: 'staging-app.acme.example', custom_domain: true }],
    vars: { APP_URL: 'https://staging-app.acme.example' },
  }
  const production = { routes: [{ pattern: 'acme.example', custom_domain: true }] }
  const cases = {
    'staging 在前': { env: { staging, production } },
    'production 只有 routes，staging 在后且有 APP_URL': { env: { production, staging } },
    '旧项目只有顶层 routes': production,
    '旧项目只有顶层 APP_URL': { vars: { APP_URL: 'https://acme.example' } },
  }
  for (const [name, config] of Object.entries(cases)) {
    await files(f.project, { 'apps/web/wrangler.jsonc': JSON.stringify(config) })
    git(f.project, 'commit', '--quiet', '-am', name)
    const { params: inferred, sources } = inferParams(
      f.project,
      git(f.project, 'rev-parse', 'HEAD'),
    )
    assert.equal(inferred.domain, 'https://acme.example', name)
    assert.match(sources.domain, /:apps\/web\/wrangler\.jsonc$/, name)
  }
})

test('无预发副本：同一时间窗里不认识 --staging 的旧生成器只跳过，注释里提到 staging 不算带预发', async (t) => {
  const legacy = generator.replace(
    'const out =',
    `if (args.includes('--staging')) throw new Error("Unknown option '--staging'")\nconst out =`,
  )
  const noStaging =
    '{"vars":{"APP_URL":"https://acme.example"}}\n// 旧版这里还有 "staging": { … }\n'
  const f = await fixture(t, legacy)
  const supported = `${generator}if (args[args.indexOf('--staging') + 1] === 'off') writeFileSync(join(out, 'apps/web/wrangler.jsonc'), ${JSON.stringify(noStaging)})\n`
  await files(f.template, { 'scripts/create-project.mjs': supported })
  const target = f.commit('support staging option')
  await files(f.project, { 'apps/web/wrangler.jsonc': noStaging })
  git(f.project, 'commit', '--quiet', '-am', 'drop staging')
  const generationCommit = git(f.project, 'rev-parse', 'HEAD')
  assert.equal(inferParams(f.project, generationCommit).params.staging, 'off')
  const logs = []
  const result = await runInfer(
    options(f, { generationCommit, write: target, log: (message) => logs.push(message) }),
  )
  assert.equal(result.record.params.staging, 'off')
  assert.deepEqual(
    result.candidates.map(({ commit, score }) => [commit, score]),
    [[target, 0]],
  )
  assert.ok(logs.includes(`跳过候选 ${f.first}：生成器不支持 --staging`))
})

test('无预发副本：时间窗里只有不认识 --staging 的旧生成器时，按实际跳过的参数报错', async (t) => {
  const legacy = generator.replace(
    'const out =',
    `if (args.includes('--staging')) throw new Error("Unknown option '--staging'")\nconst out =`,
  )
  const f = await fixture(t, legacy)
  await files(f.project, {
    'apps/web/wrangler.jsonc': '{"vars":{"APP_URL":"https://acme.example"}}\n',
  })
  git(f.project, 'commit', '--quiet', '-am', 'drop staging')
  const generationCommit = git(f.project, 'rev-parse', 'HEAD')
  const logs = []
  await assert.rejects(
    runInfer(options(f, { generationCommit, log: (message) => logs.push(message) })),
    (error) => {
      assert.match(error.message, /候选提交均不支持 --staging，/)
      assert.doesNotMatch(error.message, /--plugins/)
      return true
    },
  )
  assert.ok(logs.includes(`跳过候选 ${f.first}：生成器不支持 --staging`))
})

test('infers an explicit plugin selection across commits before plugin support', async (t) => {
  const legacy = generator.replace(
    'const out =',
    `if (args.includes('--plugins')) throw new Error("Unknown option '--plugins'")\nconst out =`,
  )
  const f = await fixture(t, legacy)
  f.config.ai.video = false
  delete f.config.ai.mediaProviders
  f.config.plugins = { example: {} }
  const pluginConfig = {
    'template.config.ts': `export default defineTemplateConfig(${JSON.stringify(f.config, null, 2)})\n`,
  }
  const supported = generator.replace(
    'const out =',
    `if (args[args.indexOf('--plugins') + 1] !== 'example') throw new Error('missing plugin selection')\nconst out =`,
  )
  await files(f.template, { ...pluginConfig, 'scripts/create-project.mjs': supported })
  const target = f.commit('support plugin options')
  await files(f.project, pluginConfig)
  git(f.project, 'commit', '--quiet', '-am', 'update generated configuration')
  const generationCommit = git(f.project, 'rev-parse', 'HEAD')
  const logs = []
  const result = await runInfer(
    options(f, { generationCommit, write: target, log: (message) => logs.push(message) }),
  )
  assert.deepEqual(result.record.params.plugins, ['example'])
  assert.deepEqual(result.record.params['media-providers'], ['fal', 'workers-ai'])
  assert.deepEqual(
    result.candidates.map(({ commit, score }) => [commit, score]),
    [[target, 0]],
  )
  assert.ok(logs.includes(`跳过候选 ${f.first}：生成器不支持 --plugins`))
  assert.match(logs.join('\n'), /plugins=\["example"\].*template.config.ts/)
  assert.deepEqual(inferParams(f.project, generationCommit, ['plugins=']).plugins, [])
})

test('missing parameters require explicit overrides and never use current defaults', async (t) => {
  const f = await fixture(t)
  delete f.config.ai.mediaProviders
  await files(f.project, {
    'template.config.ts': `export default defineTemplateConfig(${JSON.stringify(f.config)})`,
  })
  git(f.project, 'add', '--all')
  git(f.project, 'commit', '--quiet', '--amend', '--no-edit')
  const root = git(f.project, 'rev-parse', 'HEAD')
  assert.throws(() => inferParams(f.project, root), /--param media-providers=/)
  await assert.rejects(
    runInfer(options(f, { template: join(f.root, 'does-not-exist') })),
    /--param media-providers=/,
  )
  const restored = inferParams(f.project, root, ['media-providers=fal,fal'])
  assert.deepEqual(restored.params['media-providers'], ['fal'])
  assert.equal(restored.sources['media-providers'], '--param')
  assert.throws(() => inferParams(f.project, root, ['turnstile=maybe']), /true 或 false/)
})

test('normalizes the generation commit and historical candidates before scoring', async (t) => {
  const f = await fixture(t)
  await files(f.template, { 'app.ts': "export const app = { name: 'acme' }\n" })
  const formatted = f.commit('formatted version')
  await files(f.template, { 'app.ts': 'export const app={name:"acme"};\n' })
  const unformatted = f.commit('unformatted version')
  await files(f.project, { 'app.ts': "export const app= {name: 'acme'};\n" })
  git(f.project, 'add', '--all')
  git(f.project, 'commit', '--quiet', '-m', 'import generated files')
  const generationCommit = git(f.project, 'rev-parse', 'HEAD')
  await files(f.project, { 'app.ts': 'export const app = null\n' })
  git(f.project, 'commit', '--quiet', '-am', 'later project change')

  const { candidates } = await runInfer(options(f, { generationCommit }))
  const scores = new Map(candidates.map(({ commit, score }) => [commit, score]))
  assert.equal(scores.get(formatted), 0)
  assert.equal(scores.get(unformatted), 0)
  assert.equal(await readFile(join(f.project, 'app.ts'), 'utf8'), 'export const app = null\n')
})

test('scores every main first-parent candidate and only writes an explicitly selected eligible SHA', async (t) => {
  const f = await fixture(t)
  git(f.template, 'tag', 'template-v9.0.0')
  const outOfWindow = await files(f.template, { 'app.txt': 'changed version\n' }).then(() =>
    f.commit('changed'),
  )
  git(f.template, 'switch', '--quiet', '-c', 'side')
  await files(f.template, { 'side.txt': 'side change\n' })
  const side = f.commit('side')
  git(f.template, 'switch', '--quiet', 'main')
  const logs = []
  const result = await runInfer(options(f, { log: (message) => logs.push(message) }))
  assert.equal(result.candidates.length, 2)
  assert.equal(result.candidates[0].commit, f.first)
  assert.equal(result.candidates[0].score, 0)
  assert.equal(result.candidates[1].commit, outOfWindow)
  assert.equal(result.candidates[1].score, 2)
  await assert.rejects(runInfer(options(f, { write: outOfWindow, threshold: 1 })), /超过 1/)
  assert.equal(
    (await runInfer(options(f, { since: '2026-10-19', until: '2026-10-19' }))).candidates.length,
    2,
  )
  assert.equal(
    result.candidates.some((candidate) => candidate.commit === side),
    false,
  )
  assert.deepEqual(result.candidates[0].projectOnly, ['project-only.md'])
  assert.match(logs.join('\n'), /分数=0/)
  assert.equal(Date.parse(result.until) - Date.parse(result.since), 6 * 86400000)
  await assert.rejects(runInfer(options(f, { write: side })), /完整 SHA/)
  const written = await runInfer(options(f, { write: f.first }))
  assert.equal(written.status, 'written')
  const record = await readBaseRecord(f.project)
  assert.equal(record.repository, 'https://example.com/templates/base')
  assert.equal(record.version, '0.2.0')
  assert.equal(record.clean, true)
  assert.deepEqual(record.migrations, ['0000_init'])
  assert.equal(git(f.project, 'rev-parse', 'HEAD'), f.initial)
  assert.equal(git(f.project, 'status', '--porcelain'), '?? .template-base.json')
  assert.equal(
    (await readFile(join(f.project, '.template-base.json'), 'utf8')).includes(f.root),
    false,
  )
})

test('ranks by text lines before binary file count and lists binary differences for review', async (t) => {
  const f = await fixture(t)
  const projectBinary = Buffer.from([0, 1])
  const differentBinary = Buffer.from([0, 2])
  await files(f.project, { 'icons/a.bin': projectBinary, 'icons/b.bin': projectBinary })
  git(f.project, 'add', '--all')
  git(f.project, 'commit', '--quiet', '--amend', '--no-edit')
  await files(f.template, { 'icons/a.bin': differentBinary, 'icons/b.bin': projectBinary })
  const oneBinary = f.commit('one binary difference', '2026-10-20T12:00:00Z')
  await files(f.template, { 'icons/b.bin': differentBinary })
  const twoBinary = f.commit('two binary differences', '2026-10-21T12:00:00Z')
  await files(f.template, {
    'icons/a.bin': projectBinary,
    'icons/b.bin': projectBinary,
    'app.txt': 'correct version\nextra text\n',
  })
  const textOnly = f.commit('text difference', '2026-10-22T12:00:00Z')

  const logs = []
  const result = await runInfer(
    options(f, { threshold: 0, write: oneBinary, log: (message) => logs.push(message) }),
  )
  assert.deepEqual(
    result.candidates
      .slice(1)
      .map(({ commit, score, binaryFiles }) => ({ commit, score, binaryFiles })),
    [
      { commit: oneBinary, score: 0, binaryFiles: ['icons/a.bin'] },
      { commit: twoBinary, score: 0, binaryFiles: ['icons/a.bin', 'icons/b.bin'] },
      { commit: textOnly, score: 1, binaryFiles: [] },
    ],
  )
  assert.match(
    logs.map((message) => message.trim()).join('\n'),
    /分数=0 二进制差异=2\n请人工核对[^\n]*\n"icons\/a.bin"\n"icons\/b.bin"/,
  )
  assert.equal(result.record.commit, oneBinary)
})

test('requires an explicit force flag to write a selected candidate above the threshold', async (t) => {
  const f = await fixture(t)
  await files(f.template, { 'app.txt': 'different\n'.repeat(51), 'new.txt': 'new\n' })
  const bad = f.commit('too different')
  const result = await runInfer(options(f))
  assert.equal(result.candidates[1].score, 53)
  await assert.rejects(runInfer(options(f, { write: bad })), /超过 50/)
  await assert.rejects(inferCommand(['--project', f.project, '--force']), /必须与 --write/)
  await assert.rejects(runInfer(options(f, { write: bad.slice(0, 12), force: true })), /完整 SHA/)
  assert.equal(existsSync(join(f.project, '.template-base.json')), false)
  await assert.rejects(
    runInfer(options(f, { since: '2030-01-01', until: '2030-02-01' })),
    /没有 main 候选/,
  )
  await assert.rejects(inferCommand([]), /--project/)
  const output = inferCli(f, '--write', bad, '--force')
  assert.match(output, /警告：候选差异 53 超过 50 行阈值，已使用 --force 写入基准/)
  assert.equal((await readBaseRecord(f.project)).commit, bad)
})

test('date filtering traverses an out-of-window commit to find in-window ancestors', async (t) => {
  const f = await fixture(t)
  await files(f.template, { 'app.txt': 'older clock\n' })
  git(f.template, 'add', '--all')
  gitAt('2026-10-01T12:00:00Z', f.template, 'commit', '--quiet', '-m', 'older clock')
  await files(f.template, { 'app.txt': 'latest\n' })
  git(f.template, 'add', '--all')
  gitAt('2026-10-20T12:00:00Z', f.template, 'commit', '--quiet', '-m', 'latest')
  const result = await runInfer(options(f, { since: '2026-10-16', until: '2026-10-22' }))
  assert.equal(result.candidates.length, 2)
  assert.equal(result.candidates[0].commit, f.first)
  assert.equal(result.candidates[0].score, 0)
  assert.equal(result.candidates[1].title, 'latest')
})

test('a Cloudflare copy without image material gets the generator default namespace', async (t) => {
  const f = await fixture(t)
  await rm(join(f.project, '.github/workflows/selfhost-publish.yml'))
  await files(f.project, { 'PROJECT_SETUP.md': '## Worker Secrets\n' })
  git(f.project, 'add', '--all')
  git(f.project, 'commit', '--quiet', '--amend', '--no-edit')
  const restored = inferParams(f.project, git(f.project, 'rev-parse', 'HEAD'))
  assert.equal(restored.params['image-namespace'], `ghcr.io/configure-owner/${params.name}`)
  assert.equal(restored.sources['image-namespace'], '生成器默认（cloudflare）')
  const override = inferParams(f.project, git(f.project, 'rev-parse', 'HEAD'), [
    'image-namespace=ghcr.io/acme/app',
  ])
  assert.equal(override.params['image-namespace'], 'ghcr.io/acme/app')
})

test('real generator roundtrip recovers Cloudflare and selfhost parameters', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'template-infer-real-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const target of ['cloudflare', 'selfhost']) {
    const project = join(root, target)
    // 新生成的副本不带预发，推断还原为 staging=off
    const expected = { ...params, features: ['blog', 'docs'], staging: 'off', target }
    const args = paramsToArgs(expected)
    const input = Object.fromEntries(
      Array.from({ length: args.length / 2 }, (_, index) => [
        args[index * 2].slice(2),
        args[index * 2 + 1],
      ]),
    )
    const generated = await createProject(
      { ...input, output: project },
      fileURLToPath(new URL('../../', import.meta.url)),
    )
    git(project, 'init', '--quiet', '--initial-branch=main')
    git(project, 'add', '--all')
    git(project, 'commit', '--quiet', '-m', 'generated')
    if (generated.options.manifests.some(({ id }) => id !== 'media')) {
      expected.plugins = generated.options.plugins
    }
    assert.deepEqual(inferParams(project, git(project, 'rev-parse', 'HEAD')).params, expected)
  }
})

test('配置里没有 APP_URL 时从前置的域名推断，跳过占位域名', async (t) => {
  const f = await fixture(t)
  const routes = (...hosts) =>
    `{"env":{"staging":{"routes":[{"pattern":"staging.acme.example"}]},"production":{"routes":${JSON.stringify(hosts.map((pattern) => ({ pattern })))}}}}\n`
  const domain = async (front) => {
    await files(f.project, {
      'apps/web/wrangler.jsonc': '{"env":{"staging":{}}}\n',
      'apps/web/wrangler.front.jsonc': front,
      '.dev.vars.example': 'APP_URL=https://fallback.example\n',
    })
    git(f.project, 'add', '--all')
    git(f.project, 'commit', '--quiet', '--amend', '--no-edit')
    const { params, sources } = inferParams(f.project, git(f.project, 'rev-parse', 'HEAD'))
    return [params.url ?? params.domain, sources.domain.split(':').at(-1)]
  }
  assert.deepEqual(await domain(routes('configure-production-domain.invalid', 'live.example')), [
    'https://live.example',
    'apps/web/wrangler.front.jsonc',
  ])
  // 注释里的地址与其他环境的域名都不算
  assert.deepEqual(
    await domain(
      routes('live.example').replace(
        '"production":{',
        '"production":{ // "pattern": "comment.example"\n',
      ),
    ),
    ['https://live.example', 'apps/web/wrangler.front.jsonc'],
  )
  assert.deepEqual(await domain(routes('configure-production-domain.invalid')), [
    'https://fallback.example',
    '.dev.vars.example',
  ])
})

test('uses setup and example vars only as provenance-marked fallbacks', async (t) => {
  const f = await fixture(t)
  await rm(join(f.project, 'apps/web/wrangler.jsonc'))
  await rm(join(f.project, '.github/workflows'), { recursive: true })
  await files(f.project, {
    'PROJECT_SETUP.md': `# acme selfhost 初始化清单\nOCI namespace：${params['image-namespace']}；替换 owner\n`,
    '.dev.vars.example': 'APP_URL=https://acme.example\nSECRET=\n',
  })
  git(f.project, 'add', '--all')
  git(f.project, 'commit', '--quiet', '--amend', '--no-edit')
  const inferred = inferParams(f.project, git(f.project, 'rev-parse', 'HEAD'))
  assert.equal(inferred.params.target, 'selfhost')
  assert.match(inferred.sources['image-namespace'], /:PROJECT_SETUP.md$/)
  assert.match(inferred.sources.domain, /:.dev.vars.example$/)
})
