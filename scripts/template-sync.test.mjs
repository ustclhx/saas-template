import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { frontWorkerProblems } from './production/check-front-worker.mjs'
import { parseJsonc } from './production/check-wrangler-envs.mjs'
import { normalizeParams, readBaseRecord, serializeBaseRecord } from './template-base.mjs'
import { cloneTemplate, generateAt } from './template-sync/generate.mjs'
import { diffLockPackages } from './template-sync/report.mjs'
import { failureText, PreflightError, runSync } from './template-sync.mjs'

// 同步用例使用自己的生成器桩，通用基准夹具不依赖模板生成器。
const params = normalizeParams({ name: 'acme', url: 'https://acme.example' })
const identity = ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com']

function git(directory, ...args) {
  return execFileSync('git', ['-C', directory, ...identity, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

// 假模板的生成器桩：只接受给定的参数名，按 name 改写 @saas/ 作用域与 Worker 名。
function generatorStub(optionNames) {
  return `import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
const names = ${JSON.stringify(optionNames)}
const { values } = parseArgs({
  options: Object.fromEntries([...names.map((n) => [n, { type: 'string' }]), ['output', { type: 'string' }], ['skip-check', { type: 'boolean' }]]),
})
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const rename = (text) => text.replaceAll('@saas/', '@' + values.name + '/').replaceAll('saas-worker', values.name + '-worker')
function copy(rel) {
  for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
    const path = rel ? rel + '/' + entry.name : entry.name
    if (path === 'setup.txt') continue
    if (entry.isDirectory()) { mkdirSync(join(values.output, path), { recursive: true }); copy(path) }
    else writeFileSync(join(values.output, path), rename(readFileSync(join(root, path), 'utf8')))
  }
}
mkdirSync(values.output, { recursive: true })
copy('')
if (names.includes('plugins')) {
  if (values.plugins === undefined) throw new Error('missing --plugins')
  const plugins = Object.fromEntries(values.plugins.split(',').filter(Boolean).map((id) => [id, {}]))
  writeFileSync(join(values.output, 'template.config.json'), JSON.stringify({ plugins }))
}
writeFileSync(join(values.output, 'PROJECT_SETUP.md'), '# ' + values.name + '\\n' + readFileSync(join(root, 'setup.txt'), 'utf8'))
`
}
const allOptions = Object.keys(params)

const journal = (tags) =>
  `${JSON.stringify(
    {
      version: '7',
      dialect: 'postgresql',
      entries: tags.map((tag, idx) => ({
        idx,
        version: '7',
        when: 1000 + idx,
        tag,
        breakpoints: true,
      })),
    },
    null,
    2,
  )}\n`
const snapshot = (id, prevId) =>
  `${JSON.stringify({ id, prevId, version: '7', dialect: 'postgresql', tables: {} }, null, 2)}\n`

const paragraphs = (first, second = 'Second paragraph stays the same.') =>
  `# Guide\n\n${first}\n\nMiddle line one.\nMiddle line two.\nMiddle line three.\nMiddle line four.\n\n${second}\n`
const wrangler = (extra = '') =>
  `{\n  "name": "saas-worker",\n  "hyperdrive": [\n    { "binding": "HYPERDRIVE", "id": "REPLACE_WITH_HYPERDRIVE_ID" }\n  ],\n  "compatibility_date": "2026-10-01",\n  "observability": { "enabled": true },\n  "limits": { "cpu_ms": 100 },\n  "placement": { "mode": "smart" },\n  "vars": {\n    "APP_URL": "https://example.com"${extra}\n  }\n}\n`

/** Files of the first fake template commit; later commits patch this map. */
function initialFiles() {
  return {
    'scripts/create-project.mjs': generatorStub(allOptions),
    'package.json': '{ "name": "@saas/root", "private": true }\n',
    'packages/db/package.json': '{ "name": "@saas/db" }\n',
    'src/app.ts': "import { core } from '@saas/core'\n\nexport const app = core('v1')\n",
    'docs/guide.md': paragraphs('First paragraph from the template.'),
    'legacy.txt': 'legacy notes\n',
    'wrangler.jsonc': wrangler(),
    'setup.txt': '- [ ] configure hyperdrive\n',
    'pnpm-lock.yaml':
      "lockfileVersion: '9.0'\n\npackages:\n\n  left-pad@1.0.0:\n    resolution: {}\n",
    'packages/db/migrations/0000_init.sql': 'CREATE TABLE "a" (id int);\n',
    'packages/db/migrations/meta/_journal.json': journal(['0000_init']),
    'packages/db/migrations/meta/0000_snapshot.json': snapshot(
      'snap-0',
      '00000000-0000-0000-0000-000000000000',
    ),
  }
}

async function scratch(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function writeFiles(root, files) {
  for (const [path, content] of Object.entries(files)) {
    if (content === null) {
      await rm(join(root, path), { force: true })
      continue
    }
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), content)
  }
}

async function fakeTemplate(t) {
  const dir = await scratch(t, 'template-sync-template-')
  git(dir, 'init', '--quiet', '--initial-branch=main')
  const commit = async (files, message, tag) => {
    await writeFiles(dir, files)
    git(dir, 'add', '--all')
    git(dir, 'commit', '--quiet', '-m', message)
    if (tag) git(dir, 'tag', '-a', tag, '-m', tag)
    return git(dir, 'rev-parse', 'HEAD')
  }
  const first = await commit(initialFiles(), 'initial')
  return { dir, commit, first }
}

async function fakeProject(t, template, commit = template.first, record = {}) {
  const parent = await scratch(t, 'template-sync-project-')
  const dir = join(parent, 'acme')
  const clone = await cloneTemplate(template.dir)
  try {
    await generateAt(clone, commit, record.params ?? params, dir)
  } finally {
    await clone.cleanup()
  }
  await writeFile(
    join(dir, '.template-base.json'),
    serializeBaseRecord({
      schemaVersion: 1,
      repository: 'https://example.com/acme/template',
      commit,
      version: null,
      clean: true,
      params,
      migrations: ['0000_init'],
      ...record,
    }),
  )
  git(dir, 'init', '--quiet', '--initial-branch=main')
  // 同步工具用项目自身的 Git 身份提交；CI runner 没有全局身份。
  git(dir, 'config', 'user.name', 'fixture')
  git(dir, 'config', 'user.email', 'fixture@example.com')
  git(dir, 'add', '--all')
  git(dir, 'commit', '--quiet', '-m', 'generated')
  const change = async (files, message) => {
    await writeFiles(dir, files)
    git(dir, 'add', '--all')
    git(dir, 'commit', '--quiet', '-m', message)
  }
  return { dir, change }
}

/** Stub for pnpm: records calls, fakes drizzle-kit output and can fail chosen commands. */
function stubRunner({
  fail = [],
  generatedSnapshot = null,
  lockAfterInstall = null,
  drizzleFailure = null,
} = {}) {
  const calls = []
  let generated = 0
  const runner = (command, args, { cwd }) => {
    const label = [command, ...args].join(' ')
    calls.push(label)
    if (args.includes('drizzle-kit')) {
      if (drizzleFailure) return { status: 1, output: drizzleFailure }
      // 第一次 generate 模拟合并后 schema 产生的新 snapshot，之后模拟「无变化」。
      const config = readFileSync(args[args.indexOf('--config') + 1], 'utf8')
      const out = resolve(cwd, 'packages/db', JSON.parse(config.match(/out: ("[^"]*")/)[1]))
      if (generatedSnapshot && generated++ === 0) {
        writeFileSync(join(out, 'meta/9999_snapshot.json'), JSON.stringify(generatedSnapshot))
        return { status: 0, output: '[✓] Your SQL migration file' }
      }
      return { status: 0, output: 'No schema changes, nothing to migrate' }
    }
    if (lockAfterInstall && label === 'pnpm install --no-frozen-lockfile') {
      writeFileSync(join(cwd, 'pnpm-lock.yaml'), lockAfterInstall)
    }
    const failing = fail.includes(label)
    return { status: failing ? 1 : 0, output: failing ? `${label} failed` : 'ok' }
  }
  return { runner, calls }
}

const quiet = () => {}

async function branches(dir) {
  return git(dir, 'branch', '--format=%(refname:short)').split('\n').sort()
}

test('preflight refuses a missing baseline and points to infer-base without creating a branch', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template)
  await template.commit({ 'src/app.ts': "export const app = 'v2'\n" }, 'change')
  await rm(join(project.dir, '.template-base.json'))
  git(project.dir, 'commit', '--quiet', '-am', 'drop record')
  const head = git(project.dir, 'rev-parse', 'HEAD')
  await assert.rejects(
    runSync({ project: project.dir, template: template.dir, log: quiet }),
    (error) => error instanceof PreflightError && /infer-base/.test(error.message),
  )
  assert.deepEqual(await branches(project.dir), ['main'])
  assert.equal(git(project.dir, 'rev-parse', 'HEAD'), head)
})

test('preflight refuses an unclean baseline record', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template, template.first, { clean: false })
  await template.commit({ 'src/app.ts': "export const app = 'v2'\n" }, 'change')
  await assert.rejects(
    runSync({ project: project.dir, template: template.dir, log: quiet }),
    (error) => error instanceof PreflightError && /clean=false/.test(error.message),
  )
  assert.deepEqual(await branches(project.dir), ['main'])
})

test('preflight refuses a dirty working tree and keeps the uncommitted change', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template)
  await template.commit({ 'src/app.ts': "export const app = 'v2'\n" }, 'change')
  await writeFile(join(project.dir, 'notes.txt'), 'draft\n')
  await assert.rejects(
    runSync({ project: project.dir, template: template.dir, log: quiet }),
    (error) => error instanceof PreflightError && /未提交/.test(error.message),
  )
  assert.deepEqual(await branches(project.dir), ['main'])
  assert.equal(await readFile(join(project.dir, 'notes.txt'), 'utf8'), 'draft\n')
})

test('--branch refuses an invalid name or an unrelated current branch during preflight', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template)
  await template.commit({ 'src/app.ts': "export const app = 'v2'\n" }, 'change')
  const options = { project: project.dir, template: template.dir, log: quiet }
  await assert.rejects(
    runSync({ ...options, branch: 'invalid branch' }),
    (error) =>
      error instanceof PreflightError && /--branch 必须是有效的 Git 分支名/.test(error.message),
  )
  await assert.rejects(
    runSync({ ...options, branch: 'main' }),
    (error) => error instanceof PreflightError && /没有匹配的同步记录/.test(error.message),
  )
  assert.deepEqual(await branches(project.dir), ['main'])
  assert.equal(git(project.dir, 'status', '--porcelain'), '')
  assert.equal((await readBaseRecord(project.dir)).commit, template.first)
})

test('--branch advances a completed sync on the same branch and leaves main untouched', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template)
  const main = git(project.dir, 'rev-parse', 'main')
  const first = await template.commit(
    { 'first.txt': 'first update\n' },
    'sync one',
    'template-v0.9.0',
  )
  const next = await template.commit({ 'next.txt': 'next update\n' }, 'sync two', 'template-v0.9.1')
  const last = await template.commit(
    { 'last.txt': 'last update\n' },
    'sync three',
    'template-v0.9.2',
  )
  const options = {
    project: project.dir,
    template: template.dir,
    runner: stubRunner().runner,
    log: quiet,
  }
  const synced = await runSync({ ...options, to: first })
  assert.equal(synced.status, 'synced')
  const branch = synced.branch
  // 旧工具只给自定义同步分支记录区间，默认分支可以从名称与提交历史还原。
  git(project.dir, 'config', '--local', '--unset', `branch.${branch}.template-sync`)
  const advanced = await runSync({ ...options, branch, to: next })
  assert.equal(advanced.status, 'synced')
  assert.equal(advanced.report.base.commit, first)
  assert.equal(advanced.report.resumed, false)
  assert.equal(await readFile(join(project.dir, 'next.txt'), 'utf8'), 'next update\n')
  const failed = await runSync({
    ...options,
    branch,
    to: last,
    runner: stubRunner({ fail: ['pnpm build'] }).runner,
  })
  assert.equal(failed.status, 'failed')
  // 失败步骤的完整输出写在报告旁，报告里给出路径
  const build = failed.report.checks.find((check) => check.command === 'pnpm build')
  const logPath = build.detail.match(/完整输出：(\S+\.log)/)?.[1]
  assert.ok(logPath, build.detail)
  assert.equal(await readFile(logPath, 'utf8'), 'pnpm build failed')
  assert.match(await readFile(failed.reportPath, 'utf8'), /完整输出：/)
  // 迁移验证（进程内步骤）失败时同样保留完整的多行输出
  const drizzleFailed = await runSync({
    ...options,
    branch,
    to: last,
    runner: stubRunner({
      drizzleFailure: 'Error: schema load failed\n  at packages/db/src/schema.ts:1',
    }).runner,
  })
  assert.equal(drizzleFailed.status, 'failed')
  const generate = drizzleFailed.report.checks.find(
    (check) => check.command === 'drizzle-kit generate' && check.status === 'fail',
  )
  const generateLog = generate.detail.match(/完整输出：(\S+\.log)/)?.[1]
  assert.ok(generateLog, generate.detail)
  assert.equal(
    await readFile(generateLog, 'utf8'),
    'Error: schema load failed\n  at packages/db/src/schema.ts:1',
  )
  const resumed = await runSync({ ...options, branch, to: last })
  assert.equal(resumed.status, 'synced')
  assert.equal(resumed.report.resumed, true)
  assert.equal((await readBaseRecord(project.dir)).commit, last)
  assert.equal(git(project.dir, 'rev-parse', 'main'), main)
  assert.deepEqual(await branches(project.dir), ['main', branch])
})

test('failureText keeps database diagnostics wrapped in the cause chain', () => {
  // Drizzle 把数据库错误包在外层错误的 cause 里
  const database = Object.assign(new Error('relation "plan" already exists'), {
    code: '42P07',
    detail: 'Key (name)=(plan) already exists.',
    hint: 'drop the table first',
  })
  const wrapped = new Error('Failed query: create table "plan"', { cause: database })
  const text = failureText(wrapped)
  assert.match(text, /Failed query: create table "plan"/)
  assert.match(text, /Caused by:/)
  assert.match(text, /relation "plan" already exists/)
  assert.match(text, /code: 42P07/)
  assert.match(text, /detail: Key \(name\)=\(plan\) already exists\./)
  assert.match(text, /hint: drop the table first/)
})

test('--branch checks commits outside main and accepts a sync tip already merged into main', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template)
  git(project.dir, 'switch', '--quiet', '--create', 'unrelated')
  await project.change({ 'local.txt': 'feature content\n' }, 'unrelated change')
  const first = await template.commit(
    { 'first.txt': 'first update\n' },
    'sync one',
    'template-v0.9.0',
  )
  const next = await template.commit({ 'next.txt': 'next update\n' }, 'sync two', 'template-v0.9.1')
  const options = {
    project: project.dir,
    template: template.dir,
    branch: 'upgrade/template',
    runner: stubRunner().runner,
    log: quiet,
  }
  assert.equal((await runSync({ ...options, to: first })).status, 'synced')
  const head = git(project.dir, 'rev-parse', 'HEAD')
  await assert.rejects(
    runSync({ ...options, to: next }),
    (error) => error instanceof PreflightError && /含有不属于模板同步的提交/.test(error.message),
  )
  assert.equal(git(project.dir, 'rev-parse', 'HEAD'), head)
  assert.equal(git(project.dir, 'status', '--porcelain'), '')
  assert.equal((await readBaseRecord(project.dir)).commit, first)

  git(project.dir, 'switch', '--quiet', 'main')
  git(project.dir, 'merge', '--quiet', '--ff-only', options.branch)
  git(project.dir, 'switch', '--quiet', options.branch)
  assert.equal((await runSync({ ...options, to: next })).status, 'synced')
  assert.equal(git(project.dir, 'rev-parse', 'main'), head)

  const last = await template.commit(
    { 'last.txt': 'last update\n' },
    'sync three',
    'template-v0.9.2',
  )
  await project.change({ 'tip.txt': 'unrelated tip\n' }, 'unrelated tip')
  await assert.rejects(
    runSync({ ...options, to: last }),
    (error) => error instanceof PreflightError && /含有不属于模板同步的提交/.test(error.message),
  )
})

test('--branch uses origin/main as a baseline when the local main is stale or missing', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template)
  git(project.dir, 'switch', '--quiet', '--create', 'merged-remotely')
  await project.change({ 'local.txt': 'project content\n' }, 'project change')
  const first = await template.commit({ 'first.txt': 'one\n' }, 'sync one', 'template-v0.9.0')
  const next = await template.commit({ 'next.txt': 'two\n' }, 'sync two', 'template-v0.9.1')
  const last = await template.commit({ 'last.txt': 'three\n' }, 'sync three', 'template-v0.9.2')
  const options = {
    project: project.dir,
    template: template.dir,
    branch: 'upgrade/template',
    runner: stubRunner().runner,
    log: quiet,
  }
  assert.equal((await runSync({ ...options, to: first })).status, 'synced')
  const head = git(project.dir, 'rev-parse', 'HEAD')
  git(project.dir, 'update-ref', 'refs/remotes/origin/main', head)
  assert.equal((await runSync({ ...options, to: next })).status, 'synced')
  git(project.dir, 'branch', '--move', 'main', 'stale-main')
  assert.equal((await runSync({ ...options, to: last })).status, 'synced')
  assert.equal(git(project.dir, 'rev-parse', 'refs/remotes/origin/main'), head)
})

test('--branch refuses the completed target and older targets without changing the branch', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template)
  const target = await template.commit(
    { 'first.txt': 'first update\n' },
    'sync one',
    'template-v0.9.0',
  )
  const options = {
    project: project.dir,
    template: template.dir,
    branch: 'upgrade/template',
    runner: stubRunner().runner,
    log: quiet,
  }
  assert.equal((await runSync({ ...options, to: target })).status, 'synced')
  const head = git(project.dir, 'rev-parse', 'HEAD')
  for (const to of [target, template.first]) {
    await assert.rejects(
      runSync({ ...options, to }),
      (error) =>
        error instanceof PreflightError && /目标必须晚于已同步的模板基准/.test(error.message),
    )
  }
  assert.equal(git(project.dir, 'rev-parse', 'HEAD'), head)
  assert.equal(git(project.dir, 'status', '--porcelain'), '')
  assert.equal((await readBaseRecord(project.dir)).commit, target)
})

test('already up to date reports no update and leaves the project untouched', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template)
  const messages = []
  const result = await runSync({
    project: project.dir,
    template: template.dir,
    log: (message) => messages.push(message),
  })
  assert.equal(result.status, 'up-to-date')
  assert.match(messages.join('\n'), /已是最新/)
  assert.deepEqual(await branches(project.dir), ['main'])
  assert.equal(git(project.dir, 'status', '--porcelain'), '')
})

test('sync uses the local HEAD of a partial clone and fetches a missing baseline blob from its origin', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template)
  await template.commit({ 'src/app.ts': 'export const app = "remote"\n' }, 'remote change')
  const parent = await scratch(t, 'template-sync-partial-')
  const origin = join(parent, 'origin.git')
  const partial = join(parent, 'partial clone')
  git(parent, 'clone', '--quiet', '--bare', template.dir, origin)
  git(origin, 'config', 'uploadpack.allowFilter', 'true')
  git(parent, 'clone', '--quiet', '--filter=blob:none', pathToFileURL(origin).href, partial)
  await writeFiles(partial, { 'src/app.ts': 'export const app = "local"\n' })
  git(partial, 'commit', '--quiet', '-am', 'local-only change')
  const target = git(partial, 'rev-parse', 'HEAD')
  const baseBlob = git(template.dir, 'rev-parse', `${template.first}:src/app.ts`)
  const availableObjects = () => git(partial, 'rev-list', '--objects', '--all', '--missing=print')
  assert.ok(availableObjects().split('\n').includes(`?${baseBlob}`))

  const messages = []
  const result = await runSync({
    project: project.dir,
    template: partial,
    to: 'HEAD',
    runner: stubRunner().runner,
    log: (message) => messages.push(message),
  })
  assert.equal(result.status, 'synced')
  assert.equal(result.report.target.commit, target)
  assert.equal(
    await readFile(join(project.dir, 'src/app.ts'), 'utf8'),
    'export const app = "local"\n',
  )
  assert.match(messages.join('\n'), /通过其 origin 按需获取缺失对象/)
  assert.ok(availableObjects().split('\n').includes(`?${baseBlob}`))
})

test('a partial clone with a relative origin requests an explicit template URL', async (t) => {
  const template = await fakeTemplate(t)
  git(template.dir, 'remote', 'add', 'origin', '../origin.git')
  git(template.dir, 'config', 'remote.origin.promisor', 'true')
  await assert.rejects(cloneTemplate(template.dir), /部分克隆.*--template 指定原远端仓库 URL/)
})

test('a generator that rejects a recorded parameter stops with the parameter and commit', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template)
  const target = await template.commit(
    {
      'scripts/create-project.mjs': generatorStub(
        allOptions.filter((name) => name !== 'multi-tenant'),
      ),
    },
    'drop option',
  )
  await assert.rejects(
    runSync({ project: project.dir, template: template.dir, log: quiet }),
    (error) =>
      error instanceof PreflightError &&
      error.message.includes('--multi-tenant') &&
      error.message.includes(target),
  )
  assert.deepEqual(await branches(project.dir), ['main'])
})

// 带 staging 参数的新生成器桩：只有 --staging on 才复制 staging/ 下的文件（模拟新项目不带预发）。
const stagingAwareStub = () =>
  generatorStub([...allOptions, 'staging']).replace(
    "if (path === 'setup.txt') continue",
    "if (path === 'setup.txt' || (values.staging !== 'on' && path.startsWith('staging'))) continue",
  )

test('没有 staging 键的老项目同步到新生成器后预发文件保留并照常更新', async (t) => {
  const template = await fakeTemplate(t)
  const base = await template.commit({ 'staging/deploy.yml': 'deploy: v1\n' }, 'old staging')
  const project = await fakeProject(t, template, base)
  const target = await template.commit(
    { 'scripts/create-project.mjs': stagingAwareStub(), 'staging/deploy.yml': 'deploy: v2\n' },
    'generator learns --staging',
  )
  const { runner } = stubRunner()
  const result = await runSync({ project: project.dir, template: template.dir, runner, log: quiet })
  assert.equal(result.status, 'synced')
  assert.deepEqual(result.report.conflicts, [])
  assert.equal(await readFile(join(project.dir, 'staging/deploy.yml'), 'utf8'), 'deploy: v2\n')
  const updated = await readBaseRecord(project.dir)
  assert.equal(updated.commit, target)
  assert.equal(Object.hasOwn(updated.params, 'staging'), false)
})

test('staging=off 的项目同步时不引入预发文件', async (t) => {
  const template = await fakeTemplate(t)
  const base = await template.commit(
    { 'scripts/create-project.mjs': stagingAwareStub(), 'staging/deploy.yml': 'deploy: v1\n' },
    'new generator',
  )
  const recorded = { ...params, staging: 'off' }
  const project = await fakeProject(t, template, base, { params: recorded })
  assert.equal(existsSync(join(project.dir, 'staging/deploy.yml')), false)
  await template.commit({ 'staging/deploy.yml': 'deploy: v2\n' }, 'update staging')
  const { runner } = stubRunner()
  const result = await runSync({ project: project.dir, template: template.dir, runner, log: quiet })
  assert.equal(result.status, 'synced')
  assert.deepEqual(result.report.conflicts, [])
  assert.equal(existsSync(join(project.dir, 'staging/deploy.yml')), false)
  assert.equal((await readBaseRecord(project.dir)).params.staging, 'off')
})

test('sync replays plugin selection and merges disabled plugin source as ordinary files', async (t) => {
  const template = await fakeTemplate(t)
  const source = 'plugins/example/src/index.ts'
  const base = await template.commit(
    {
      'scripts/create-project.mjs': generatorStub([...allOptions, 'plugins']),
      [source]: "export const example = 'v1'\n",
    },
    'add optional plugins',
  )
  const recorded = { ...params, plugins: ['other'] }
  const project = await fakeProject(t, template, base, { params: recorded })
  assert.equal(await readFile(join(project.dir, source), 'utf8'), "export const example = 'v1'\n")
  const target = await template.commit(
    { [source]: "export const example = 'v2'\n" },
    'update plugin',
  )
  const { runner } = stubRunner()
  const result = await runSync({ project: project.dir, template: template.dir, runner, log: quiet })
  assert.equal(result.status, 'synced')
  assert.deepEqual(result.report.conflicts, [])
  assert.equal(await readFile(join(project.dir, source), 'utf8'), "export const example = 'v2'\n")
  assert.deepEqual(JSON.parse(await readFile(join(project.dir, 'template.config.json'), 'utf8')), {
    plugins: { other: {} },
  })
  const updated = await readBaseRecord(project.dir)
  assert.equal(updated.commit, target)
  assert.deepEqual(updated.params.plugins, recorded.plugins)
})

test('clean sync applies renamed changes, keeps project values, ports migrations and updates the baseline', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template)
  await project.change(
    {
      'wrangler.jsonc': wrangler()
        .replace('REPLACE_WITH_HYPERDRIVE_ID', 'real-hyperdrive-id-123')
        .replace('{\n', '{\n  "account_id": "project-own-account",\n'),
      'packages/db/migrations/0001_own.sql': 'CREATE TABLE "own" (id int);\n',
      'packages/db/migrations/meta/_journal.json': journal(['0000_init', '0001_own']).replace(
        '"when": 1001',
        '"when": 5000',
      ),
      'packages/db/migrations/meta/0001_snapshot.json': snapshot('snap-own', 'snap-0'),
    },
    'project: real id and own migration',
  )
  const mainHead = git(project.dir, 'rev-parse', 'HEAD')
  const target = await template.commit(
    {
      'src/feature.ts':
        "import { core } from '@saas/core'\nexport const feature = core('saas-worker')\n",
      // 改动紧邻项目填写的 ID（在上下文范围内），只能经三方合并应用。
      'wrangler.jsonc': wrangler(',\n    "NEW_BINDING": "on"').replace('2026-10-01', '2026-10-20'),
      'package.json':
        '{ "name": "@saas/root", "private": true, "dependencies": { "left-pad": "^1.1.0" } }\n',
      'setup.txt': '- [ ] configure hyperdrive\n- [ ] configure queues\n',
      'packages/db/migrations/0001_feature.sql': 'CREATE TABLE "feature" (id int);\n',
      'packages/db/migrations/meta/_journal.json': journal(['0000_init', '0001_feature']),
      'packages/db/migrations/meta/0001_snapshot.json': snapshot('tpl-1', 'snap-0'),
    },
    'feature',
    'template-v0.2.0',
  )
  const { runner, calls } = stubRunner({
    generatedSnapshot: { id: 'generated', prevId: 'whatever', tables: { feature: {} } },
    lockAfterInstall:
      "lockfileVersion: '9.0'\n\npackages:\n\n  left-pad@1.1.0:\n    resolution: {}\n",
  })
  const result = await runSync({ project: project.dir, template: template.dir, runner, log: quiet })
  assert.equal(result.status, 'synced')
  assert.equal(result.branch, `template-sync/${target.slice(0, 12)}`)
  assert.equal(git(project.dir, 'rev-parse', 'main'), mainHead)
  assert.equal(git(project.dir, 'status', '--porcelain'), '')

  const feature = await readFile(join(project.dir, 'src/feature.ts'), 'utf8')
  assert.match(feature, /@acme\/core/)
  assert.match(feature, /acme-worker/)
  const config = await readFile(join(project.dir, 'wrangler.jsonc'), 'utf8')
  assert.match(config, /real-hyperdrive-id-123/)
  assert.match(config, /project-own-account/)
  assert.match(config, /NEW_BINDING/)
  assert.match(config, /2026-10-20/)
  assert.equal(
    await readFile(join(project.dir, 'PROJECT_SETUP.md'), 'utf8'),
    '# acme\n- [ ] configure hyperdrive\n',
  )
  assert.match(result.report.setupDiff, /\+- \[ \] configure queues/)
  assert.deepEqual(result.report.lockChanges, [
    { name: 'left-pad', before: ['1.0.0'], after: ['1.1.0'] },
  ])

  const projectJournal = JSON.parse(
    await readFile(join(project.dir, 'packages/db/migrations/meta/_journal.json'), 'utf8'),
  )
  assert.deepEqual(
    projectJournal.entries.map((entry) => [entry.idx, entry.tag, entry.when]),
    [
      [0, '0000_init', 1000],
      [1, '0001_own', 5000],
      [2, '0002_tpl_feature', 5001],
    ],
  )
  assert.equal(
    await readFile(join(project.dir, 'packages/db/migrations/0002_tpl_feature.sql'), 'utf8'),
    'CREATE TABLE "feature" (id int);\n',
  )
  const finalSnapshot = JSON.parse(
    await readFile(join(project.dir, 'packages/db/migrations/meta/0002_snapshot.json'), 'utf8'),
  )
  assert.deepEqual(finalSnapshot.tables, { feature: {} })
  assert.equal(finalSnapshot.prevId, 'snap-own')
  assert.notEqual(finalSnapshot.id, 'generated')

  const record = await readBaseRecord(project.dir)
  assert.equal(record.commit, target)
  assert.equal(record.version, '0.2.0')
  assert.deepEqual(record.migrations, ['0000_init', '0001_feature'])
  assert.deepEqual(git(project.dir, 'log', '--format=%s', 'main..HEAD').split('\n'), [
    `chore(template-sync): 更新模板基准到 ${target.slice(0, 12)}`,
    `chore(template-sync): 采纳模板 ${template.first.slice(0, 12)}..${target.slice(0, 12)}`,
  ])
  assert.deepEqual(
    calls.filter((call) => !call.includes('drizzle-kit')),
    [
      'pnpm install --no-frozen-lockfile',
      'pnpm install --frozen-lockfile',
      'pnpm exec biome format --write packages/db/migrations/meta',
      'pnpm dedupe --check',
      'pnpm typecheck',
      'pnpm test',
      'pnpm build',
    ],
  )
  assert.equal(calls.filter((call) => call.includes('drizzle-kit generate')).length, 2)
  assert.ok(result.reportPath.startsWith(git(project.dir, 'rev-parse', '--absolute-git-dir')))
  const report = await readFile(result.reportPath, 'utf8')
  assert.match(report, /`0001_feature` → `0002_tpl_feature`/)
  assert.match(report, /类型检查：通过/)

  // 再次同步：只移植新增的模板迁移，已登记的不重复追加。
  git(project.dir, 'switch', '--quiet', 'main')
  git(project.dir, 'merge', '--quiet', '--ff-only', result.branch)
  const next = await template.commit(
    {
      'packages/db/migrations/0002_more.sql': 'CREATE TABLE "more" (id int);\n',
      'packages/db/migrations/meta/_journal.json': journal([
        '0000_init',
        '0001_feature',
        '0002_more',
      ]),
    },
    'more',
  )
  const again = await runSync({
    project: project.dir,
    template: template.dir,
    to: 'HEAD',
    runner: stubRunner().runner,
    log: quiet,
  })
  assert.equal(again.status, 'synced')
  assert.deepEqual(
    again.report.ported.map((item) => [item.source, item.tag]),
    [['0002_more', '0003_tpl_more']],
  )
  const after = await readBaseRecord(project.dir)
  assert.equal(after.commit, next)
  assert.equal(after.version, null)
  assert.deepEqual(after.migrations, ['0000_init', '0001_feature', '0002_more'])
  assert.match(await readFile(again.reportPath, 'utf8'), /目标未发布/)
})

test('sync delivers project-owned extensions once and skips later template changes to those paths', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template)
  const registration = 'apps/web/src/features/share-cards/share-cards.project.ts'
  const theme = 'apps/web/src/features/share-cards/share-cards.theme.ts'
  const fonts = 'apps/web/src/features/share-cards/share-cards.fonts.ts'
  const sites = 'apps/web/src/features/share-cards/share-cards.sites.ts'
  const tools = 'apps/web/src/features/ai/message-parts.project.tsx'
  const estimate = 'apps/web/src/features/ai/chat-composer.project.tsx'
  const html = 'apps/web/src/features/theme/html-attributes.ts'
  const webFonts = 'apps/web/src/features/theme/fonts.project.ts'
  const seoPages = 'apps/web/src/features/seo/pages.project.ts'
  const settings = 'packages/db/src/settings.project.ts'
  const featureModels = 'packages/ai/src/feature-models.project.ts'
  const initialSettings = 'export const projectSettings = {}\n'
  const initialFeatureModels = 'export const featureModels = {}\n'
  const customSettings = "export const projectSettings = { 'reports.enabled': true }\n"
  const customFeatureModels = "export const featureModels = { reports: { kind: 'text' } }\n"
  // 应用区导航、项目闸门与根兜底页：与发版检查的 projectOwnedFiles 一致
  const owned = [
    'apps/web/src/features/app-shell/nav.project.ts',
    'apps/web/src/front/project.ts',
    'apps/web/src/front/config.project.ts',
    'apps/web/src/features/app-shell/root-fallbacks.project.tsx',
    'packages/shared/src/token-params.project.ts',
    'apps/web/src/features/marketing/pricing-kind.project.ts',
    'apps/web/src/features/marketing/pricing-preview.project.ts',
    'apps/web/src/features/auth/auth-pages.project.ts',
    'apps/web/scripts/geo-facts.project.mjs',
    'apps/web/scripts/vite-plugins.project.ts',
    'apps/web/src/features/seo/private-paths.project.ts',
  ]
  const ownedFiles = (content) => Object.fromEntries(owned.map((path) => [path, content]))
  await template.commit(
    {
      [registration]: 'export const registration = 1\n',
      [theme]: 'export const theme = 1\n',
      [fonts]: 'export const fonts = 1\n',
      [sites]: 'export const sites = 1\n',
      [tools]: 'export const tools = 1\n',
      [estimate]: 'export const estimate = 1\n',
      [html]: 'export const attributes = {}\n',
      [webFonts]: "import type { FontPreload } from '@old-scope/ui/fonts'\n",
      [seoPages]: 'export const projectPages = () => []\n',
      [settings]: initialSettings,
      [featureModels]: initialFeatureModels,
      ...ownedFiles('// template v1\n'),
    },
    'share card extensions',
    'template-v0.2.0',
  )
  const { runner } = stubRunner()
  const first = await runSync({ project: project.dir, template: template.dir, runner, log: quiet })
  assert.equal(first.status, 'synced')
  assert.equal(
    await readFile(join(project.dir, registration), 'utf8'),
    'export const registration = 1\n',
  )
  assert.ok(first.report.applied.includes(html))
  assert.ok(first.report.applied.includes(webFonts))
  assert.ok(first.report.applied.includes(seoPages))
  assert.equal(await readFile(join(project.dir, settings), 'utf8'), initialSettings)
  assert.equal(await readFile(join(project.dir, featureModels), 'utf8'), initialFeatureModels)
  for (const path of owned) assert.ok(first.report.applied.includes(path), path)
  git(project.dir, 'switch', '--quiet', 'main')
  git(project.dir, 'merge', '--quiet', '--ff-only', first.branch)
  await project.change({
    [registration]: '// project registrations\n',
    [theme]: '// project brand\n',
    [fonts]: '// project fonts\n',
    [sites]: '// project sites\n',
    [tools]: '// project tools\n',
    [estimate]: '// project estimate\n',
    [html]: "export const attributes = { 'data-site': 'acme' }\n",
    [webFonts]: "export const preloads = ['project.woff2']\n",
    [seoPages]: "export const projectPages = () => [{ path: '/tarot' }]\n",
    [settings]: customSettings,
    [featureModels]: customFeatureModels,
    ...ownedFiles('// project version\n'),
  })
  await template.commit(
    {
      [registration]: 'export const registration = 2\n',
      [theme]: null,
      [fonts]: 'export const fonts = 2\n',
      [sites]: 'export const sites = 2\n',
      [tools]: 'export const tools = 2\n',
      [estimate]: 'export const estimate = 2\n',
      [html]: "export const attributes = { 'data-site': 'template' }\n",
      [webFonts]: "import type { FontPreload } from '@saas/ui/fonts'\n",
      [seoPages]: 'export const projectPages = () => [] // template v2\n',
      [settings]: 'export const projectSettings = {} // template v2\n',
      [featureModels]: 'export const featureModels = {} // template v2\n',
      ...ownedFiles('// template v2\n'),
    },
    'template extension changes',
    'template-v0.3.0',
  )
  const second = await runSync({ project: project.dir, template: template.dir, runner, log: quiet })
  assert.equal(second.status, 'synced')
  assert.equal(
    await readFile(join(project.dir, registration), 'utf8'),
    '// project registrations\n',
  )
  assert.equal(await readFile(join(project.dir, theme), 'utf8'), '// project brand\n')
  assert.equal(await readFile(join(project.dir, fonts), 'utf8'), '// project fonts\n')
  assert.equal(await readFile(join(project.dir, sites), 'utf8'), '// project sites\n')
  assert.equal(await readFile(join(project.dir, tools), 'utf8'), '// project tools\n')
  assert.equal(await readFile(join(project.dir, estimate), 'utf8'), '// project estimate\n')
  assert.equal(
    await readFile(join(project.dir, html), 'utf8'),
    "export const attributes = { 'data-site': 'acme' }\n",
  )
  assert.equal(
    await readFile(join(project.dir, webFonts), 'utf8'),
    "export const preloads = ['project.woff2']\n",
  )
  assert.equal(
    await readFile(join(project.dir, seoPages), 'utf8'),
    "export const projectPages = () => [{ path: '/tarot' }]\n",
  )
  assert.equal(await readFile(join(project.dir, settings), 'utf8'), customSettings)
  assert.equal(await readFile(join(project.dir, featureModels), 'utf8'), customFeatureModels)
  for (const path of owned)
    assert.equal(await readFile(join(project.dir, path), 'utf8'), '// project version\n', path)
})

const MAIN = 'apps/web/wrangler.jsonc'
const FRONT = 'apps/web/wrangler.front.jsonc'
const LIMITER = 'apps/web/wrangler.limiter.jsonc'
const OLD_GATE = 'apps/web/src/server/project-gate.ts'
const NEW_GATE = 'apps/web/src/front/project.ts'
const JOBS = 'apps/jobs/wrangler.jsonc'
/** `production` 与 `staging` 为该环境里的配置行；不给 staging 就没有这个环境。`counter` 带上限流计数绑定 */
const webConfig = (production, { staging, extra = '', counter = false } = {}) => {
  const binding = (suffix) =>
    counter
      ? `"durable_objects": { "bindings": [{ "name": "RATE_LIMITER", "class_name": "RateLimitCounter", "script_name": "saas-worker-limiter${suffix}" }] },\n`
      : ''
  const section = (name, lines) =>
    `    "${name}": {\n      "name": "saas-worker-${name}",\n${lines.map((line) => `      ${line}\n`).join('')}      "ai": { "binding": "AI" },\n      "assets": { "binding": "ASSETS" },\n${counter ? '      ' : ''}${binding(`-${name}`)}      "images": { "binding": "IMAGES" },\n      "vars": { "APP_URL": "https://${name}.example"${extra} }\n    }`
  const sections = [
    ...(staging ? [section('staging', staging)] : []),
    section('production', production),
  ]
  return `{\n  "name": "saas-worker",\n  "assets": { "binding": "ASSETS" },\n${counter ? '  ' : ''}${binding('')}  "env": {\n${sections.join(',\n')}\n  }\n}\n`
}
const CLOSED = [
  '"workers_dev": false,',
  '"preview_urls": false,',
  '"placement": { "mode": "off" },',
]
const domains = (host) => `"routes": [{ "pattern": "${host}", "custom_domain": true }],`
const TOKENS = 'packages/shared/src/token-params.project.ts'
const PLACEHOLDER = domains('configure-production-domain.invalid')
const frontConfig = ({ compatibility = '2026-10-01', staging = false } = {}) => {
  const section = (name) =>
    `    "${name}": {\n      "name": "saas-worker-front-${name}",\n      "workers_dev": false,\n      ${domains(`configure-${name}-domain.invalid`)}\n      "services": [{ "binding": "MAIN", "service": "saas-worker-${name}" }],\n      "version_metadata": { "binding": "CF_VERSION_METADATA" }\n    }`
  const names = staging ? ['staging', 'production'] : ['production']
  return `{\n  "name": "saas-worker-front",\n  "compatibility_date": "${compatibility}",\n  "assets": { "binding": "ASSETS" },\n  "services": [{ "binding": "MAIN", "service": "saas-worker" }],\n  "version_metadata": { "binding": "CF_VERSION_METADATA" },\n  "env": {\n${names.map(section).join(',\n')}\n  }\n}\n`
}
const limiterConfig = (staging) =>
  JSON.stringify({
    name: 'saas-worker-limiter',
    workers_dev: false,
    preview_urls: false,
    env: Object.fromEntries(
      [...(staging ? ['staging'] : []), 'production'].map((env) => [
        env,
        { name: `saas-worker-limiter-${env}` },
      ]),
    ),
  })
const oldGate =
  'export const staticFirst = false\nexport const gateProjectRequest = () => undefined\n'

/** 模板从「域名写在主 Worker」换到「域名写在前置」；project 为升级前的衍生项目 */
async function beforeFront(t, { staging = false } = {}) {
  const template = await fakeTemplate(t)
  const old = await template.commit(
    {
      [MAIN]: webConfig([PLACEHOLDER], staging ? { staging: [] } : {}),
      [JOBS]: '{ "name": "saas-worker-jobs" }\n',
      [OLD_GATE]: oldGate,
    },
    'before front',
    'template-v0.2.0',
  )
  const project = await fakeProject(t, template, old)
  await template.commit(
    {
      [MAIN]: webConfig(CLOSED, { counter: true, ...(staging && { staging: CLOSED }) }),
      [LIMITER]: limiterConfig(staging),
      [FRONT]: frontConfig({ staging }),
      [NEW_GATE]: oldGate.replace('export const staticFirst = false\n', ''),
      [OLD_GATE]: null,
      [TOKENS]: 'export const projectTokenParams = []\n',
    },
    'front worker',
    'template-v0.3.0',
  )
  const sync = (options = {}) =>
    runSync({
      project: project.dir,
      template: template.dir,
      runner: stubRunner().runner,
      log: quiet,
      ...options,
    })
  const read = (path) => readFile(join(project.dir, path), 'utf8')
  return { template, project, sync, read }
}

test('首次同步把项目的域名搬到前置，没改过的旧闸门自动删除；以后同步保留项目写的值', async (t) => {
  const { template, project, sync, read } = await beforeFront(t)
  await project.change(
    {
      [MAIN]: webConfig([domains('acme.dev')], { extra: ', "PVUV_SITE": "s1"' }).replaceAll(
        'saas-worker',
        'acme-worker',
      ),
    },
    'domain',
  )
  const first = await sync()
  assert.equal(first.status, 'synced', JSON.stringify(first.report.conflicts))
  const main = await read(MAIN)
  assert.doesNotMatch(main, /routes|acme\.dev/)
  assert.match(main, /"placement": \{ "mode": "off" \}/)
  assert.match(main, /"PVUV_SITE": "s1"/)
  const front = await read(FRONT)
  assert.match(front, /"pattern": "acme\.dev"/)
  assert.doesNotMatch(front, /\.invalid/)
  assert.equal(existsSync(join(project.dir, OLD_GATE)), false)
  // 项目还没有的自有文件照样交付
  assert.ok(existsSync(join(project.dir, NEW_GATE)))
  assert.equal(await read(TOKENS), 'export const projectTokenParams = []\n')
  assert.deepEqual(first.report.retained, [])
  // 已同步过：同目标重跑什么都不变
  const tree = git(project.dir, 'rev-parse', 'HEAD^{tree}')
  assert.equal((await sync()).status, 'up-to-date')
  assert.equal(git(project.dir, 'rev-parse', 'HEAD^{tree}'), tree)
  assert.equal(git(project.dir, 'status', '--porcelain'), '')
  const report = await readFile(first.reportPath, 'utf8')
  assert.match(report, /注意：env\.production 的域名 acme\.dev 已从 .*wrangler\.jsonc 搬到/)
  assert.match(report, /旧闸门 .*已删除/)

  // 项目改了前置的名称、所绑主 Worker、账号、域名，主 Worker 的地区，以及钩子
  git(project.dir, 'switch', '--quiet', 'main')
  git(project.dir, 'merge', '--quiet', '--ff-only', first.branch)
  const own = front
    .replace('acme-worker-front-production', 'acme-edge')
    .replace('"service": "acme-worker-production"', '"service": "acme-live"')
    .replace('"workers_dev"', `"account_id": "${'a'.repeat(32)}",\n      "workers_dev"`)
    .replace('acme.dev', 'www.acme.dev')
  const region = main
    .replace('{ "mode": "off" }', '{ "region": "aws:us-east-1" }')
    .replace('"acme-worker-production"', '"acme-live"')
  await project.change({ [FRONT]: own, [MAIN]: region, [NEW_GATE]: '// 项目钩子\n' }, 'own values')
  await template.commit(
    { [FRONT]: frontConfig({ compatibility: '2026-12-01' }), [NEW_GATE]: '// template v2\n' },
    'later template',
    'template-v0.4.0',
  )
  const second = await sync()
  assert.equal(second.status, 'synced', JSON.stringify(second.report.conflicts))
  assert.equal(await read(FRONT), own.replace('2026-10-01', '2026-12-01'))
  assert.equal(await read(MAIN), region)
  assert.equal(await read(NEW_GATE), '// 项目钩子\n')
})

test('旧闸门有改动时报人工迁移，文件留在原处', async (t) => {
  const { project, sync, read } = await beforeFront(t)
  const custom = oldGate.replace('() => undefined', '() => Response.redirect("https://acme.dev")')
  await project.change({ [OLD_GATE]: custom }, 'custom gate')
  const result = await sync()
  assert.equal(result.status, 'conflicts')
  assert.deepEqual(
    result.report.conflicts.map(({ path }) => path),
    [OLD_GATE],
  )
  assert.match(result.report.conflicts[0].reason, /需人工迁移.*src\/front\/project\.ts/)
  assert.equal(await read(OLD_GATE), custom)
  assert.ok(existsSync(join(project.dir, NEW_GATE)))
  // 搬完并删除旧文件后继续同步
  await project.change({ [OLD_GATE]: null, [NEW_GATE]: custom }, 'move gate')
  const resumed = await sync()
  assert.equal(resumed.status, 'synced')
  assert.equal(await read(NEW_GATE), custom)
})

test('首次同步前项目已有自己的 front/project.ts 与令牌参数清单：内容不变，没有冲突标记', async (t) => {
  const { project, sync, read } = await beforeFront(t)
  const own = oldGate.replace('undefined', 'new Response("own")')
  const tokens = "export const projectTokenParams = ['claimCode']\n"
  await project.change({ [NEW_GATE]: own, [TOKENS]: tokens }, 'own front hooks')
  const result = await sync()
  assert.equal(result.status, 'synced', JSON.stringify(result.report.conflicts))
  assert.equal(await read(NEW_GATE), own)
  assert.equal(await read(TOKENS), tokens)
})

/** 停下时仓库一字未动：没有新分支、提交、改动或同步记录 */
async function refusedUntouched(project, sync, ...reasons) {
  const state = () => [
    git(project.dir, 'rev-parse', 'HEAD', 'HEAD^{tree}'),
    git(project.dir, 'branch', '--show-current'),
    git(project.dir, 'status', '--porcelain', '--untracked-files=all'),
    git(project.dir, 'config', '--local', '--list'),
    readFileSync(join(project.dir, '.git/FETCH_HEAD'), 'utf8'),
  ]
  writeFileSync(join(project.dir, '.git/FETCH_HEAD'), '使用者上次抓取的记录\n')
  const before = state()
  await assert.rejects(sync(), (error) => {
    assert.ok(error instanceof PreflightError, error.stack)
    for (const reason of reasons) assert.match(error.message, reason)
    return true
  })
  assert.deepEqual(state(), before)
  assert.deepEqual(await branches(project.dir), ['main'])
}

test('首次同步：预发与正式各自的域名搬到各自环境，主 Worker 的公开地址一律关掉，运行位置留项目的', async (t) => {
  const { project, sync, read } = await beforeFront(t, { staging: true })
  await project.change(
    {
      [MAIN]: webConfig([domains('acme.dev'), '"placement": { "region": "aws:us-east-1" },'], {
        staging: ['"workers_dev": true,', '"preview_urls": true,', domains('staging.acme.dev')],
      }),
    },
    'own domains',
  )
  const result = await sync()
  assert.equal(result.status, 'synced', JSON.stringify(result.report.conflicts))
  const main = parseJsonc(await read(MAIN))
  const front = parseJsonc(await read(FRONT))
  for (const [env, host, placement] of [
    ['staging', 'staging.acme.dev', { mode: 'off' }],
    ['production', 'acme.dev', { region: 'aws:us-east-1' }],
  ]) {
    assert.deepEqual(front.env[env].routes, [{ pattern: host, custom_domain: true }])
    assert.equal(front.env[env].services[0].service, main.env[env].name)
    const { routes, workers_dev, preview_urls } = main.env[env]
    assert.deepEqual([routes, workers_dev, preview_urls], [undefined, false, false])
    assert.deepEqual(main.env[env].placement, placement)
  }
  assert.deepEqual(frontWorkerProblems(project.dir), [])
  const report = await readFile(result.reportPath, 'utf8')
  for (const key of ['workers_dev', 'preview_urls'])
    assert.match(report, new RegExp(`env\\.staging 的 ${key} 原来是 true，已改为 false`))
})

test('首次同步：两条正式域名带行内、行尾注释与尾逗号，和环境开头写在同一行，前置的绑定不丢', async (t) => {
  const { project, sync, read } = await beforeFront(t)
  const compact = webConfig([]).replace(
    '"production": {\n      "name": "saas-worker-production",\n',
    `"production": { "name": "saas-worker-production", "routes": [
        { "pattern": "acme.dev", "custom_domain": true }, // 主域
        { "pattern": "www.acme.dev", /* 跳到主域 */ "custom_domain": true, },
      ], // 2026 年起
`,
  )
  await project.change({ [MAIN]: compact }, 'compact config')
  const result = await sync()
  const front = parseJsonc(await read(FRONT)).env.production
  assert.deepEqual(
    front.routes.map(({ pattern }) => pattern),
    ['acme.dev', 'www.acme.dev'],
  )
  assert.equal(front.services[0].service, 'saas-worker-production')
  for (const comment of ['// 主域\n', '/* 跳到主域 */', '// 2026 年起\n'])
    assert.ok((await read(FRONT)).includes(comment), comment)
  // 项目把环境开头写成一行，和模板的改动在同一处：主配置留给人工合并，前置已经搬对
  if (result.status === 'synced') assert.deepEqual(frontWorkerProblems(project.dir), [])
  else
    assert.deepEqual(
      result.report.conflicts.map(({ path }) => path),
      [MAIN],
    )
})

test('不能自动搬的写法在动任何文件之前一次列全', async (t) => {
  const { project, sync } = await beforeFront(t)
  const custom = domains('acme.dev')
  const demo =
    '"env": {\n    "demo": { "name": "demo", "routes": [{ "pattern": "demo.acme.dev", "custom_domain": true }] },'
  await project.change(
    {
      [MAIN]: webConfig(['"route": "acme.dev/api/*",', '"routes": ["acme.dev/*"],']).replace(
        '"env": {',
        `${custom}\n  ${demo}`,
      ),
    },
    'every unsupported form',
  )
  await refusedUntouched(
    project,
    sync,
    /没有改动任何文件/,
    /顶层 写了 routes：各环境会继承它/,
    /env\.demo 在模板的前置配置里没有对应的环境/,
    /env\.production 写了 route：只搬 routes/,
    /env\.production 的 routes 有普通路由或多写的字段/,
  )
  for (const [lines, reason] of [
    [['"route": "acme.dev/*",'], /env\.production 写了 route/],
    [[domains('acme.dev').replace('true', 'true, "zone_name": "acme.dev"')], /多写的字段/],
    [['"placement": { "mode": "smart" },'], /placement 只能写/],
  ]) {
    await project.change({ [MAIN]: webConfig(lines) }, 'one unsupported form')
    await refusedUntouched(project, sync, reason)
  }
  await project.change({ [MAIN]: webConfig([custom]), [FRONT]: frontConfig() }, 'own front')
  await refusedUntouched(project, sync, /项目已有自己的 .*wrangler\.front\.jsonc/)
})

// 第三项是 shell 的 case 模式，匹配要让它失败的 git 参数
for (const [name, at, pattern] of [
  ['登记主配置', '把域名搬到前置', `"add -- ${MAIN}"`],
  ['写同步范围记录', '记录同步范围', '"config --local "*".template-sync "*..*'],
])
  test(`${name}失败时停在同步分支，使用者的改动都在；照打印的步骤恢复后能重跑`, async (t) => {
    const { project, sync, read } = await beforeFront(t)
    await project.change(
      { [MAIN]: webConfig([domains('acme.dev')]), 'notes.md': 'old\n' },
      'domain',
    )
    const before = [git(project.dir, 'rev-parse', 'main'), await read('.template-base.json')]
    // 换一个 git：使用者在同步期间改了别的文件，随后这一步失败
    const bin = await scratch(t, 'template-sync-bin-')
    const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
    await writeFile(
      join(bin, 'git'),
      `#!/bin/sh\ncase "$*" in ${pattern}) echo mine > notes.md; echo mine > draft.md; echo "disk full" >&2; exit 1;; esac\nexec "${real}" "$@"\n`,
      { mode: 0o755 },
    )
    const path = process.env.PATH
    process.env.PATH = `${bin}:${path}`
    let message
    try {
      await assert.rejects(sync(), (error) => {
        message = error.message
        return true
      })
    } finally {
      process.env.PATH = path
    }
    const [branch] = (await branches(project.dir)).filter((item) => item !== 'main')
    assert.ok(message.includes(`停在「${at}」：git`) && message.includes('disk full'), message)
    assert.ok(message.includes(`当前分支是 ${branch}，同步前在分支 main，它没有被改动`), message)
    assert.equal(git(project.dir, 'branch', '--show-current'), branch)
    assert.equal(await read('notes.md'), 'mine\n')
    assert.equal(await read('draft.md'), 'mine\n')
    const baseline = git(project.dir, 'show', 'main:.template-base.json')
    assert.deepEqual([git(project.dir, 'rev-parse', 'main'), `${baseline}\n`], before)
    // 使用者把自己的改动存到别处，再照打印的命令恢复
    await rm(join(project.dir, 'draft.md'))
    assert.ok(
      message.includes(`2. 运行 git log main..${branch}，看有没有自己的提交`) &&
        message.includes('3. 运行 git switch'),
      message,
    )
    const commands = [...message.matchAll(/^\d\. 运行 git ((?:switch|branch) [\w/. -]+)/gm)]
    assert.equal(commands.length, 2, message)
    for (const [, args] of commands) git(project.dir, ...args.trim().split(' '))
    assert.equal(git(project.dir, 'status', '--porcelain', '--untracked-files=all'), '')
    assert.deepEqual(await branches(project.dir), ['main'])
    assert.equal((await sync()).status, 'synced')
  })

test('起点记录没写成时，直接重跑不会把空的同步分支当成已合并', async (t) => {
  const { project, sync } = await beforeFront(t)
  const lock = join(project.dir, '.git/config.lock')
  await writeFile(lock, '')
  await assert.rejects(sync(), /停在「记录本轮起点」/)
  await rm(lock)
  assert.equal(git(project.dir, 'status', '--porcelain'), '')
  await assert.rejects(sync(), /没有匹配的同步记录.*切回原分支，删除它再重跑/)
  assert.equal(existsSync(join(project.dir, FRONT)), false)
})

test('同步期间有了新提交就停下，什么都不写', async (t) => {
  const { project, sync, read } = await beforeFront(t)
  await project.change({ [MAIN]: webConfig([domains('acme.dev')]) }, 'domain')
  const newer = webConfig([domains('www.acme.dev')])
  await assert.rejects(
    sync({
      log: (message) => {
        if (!message.startsWith('生成基准')) return
        writeFileSync(join(project.dir, MAIN), newer)
        git(project.dir, 'commit', '--quiet', '--all', '-m', 'newer domain')
      },
    }),
    (error) =>
      error instanceof PreflightError && /有了新提交，没有写入任何内容/.test(error.message),
  )
  assert.equal(await read(MAIN), newer)
  assert.equal(git(project.dir, 'status', '--porcelain', '--untracked-files=all'), '')
  assert.deepEqual(await branches(project.dir), ['main'])
})

test('同步脚本自己不执行会丢掉工作区改动的 git 命令', () => {
  const directory = fileURLToPath(new URL('./template-sync/', import.meta.url))
  const scripts = readdirSync(directory).filter((name) => /(?<!\.test)\.mjs$/.test(name))
  for (const path of [
    fileURLToPath(new URL('./template-sync.mjs', import.meta.url)),
    ...scripts.map((name) => join(directory, name)),
  ])
    assert.doesNotMatch(
      readFileSync(path, 'utf8'),
      /'(?:reset|checkout|restore|clean|stash|--hard|--discard-changes)'/,
      `${path}：使用者可能正在同一工作区编辑，失败时只打印恢复步骤，不替他退回`,
    )
})

test('写了一半的同步分支提交后不能当成已合并接着同步；同步期间改过的主配置不被覆盖', async (t) => {
  const { project, sync, read } = await beforeFront(t)
  await project.change({ [MAIN]: webConfig([domains('acme.dev')]) }, 'domain')
  const mine = `${await read(MAIN)}// mine\n`
  await assert.rejects(
    sync({
      log: (message) => {
        if (message.startsWith('生成基准')) writeFileSync(join(project.dir, MAIN), mine)
      },
    }),
    /停在「把域名搬到前置」：.*在同步期间被改过，没有覆盖/,
  )
  assert.equal(await read(MAIN), mine)
  git(project.dir, 'commit', '--quiet', '--all', '-m', 'half')
  await assert.rejects(sync(), /没有匹配的同步记录：上次写入没有完成/)
})

test('冲突解决后续跑时，主 Worker 仍留着域名就不更新基准', async (t) => {
  const { project, sync, read } = await beforeFront(t)
  await project.change({ [OLD_GATE]: '// 项目规则\n' }, 'custom gate')
  assert.equal((await sync()).status, 'conflicts')
  await project.change(
    {
      [OLD_GATE]: null,
      [MAIN]: (await read(MAIN)).replace('"ai"', `${domains('acme.dev')}\n      "ai"`),
    },
    'resolved wrongly',
  )
  const result = await sync()
  assert.equal(result.status, 'failed')
  assert.match(
    result.report.checks.find(({ status }) => status === 'fail').detail,
    /env\.production 不能有 routes/,
  )
  assert.equal(result.report.baseUpdated, false)
})

test('主 Worker 配置读不懂时在建同步分支之前停下', async (t) => {
  const { project, sync } = await beforeFront(t)
  await project.change({ [MAIN]: '{ "name": "acme", "env": { ' }, 'broken')
  await assert.rejects(
    sync(),
    (error) => error instanceof PreflightError && /无法把域名从/.test(error.message),
  )
  assert.deepEqual(await branches(project.dir), ['main'])
})

test('sync ignores new generator formatting and placeholder numbering while applying template edits', async (t) => {
  const template = await fakeTemplate(t)
  const values = 'src/values.ts'
  const worker = 'apps/web/wrangler.jsonc'
  const zero = '0'.repeat(32)
  const bindingConfig = (first, second) =>
    JSON.stringify({ hyperdrive: [{ id: first }, { id: second }] })
  const base = await template.commit(
    {
      [values]: 'export const values={ message:"template" };\n',
      [worker]: bindingConfig(zero, zero),
      'biome.json': '{"javascript":{"formatter":{"quoteStyle":"double"}}}\n',
    },
    'old generator does not format or number placeholders',
  )
  const project = await fakeProject(t, template, base)
  const projectValues = "export const values = { message: 'project' }\n"
  const projectBindings = bindingConfig('a'.repeat(32), 'b'.repeat(32))
  await project.change({ [values]: projectValues, [worker]: projectBindings }, 'project edits')

  const { devDependencies } = JSON.parse(
    await readFile(new URL('../package.json', import.meta.url)),
  )
  const formattedValues = "export const values = { message: 'template' }\n"
  const numberedBindings = bindingConfig(zero, `${zero.slice(1)}1`)
  await template.commit(
    {
      'scripts/create-project.mjs': `${generatorStub(allOptions)}
writeFileSync(join(values.output, ${JSON.stringify(values)}), ${JSON.stringify(formattedValues)})
writeFileSync(join(values.output, ${JSON.stringify(worker)}), ${JSON.stringify(numberedBindings)})
`,
      'package.json': JSON.stringify({
        name: '@saas/root',
        private: true,
        devDependencies: { '@biomejs/biome': devDependencies['@biomejs/biome'] },
      }),
      'biome.json':
        '{"javascript":{"formatter":{"quoteStyle":"single","semicolons":"asNeeded"}}}\n',
      'docs/guide.md': paragraphs('New template content.'),
    },
    'generator postprocessing and new template content',
  )

  const { runner } = stubRunner()
  const result = await runSync({ project: project.dir, template: template.dir, runner, log: quiet })
  assert.deepEqual(result.report.conflicts, [])
  assert.equal(result.status, 'synced')
  assert.ok(result.report.applied.includes('docs/guide.md'))
  assert.equal(await readFile(join(project.dir, values), 'utf8'), projectValues)
  assert.equal(await readFile(join(project.dir, worker), 'utf8'), projectBindings)
})

test('conflicts keep markers and resume on the custom sync branch after resolution', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template)
  await project.change(
    {
      'docs/guide.md': paragraphs('First paragraph rewritten by the project.'),
      'legacy.txt': 'legacy notes\nproject addition\n',
    },
    'project edits',
  )
  const mainHead = git(project.dir, 'rev-parse', 'HEAD')
  const target = await template.commit(
    {
      'docs/guide.md': paragraphs(
        'First paragraph rewritten by the template.',
        'Second paragraph updated by the template.',
      ),
      'legacy.txt': null,
      'src/app.ts': "import { core } from '@saas/core'\n\nexport const app = core('v2')\n",
      'packages/db/migrations/0001_feature.sql': 'CREATE TABLE "feature" (id int);\n',
      'packages/db/migrations/meta/_journal.json': journal(['0000_init', '0001_feature']),
    },
    'template edits',
  )
  const { runner, calls } = stubRunner()
  const branch = 'upgrade/template'
  const options = { project: project.dir, template: template.dir, branch, runner, log: quiet }
  const result = await runSync({ ...options, to: target })
  assert.equal(result.status, 'conflicts')
  assert.equal(result.branch, branch)
  assert.equal(result.report.branch, branch)
  assert.deepEqual(
    result.report.conflicts.map((item) => item.path),
    ['docs/guide.md'],
  )
  assert.deepEqual(result.report.retained, [{ path: 'legacy.txt', modified: true }])
  const guide = await readFile(join(project.dir, 'docs/guide.md'), 'utf8')
  assert.match(
    guide,
    /<<<<<<<[\s\S]*rewritten by the project[\s\S]*=======[\s\S]*rewritten by the template[\s\S]*>>>>>>>/,
  )
  assert.equal(
    await readFile(join(project.dir, 'legacy.txt'), 'utf8'),
    'legacy notes\nproject addition\n',
  )
  assert.match(await readFile(join(project.dir, 'src/app.ts'), 'utf8'), /core\('v2'\)/)
  assert.equal(git(project.dir, 'branch', '--show-current'), result.branch)
  assert.equal(git(project.dir, 'rev-parse', 'HEAD'), mainHead)
  assert.equal(git(project.dir, 'rev-parse', 'main'), mainHead)
  assert.equal((await readBaseRecord(project.dir)).commit, template.first)
  assert.equal(existsSync(join(project.dir, 'packages/db/migrations/0001_tpl_feature.sql')), false)
  assert.deepEqual(calls, [])
  assert.equal(
    result.reportPath,
    join(
      git(project.dir, 'rev-parse', '--absolute-git-dir'),
      'template-sync',
      `${target.slice(0, 12)}.md`,
    ),
  )
  const report = await readFile(result.reportPath, 'utf8')
  assert.match(report, /`docs\/guide.md`：三方合并冲突/)
  assert.match(report, /`legacy.txt`（项目改过）/)

  const resolved = paragraphs(
    'Resolved first paragraph.',
    'Second paragraph updated by the template.',
  )
  await project.change({ 'docs/guide.md': resolved }, 'resolve conflict')
  const next = await template.commit(
    { 'src/app.ts': "export const app = 'v3'\n" },
    'another update',
  )
  await assert.rejects(
    runSync({ ...options, to: next }),
    (error) => error instanceof PreflightError && /没有匹配的同步记录/.test(error.message),
  )
  const resumed = await runSync({ ...options, to: target })
  assert.equal(resumed.status, 'synced')
  assert.equal(resumed.branch, branch)
  assert.equal(resumed.report.resumed, true)
  assert.equal(await readFile(join(project.dir, 'docs/guide.md'), 'utf8'), resolved)
  assert.equal(existsSync(join(project.dir, 'packages/db/migrations/0001_tpl_feature.sql')), true)
  assert.equal((await readBaseRecord(project.dir)).commit, target)

  // 解决过冲突的同步完成后，同一分支可以续同步到更晚的目标（轮内的解决冲突提交不算外来提交）
  const advanced = await runSync({ ...options, to: next })
  assert.equal(advanced.status, 'synced')
  assert.equal(advanced.report.base.commit, target)
  assert.equal(await readFile(join(project.dir, 'src/app.ts'), 'utf8'), "export const app = 'v3'\n")
  assert.equal((await readBaseRecord(project.dir)).commit, next)
  // 基准提交之后的外来提交仍然拒绝
  await project.change({ 'tip.txt': 'unrelated tip\n' }, 'unrelated tip')
  const later = await template.commit({ 'later.txt': 'later\n' }, 'later update')
  await assert.rejects(
    runSync({ ...options, to: later }),
    (error) => error instanceof PreflightError && /含有不属于模板同步的提交/.test(error.message),
  )
})

test('a file the template deleted is kept and listed, even when the project never changed it', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template)
  await template.commit({ 'legacy.txt': null }, 'template drops legacy notes')
  const { runner } = stubRunner()
  const result = await runSync({ project: project.dir, template: template.dir, runner, log: quiet })
  assert.equal(result.status, 'synced')
  assert.deepEqual(result.report.retained, [{ path: 'legacy.txt', modified: false }])
  assert.equal(git(project.dir, 'ls-files', 'legacy.txt'), 'legacy.txt')
  const report = await readFile(result.reportPath, 'utf8')
  assert.match(report, /## 模板已删除、项目中保留的文件（1）\n\n- `legacy.txt`\n/)
  assert.match(report, /（--to HEAD，默认，目标未发布）/)
})

test('--trailer adds the project trailer to both sync commits; malformed trailers stop in preflight', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template)
  await template.commit({ 'legacy.txt': null }, 'template drops legacy notes')
  await assert.rejects(
    runSync({ project: project.dir, template: template.dir, log: quiet, trailers: ['oops'] }),
    (error) => error instanceof PreflightError && /--trailer/.test(error.message),
  )
  assert.deepEqual(await branches(project.dir), ['main'])
  const { runner } = stubRunner()
  const trailer = 'Co-Authored-By: Bot <bot@example.com>'
  const result = await runSync({
    project: project.dir,
    template: template.dir,
    runner,
    log: quiet,
    trailers: [trailer],
  })
  assert.equal(result.status, 'synced')
  const bodies = git(project.dir, 'log', '--format=%B%x00', 'main..HEAD')
    .split('\0')
    .map((body) => body.trim())
    .filter(Boolean)
  assert.ok(bodies.length >= 1)
  for (const body of bodies) assert.ok(body.endsWith(trailer), body)
})

test('a template edit to a file the project deleted is a named conflict, not a git error', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template)
  await project.change({ 'legacy.txt': null }, 'project removes legacy notes')
  await template.commit({ 'legacy.txt': 'legacy notes\ntemplate addition\n' }, 'template edit')
  const { runner } = stubRunner()
  const result = await runSync({ project: project.dir, template: template.dir, runner, log: quiet })
  assert.equal(result.status, 'conflicts')
  assert.deepEqual(result.report.conflicts, [
    { path: 'legacy.txt', reason: '项目已删除该文件，模板修改了它' },
  ])
  assert.equal(existsSync(join(project.dir, 'legacy.txt')), false)
})

test('a failing verification keeps the baseline record and the branch for investigation', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template)
  await template.commit(
    { 'src/app.ts': "import { core } from '@saas/core'\n\nexport const app = core('v2')\n" },
    'change',
  )
  const { runner } = stubRunner({ fail: ['pnpm typecheck'] })
  const result = await runSync({ project: project.dir, template: template.dir, runner, log: quiet })
  assert.equal(result.status, 'failed')
  assert.equal((await readBaseRecord(project.dir)).commit, template.first)
  assert.equal(git(project.dir, 'branch', '--show-current'), result.branch)
  assert.equal(git(project.dir, 'rev-list', '--count', 'main..HEAD'), '1')
  const report = await readFile(result.reportPath, 'utf8')
  assert.match(report, /类型检查：失败（`pnpm typecheck`）/)
  assert.match(report, /单元测试：跳过/)
  assert.match(report, /生产构建：跳过/)
  assert.match(report, /基准记录：未更新/)
})

test('a failing dedupe check reports how to fix the lockfile and stops later checks', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template)
  await template.commit({ 'src/feature.ts': 'export const feature = true\n' }, 'change')
  const { runner, calls } = stubRunner({ fail: ['pnpm dedupe --check'] })
  const messages = []
  const result = await runSync({
    project: project.dir,
    template: template.dir,
    runner,
    log: (message) => messages.push(message),
  })
  assert.equal(result.status, 'failed')
  assert.equal((await readBaseRecord(project.dir)).commit, template.first)
  assert.deepEqual(
    calls.filter((call) => !call.includes('drizzle-kit')),
    ['pnpm dedupe --check'],
  )
  const report = await readFile(result.reportPath, 'utf8')
  assert.match(report, /锁文件去重检查：失败（`pnpm dedupe --check`）/)
  const hint = /请运行 pnpm dedupe，提交 pnpm-lock\.yaml 的变更后重跑同步/
  assert.match(report, hint)
  assert.match(messages.join('\n'), hint)
})

test('a failing production build keeps the previous template baseline', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template)
  await template.commit({ 'src/feature.ts': 'export const feature = true\n' }, 'change')
  const { runner } = stubRunner({ fail: ['pnpm build'] })
  const result = await runSync({ project: project.dir, template: template.dir, runner, log: quiet })
  assert.equal(result.status, 'failed')
  assert.equal((await readBaseRecord(project.dir)).commit, template.first)
  assert.match(await readFile(result.reportPath, 'utf8'), /生产构建：失败（`pnpm build`）/)
})

test('--skip-verify merges and ports but never updates the baseline and exits non-zero', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template)
  await template.commit(
    {
      'src/app.ts': "import { core } from '@saas/core'\n\nexport const app = core('v2')\n",
      'packages/db/migrations/0001_feature.sql': 'CREATE TABLE "feature" (id int);\n',
      'packages/db/migrations/meta/_journal.json': journal(['0000_init', '0001_feature']),
    },
    'change',
  )
  const cli = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL('./template-sync.mjs', import.meta.url)),
      'sync',
      '--project',
      project.dir,
      '--template',
      template.dir,
      '--branch',
      'upgrade/skip-verify',
      '--skip-verify',
    ],
    {
      encoding: 'utf8',
    },
  )
  assert.equal(cli.status, 1, cli.stderr)
  assert.match(cli.stderr, /验证已跳过，基准记录未更新/)
  assert.equal(git(project.dir, 'branch', '--show-current'), 'upgrade/skip-verify')
  assert.equal((await readBaseRecord(project.dir)).commit, template.first)
  assert.match(await readFile(join(project.dir, 'src/app.ts'), 'utf8'), /core\('v2'\)/)
  assert.equal(existsSync(join(project.dir, 'packages/db/migrations/0001_tpl_feature.sql')), true)
  assert.equal(git(project.dir, 'rev-list', '--count', 'main..HEAD'), '1')
  const reportPath = cli.stderr.match(/同步报告：(.+)/)[1].trim()
  const report = await readFile(reportPath, 'utf8')
  assert.match(report, /验证已跳过，基准未更新/)
  assert.match(report, /基准记录：未更新/)
  assert.match(report, /锁文件去重检查：跳过（`pnpm dedupe --check`）/)
  assert.match(report, /类型检查：跳过/)
  assert.match(report, /生产构建：跳过（`pnpm build`）/)
})

test('a modified published template migration stops the sync before any branch', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template)
  await template.commit(
    { 'packages/db/migrations/0000_init.sql': 'CREATE TABLE "a" (id bigint);\n' },
    'edit published migration',
  )
  await assert.rejects(
    runSync({
      project: project.dir,
      template: template.dir,
      runner: stubRunner().runner,
      log: quiet,
    }),
    (error) => error instanceof PreflightError && /0000_init/.test(error.message),
  )
  assert.deepEqual(await branches(project.dir), ['main'])
})

test('--skip-migration records skipped tags as handled and later syncs do not offer them again', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template)
  await template.commit(
    {
      'packages/db/migrations/0001_engine.sql': 'CREATE SCHEMA job_engine;\n',
      'packages/db/migrations/0002_grants.sql': 'GRANT USAGE ON SCHEMA job_engine TO app;\n',
      'packages/db/migrations/0003_audit.sql': 'ALTER TABLE "a" ADD COLUMN note text;\n',
      'packages/db/migrations/meta/_journal.json': journal([
        '0000_init',
        '0001_engine',
        '0002_grants',
        '0003_audit',
      ]),
    },
    'three migrations',
  )
  await assert.rejects(
    runSync({
      project: project.dir,
      template: template.dir,
      skipMigrations: ['0009_unknown'],
      runner: stubRunner().runner,
      log: quiet,
    }),
    (error) => error instanceof PreflightError && /0009_unknown/.test(error.message),
  )
  assert.deepEqual(await branches(project.dir), ['main'])

  const result = await runSync({
    project: project.dir,
    template: template.dir,
    skipMigrations: ['0001_engine', '0002_grants'],
    runner: stubRunner().runner,
    log: quiet,
  })
  assert.equal(result.status, 'synced')
  assert.deepEqual(
    result.report.ported.map((item) => [item.source, item.tag]),
    [['0003_audit', '0001_tpl_audit']],
  )
  assert.deepEqual(result.report.skippedMigrations, ['0001_engine', '0002_grants'])
  assert.deepEqual((await readBaseRecord(project.dir)).migrations, [
    '0000_init',
    '0003_audit',
    '0001_engine',
    '0002_grants',
  ])
  assert.match(
    await readFile(result.reportPath, 'utf8'),
    /## 已跳过的迁移\n\n- `0001_engine`\n- `0002_grants`\n\n.*自行确认/,
  )

  git(project.dir, 'switch', '--quiet', 'main')
  git(project.dir, 'merge', '--quiet', '--ff-only', result.branch)
  await template.commit({ 'src/app.ts': "export const app = 'v3'\n" }, 'unrelated')
  const again = await runSync({
    project: project.dir,
    template: template.dir,
    runner: stubRunner().runner,
    log: quiet,
  })
  assert.equal(again.status, 'synced')
  assert.deepEqual(again.report.ported, [])
  assert.deepEqual(again.report.skippedMigrations, [])
})

test('lockfile diff compares resolved versions by package name', () => {
  const before =
    "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies: {}\n\npackages:\n\n  '@scope/a@1.0.0':\n    resolution: {}\n\n  b@2.0.0:\n    resolution: {}\n\n  gone@1.0.0:\n    resolution: {}\n\nsnapshots:\n\n  b@2.0.0(react@18.0.0): {}\n"
  const after =
    "lockfileVersion: '9.0'\n\npackages:\n\n  '@scope/a@1.1.0':\n    resolution: {}\n\n  b@2.0.0:\n    resolution: {}\n\n  new@0.1.0:\n    resolution: {}\n"
  assert.deepEqual(diffLockPackages(before, after), [
    { name: '@scope/a', before: ['1.0.0'], after: ['1.1.0'] },
    { name: 'gone', before: ['1.0.0'], after: [] },
    { name: 'new', before: [], after: ['0.1.0'] },
  ])
})

function upgrade(
  version,
  {
    previous = 'v0.1.3',
    requiresDeployed,
    summary = `升级 ${version}`,
    actions = '无',
    migrations = [],
  } = {},
) {
  const skeleton = readFileSync(new URL('../docs/upgrades/_template.md', import.meta.url), 'utf8')
  return skeleton
    .replace('version: 0.2.0', `version: ${version}`)
    .replace('previous: v0.1.3', `previous: ${previous}`)
    .replace('date: YYYY-MM-DD', 'date: 2026-10-26')
    .replace(
      'breaking: false',
      `breaking: true${requiresDeployed ? `\nrequiresDeployed: ${requiresDeployed}` : ''}`,
    )
    .replace('## 概要\n\n无', `## 概要\n\n${summary}`)
    .replace('## 必须执行的动作\n\n无', `## 必须执行的动作\n\n${actions}`)
    .replace(
      '## 数据库变更\n\n无',
      `## 数据库变更\n\n${migrations.length ? migrations.map((tag) => `### ${tag}\n\n- 类别：扩展\n- 兼容上一版本代码：是\n- 锁表与耗时：无\n- 回滚：回退代码`).join('\n\n') : '无'}`,
    )
}

test('default target is the highest annotated release and unpublished HEAD needs explicit --to', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template, template.first, { repository: null })
  const target = await template.commit(
    { 'docs/upgrades/0.2.0.md': upgrade('0.2.0'), 'src/release.ts': 'released\n' },
    'release',
    'template-v0.2.0',
  )
  await template.commit({ 'src/future.ts': 'not released\n' }, 'future')
  git(template.dir, 'tag', 'template-v9.0.0')
  const result = await runSync({
    project: project.dir,
    template: template.dir,
    runner: stubRunner().runner,
    log: quiet,
  })
  assert.equal(result.report.target.commit, target)
  assert.equal(result.report.upgrades.documents[0].link, 'docs/upgrades/0.2.0.md')
  assert.equal((await readBaseRecord(project.dir)).version, '0.2.0')
  assert.equal(existsSync(join(project.dir, 'src/future.ts')), false)
  assert.deepEqual(
    result.report.upgrades.documents.map((doc) => doc.version),
    ['0.2.0'],
  )
})

test('without release tags the default falls back to unpublished HEAD and reports the fallback', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template)
  const head = await template.commit({ 'src/change.ts': 'change\n' }, 'change')
  const result = await runSync({
    project: project.dir,
    template: template.dir,
    runner: stubRunner().runner,
    log: quiet,
  })
  assert.equal((await readBaseRecord(project.dir)).commit, head)
  assert.equal((await readBaseRecord(project.dir)).version, null)
  assert.match(await readFile(result.reportPath, 'utf8'), /默认目标回退到 HEAD（目标未发布）/)
})

test('deployment boundaries stop at the earliest release, require confirmation at that baseline, and accept repeated confirmations', async (t) => {
  const template = await fakeTemplate(t)
  git(template.dir, 'tag', '-a', 'template-v0.1.0', '-m', 'initial')
  const project = await fakeProject(t, template, template.first, { version: '0.1.0' })
  const r2 = await template.commit(
    {
      'docs/upgrades/0.2.0.md': upgrade('0.2.0', {
        summary: '边界版本说明',
        actions: '1. 部署边界版本。',
      }),
    },
    'expand',
    'template-v0.2.0',
  )
  const r3 = await template.commit(
    { 'docs/upgrades/0.3.0.md': upgrade('0.3.0', { requiresDeployed: '0.2.0' }) },
    'contract one',
    'template-v0.3.0',
  )
  const r4 = await template.commit(
    {
      'docs/upgrades/0.4.0.md': upgrade('0.4.0', { requiresDeployed: '0.3.0' }),
      'docs/upgrades/0.2.0.md': upgrade('0.2.0', {
        summary: '未来勘误说明',
        actions: '1. 未来版本动作。',
        migrations: ['0099_future'],
      }),
    },
    'contract two',
    'template-v0.4.0',
  )
  const first = await runSync({
    project: project.dir,
    template: template.dir,
    runner: stubRunner().runner,
    log: quiet,
  })
  assert.equal(first.report.target.commit, r2)
  assert.equal(first.report.upgrades.documents[0].summary, '边界版本说明')
  assert.deepEqual(
    first.report.upgrades.documents[0].actions.map((action) => action.text),
    ['部署边界版本。'],
  )
  assert.deepEqual(first.report.migrationComparison.documented, [])
  assert.ok(first.report.upgrades.documents[0].link.includes(`/blob/${r2}/`))
  assert.deepEqual(
    first.report.upgrades.documents.map((doc) => doc.version),
    ['0.2.0'],
  )
  assert.match(await readFile(first.reportPath, 'utf8'), /先部署 0.2.0.*--confirm-deployed 0.2.0/)
  const branch = git(project.dir, 'branch', '--show-current')
  const stopped = await runSync({
    project: project.dir,
    template: template.dir,
    runner: stubRunner().runner,
    log: quiet,
  })
  assert.equal(stopped.status, 'up-to-date')
  assert.equal(stopped.report.target.commit, r2)
  assert.equal(git(project.dir, 'branch', '--show-current'), branch)
  assert.equal(git(project.dir, 'status', '--porcelain'), '')
  const second = await runSync({
    project: project.dir,
    template: template.dir,
    confirmDeployed: ['0.2.0'],
    runner: stubRunner().runner,
    log: quiet,
  })
  assert.equal(second.report.target.commit, r3)
  // CLI 接受重复声明；skip-verify 保留旧基准，只验证越过全部已声明边界的目标选择。
  const cli = spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL('./template-sync.mjs', import.meta.url)),
      'sync',
      '--project',
      project.dir,
      '--template',
      template.dir,
      '--confirm-deployed',
      '0.2.0',
      '--confirm-deployed',
      '0.3.0',
      '--skip-verify',
    ],
    { encoding: 'utf8' },
  )
  assert.equal(cli.status, 1, cli.stderr)
  assert.equal(git(project.dir, 'branch', '--show-current'), `template-sync/${r4.slice(0, 12)}`)
  assert.equal((await readBaseRecord(project.dir)).commit, r3)
})

test('notes use the target-tree corrections, filter AND and list conditions, and warn for a baseline between releases', async (t) => {
  const template = await fakeTemplate(t)
  git(template.dir, 'tag', '-a', 'template-v0.1.0', '-m', 'initial')
  const base = await template.commit({ 'src/partial.ts': 'partial\n' }, 'partial')
  const project = await fakeProject(t, template, base)
  await template.commit(
    {
      'docs/upgrades/0.2.0.md': upgrade('0.2.0', {
        previous: '0.1.0',
        summary: '原说明',
        actions:
          '1. 所有人执行。\n2. 启用 AI。（适用：target=cloudflare; ai=text）\n3. selfhost 操作。（适用：target=selfhost; ai=text）\n4. 音频操作。（适用：ai=audio）',
      }),
    },
    'release',
    'template-v0.2.0',
  )
  await template.commit(
    {
      'docs/upgrades/0.2.0.md': upgrade('0.2.0', {
        previous: '0.1.0',
        summary: '勘误后的说明',
        actions:
          '1. 所有人执行。\n2. 启用 AI。（适用：target=cloudflare; ai=text）\n3. selfhost 操作。（适用：target=selfhost; ai=text）\n4. 音频操作。（适用：ai=audio）',
      }),
      'docs/upgrades/0.3.0.md': upgrade('0.3.0'),
    },
    'correction',
    'template-v0.3.0',
  )
  const result = await runSync({
    project: project.dir,
    template: template.dir,
    runner: stubRunner().runner,
    log: quiet,
  })
  const report = await readFile(result.reportPath, 'utf8')
  assert.deepEqual(
    result.report.upgrades.documents.map((doc) => doc.version),
    ['0.2.0', '0.3.0'],
  )
  assert.match(report, /勘误后的说明/)
  assert.match(report, /部分动作可能已随基准完成/)
  assert.doesNotMatch(report, /无法将 previous/)
  assert.deepEqual(
    result.report.upgrades.documents[0].actions.map((action) => action.text),
    ['所有人执行。', '启用 AI。'],
  )
  assert.match(report, /\[template-v0.2.0\]\(https:\/\/example.com\/acme\/template\/blob\//)
})

test('first release checks its ordinary previous tag and warns if that tag cannot be resolved', async (t) => {
  const template = await fakeTemplate(t)
  git(template.dir, 'tag', 'v0.1.3')
  const between = await template.commit({ 'src/partial.ts': 'partial\n' }, 'partial')
  const target = await template.commit(
    { 'docs/upgrades/0.2.0.md': upgrade('0.2.0', { previous: 'v0.1.3' }) },
    'first release',
    'template-v0.2.0',
  )
  for (const base of [template.first, between]) {
    const project = await fakeProject(t, template, base)
    const result = await runSync({
      project: project.dir,
      template: template.dir,
      runner: stubRunner().runner,
      log: quiet,
    })
    const report = await readFile(result.reportPath, 'utf8')
    if (base === between) assert.match(report, /部分动作可能已随基准完成/)
    else assert.doesNotMatch(report, /部分动作可能已随基准完成/)
    assert.doesNotMatch(report, /无法将 previous/)
  }
  git(template.dir, 'tag', '-d', 'v0.1.3')
  const project = await fakeProject(t, template)
  const result = await runSync({
    project: project.dir,
    template: template.dir,
    to: target,
    runner: stubRunner().runner,
    log: quiet,
  })
  assert.match(
    await readFile(result.reportPath, 'utf8'),
    /部分动作可能已随基准完成.*无法将 previous v0\.1\.3 解析为提交：refs\/tags\/v0\.1\.3/,
  )
})

test('migration reconciliation includes skipped original tags and warns on mismatches and missing notes', async (t) => {
  const template = await fakeTemplate(t)
  const project = await fakeProject(t, template)
  await template.commit(
    {
      'docs/upgrades/0.2.0.md': upgrade('0.2.0', { migrations: ['0001_skip', '0099_documented'] }),
      'packages/db/migrations/0001_skip.sql': 'CREATE TABLE skipped (id int);\n',
      'packages/db/migrations/0002_port.sql': 'CREATE TABLE ported (id int);\n',
      'packages/db/migrations/meta/_journal.json': journal(['0000_init', '0001_skip', '0002_port']),
    },
    'release',
    'template-v0.2.0',
  )
  await template.commit({ 'src/no-notes.ts': 'no notes\n' }, 'missing notes', 'template-v0.3.0')
  const result = await runSync({
    project: project.dir,
    template: template.dir,
    skipMigrations: ['0001_skip'],
    runner: stubRunner().runner,
    log: quiet,
  })
  assert.deepEqual(result.report.migrationComparison.actual, ['0002_port', '0001_skip'])
  assert.deepEqual(result.report.migrationComparison.documented, ['0001_skip', '0099_documented'])
  assert.match(result.report.migrationComparison.warnings.join('\n'), /0002_port/)
  assert.match(result.report.migrationComparison.warnings.join('\n'), /0099_documented/)
  assert.doesNotMatch(result.report.migrationComparison.warnings.join('\n'), /0001_skip/)
  assert.match(
    await readFile(result.reportPath, 'utf8'),
    /警告：缺少升级说明：docs\/upgrades\/0.3.0.md/,
  )
})
