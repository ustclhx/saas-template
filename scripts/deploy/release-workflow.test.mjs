// 把 deploy-staging.yml 与 deploy-production.yml 里从核对到线上确认的命令原样取出来，按工作流的先后在替身环境里实跑：
// 真实的 deploy-web.mjs 与 verify-activation.mjs，Cloudflare 接口、公开网站与 wrangler 用替身，不连外网。
// 步骤名与命令文字由 scripts/ci/workflows.test.mjs 核对，这里核对接起来能走通、两种顺序正确、失败即停。
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { parseJsonc } from '../production/check-wrangler-envs.mjs'
import { loadTarget } from './release-target.mjs'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const HOST = 'app.acme.dev'
const NEW = 'a'.repeat(40)
const OLD = 'b'.repeat(40)
const ACCOUNT = 'secret-account'
const FIRST = 'Check domains and Worker placement'
const LAST = 'Verify active Worker versions'
/** 不影响先后与失败即停的步骤，不执行 */
const SKIPPED = /^Build |sentry-release|submit-indexnow/
/** Worker 名取本仓库的配置：旧提交里没有前置名称，发布脚本会从自己的检出里取 */
const workerName = (config, environment) =>
  parseJsonc(readFileSync(join(ROOT, 'apps/web', config), 'utf8')).env[environment].name

/** 替身：状态放在 STATE 文件里，几个进程共用。只应答这条路径用到的只读接口。 */
const FAKE_NETWORK = `
import { readFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import timers from 'node:timers/promises'
timers.setTimeout = async () => {}
syncBuiltinESMExports()
const reply = (result, status = 200, headers = {}) =>
  new Response(JSON.stringify(result), { status, headers })
globalThis.fetch = async (input) => {
  const state = JSON.parse(readFileSync(process.env.STATE, 'utf8'))
  const url = new URL(input)
  const ok = (result) => reply({ success: true, errors: [], result })
  const worker = (name) => state.workers[name]
  if (url.hostname === '${HOST}' && !state.owner) throw new TypeError('fetch failed')
  if (url.hostname === '${HOST}') {
    const front = state.owner !== state.main && worker(state.owner)
    const main = worker(state.main)
    return reply(
      {
        version: main.sha,
        workerVersionId: main.versionId,
        db: { status: 'up', latencyMs: 5 },
        ...(front && { front: { version: front.sha, workerVersionId: front.versionId } }),
      },
      200,
      front ? { 'x-front-commit': front.sha } : {},
    )
  }
  const path = url.pathname.replace(/^\\/client\\/v4(\\/accounts\\/[^/]+)?/, '')
  if (state.deny && path.endsWith(state.deny))
    return reply({ success: false, errors: [{ code: 10000 }] }, 403)
  if (path === '/workers/domains') {
    const service = url.searchParams.get('service')
    return ok(!state.owner || (service && service !== state.owner) ? [] : [{ hostname: '${HOST}', service: state.owner, zone_id: 'z', enabled: true }])
  }
  if (path === '/zones/z/workers/routes' || path === '/zones/z/dns_records') return ok([])
  if (path === '/zones') {
    const name = url.searchParams.get('name')
    return ok(name === 'acme.dev' ? [{ id: 'z', name, status: 'active', account: { id: '${ACCOUNT}' } }] : [])
  }
  const [, name, version] = path.match(/^\\/workers\\/workers\\/([^/]+)(?:\\/versions\\/(.+))?$/) ?? []
  if (version) return ok({ id: version })
  if (name && !worker(name)) return reply({ success: false, errors: [{ code: 10007 }] }, 404)
  if (name) return ok({ subdomain: { enabled: false, previews_enabled: false } })
  const script = path.match(/^\\/workers\\/scripts\\/([^/]+)\\/deployments$/)?.[1]
  if (script)
    return ok({ deployments: [{ id: 'd', versions: [{ version_id: worker(script).versionId, percentage: 100 }] }] })
  throw new Error('没有模拟的接口 ' + path)
}
`

/** 代替 pnpm：只接受 wrangler deploy，记下部署的是哪个 Worker；带自定义域名的会接管域名。fail 是没有生效的失败，interrupt 是已经生效却报错。 */
const FAKE_PNPM = `#!/usr/bin/env node
const { randomUUID } = require('node:crypto')
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs')
const args = process.argv.slice(2)
const value = (flag) => args[args.indexOf(flag) + 1]
if (args.slice(2, 5).join(' ') !== 'exec wrangler deploy') process.exit(9)
const jobs = args[1] === '@saas/jobs'
const step = jobs ? 'jobs' : value('--config').includes('front') ? 'front' : 'web'
appendFileSync(process.env.STEPS, step + '\\n')
const state = JSON.parse(readFileSync(process.env.STATE, 'utf8'))
if (state.fail === step) process.exit(1)
const config = jobs ? { name: 'acme-jobs' } : JSON.parse(readFileSync('apps/web/' + value('--config'), 'utf8'))
const versionId = randomUUID()
state.workers[config.name] = { sha: value('--message'), versionId }
if (config.routes) state.owner = config.name
writeFileSync(process.env.STATE, JSON.stringify(state))
if (state.interrupt === step) process.exit(1)
writeFileSync(process.env.WRANGLER_OUTPUT_FILE_PATH, JSON.stringify({ type: 'deploy', worker_name: config.name, version_id: versionId }) + '\\n')
`

/** 目标提交的检出：配置、资源解析结果与构建产物。legacy 为还没有前置的旧提交，域名写在 web。 */
function writeCheckout(root, environment, { main: mainName, front: frontName, legacy }) {
  const routes = [{ pattern: HOST, custom_domain: true }]
  const write = (path, value) => {
    const file = join(root, 'apps/web', path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(value))
  }
  const main = {
    name: mainName,
    version_metadata: { binding: 'CF_VERSION_METADATA' },
    ...(legacy
      ? { routes }
      : { workers_dev: false, preview_urls: false, placement: { mode: 'off' } }),
  }
  write('wrangler.deploy.json', { name: 'web', env: { [environment]: main } })
  write('dist/server/wrangler.json', main)
  if (legacy) return
  const front = {
    name: frontName,
    routes,
    services: [{ binding: 'MAIN', service: main.name }],
  }
  write('wrangler.front.jsonc', { name: 'web-front', env: { [environment]: front } })
  write('dist/front/wrangler.json', front)
}

/** 工作流表达式：只认这几步用到的，出现别的就报错，不静默当成空 */
const expressions = (temp) => ({
  'secrets.CLOUDFLARE_API_TOKEN': 'secret-token',
  'secrets.CLOUDFLARE_ACCOUNT_ID': ACCOUNT,
  'env.DEPLOY_SHA': NEW,
  'runner.temp': temp,
})

const bash = (script, options) =>
  new Promise((done) =>
    execFile('bash', ['-e', '-c', script], options, (error, stdout, stderr) =>
      done({ code: error ? (error.code ?? 1) : 0, output: `${stdout}${stderr}` }),
    ),
  )

/** 工作流里真实的公开地址，三个发布命令都用它 */
const publicUrl = (file) => {
  const { env } = parse(readFileSync(join(ROOT, '.github/workflows', file), 'utf8')).jobs.deploy
  return env.STAGING_URL ?? env.PRODUCTION_URL
}

/**
 * 仓库里真实的两份配置。域名还写在主 Worker 上时，用夹具按搬家后的样子挪到前置；
 * 待 add-front-worker 3.1 搬完，主 Worker 不再对外，下面的 if 不会成立，读的就是真实配置，届时删掉它。
 */
function repositoryConfigs(environment, url) {
  const [main, front] = ['wrangler.jsonc', 'wrangler.front.jsonc'].map((name) =>
    parseJsonc(readFileSync(join(ROOT, 'apps/web', name), 'utf8')),
  )
  const web = main.env[environment]
  if (web.routes || web.workers_dev !== false) {
    front.env[environment].routes = web.routes ?? [
      { pattern: new URL(url).hostname, custom_domain: true },
    ]
    delete web.routes
    Object.assign(web, { workers_dev: false, preview_urls: false })
  }
  return { main, front }
}

/** 按工作流的先后跑到第一处失败为止，与 GitHub Actions 对没有 if 的步骤一致 */
async function release(
  t,
  file,
  environment,
  { owner, legacy = false, fail, interrupt, deny } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'release-workflow-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const [root, temp, bin] = ['target', 'temp', 'bin'].map((name) => join(dir, name))
  for (const path of [root, temp, bin]) mkdirSync(path)
  const main = workerName('wrangler.jsonc', environment)
  const front = workerName('wrangler.front.jsonc', environment)
  writeCheckout(root, environment, { main, front, legacy })
  const state = join(dir, 'state.json')
  const outputs = join(dir, 'outputs')
  writeFileSync(
    state,
    JSON.stringify({
      main,
      owner: { main, front }[owner] ?? owner,
      workers: {
        ...(owner && { [main]: { sha: OLD, versionId: '00000000-0000-4000-8000-000000000001' } }),
        ...(owner === 'front' && {
          [front]: { sha: OLD, versionId: '00000000-0000-4000-8000-000000000002' },
        }),
      },
      fail,
      interrupt,
      deny,
    }),
  )
  const steps = join(dir, 'steps.log')
  const network = join(dir, 'network.mjs')
  writeFileSync(network, FAKE_NETWORK)
  writeFileSync(join(bin, 'pnpm'), FAKE_PNPM)
  chmodSync(join(bin, 'pnpm'), 0o755)

  const known = expressions(temp)
  const resolve = (value) =>
    String(value).replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_match, name) => {
      assert.ok(name in known, `${file}：没有模拟的表达式 ${name}`)
      return known[name]
    })
  const all = parse(readFileSync(join(ROOT, '.github/workflows', file), 'utf8')).jobs.deploy.steps
  const from = all.findIndex((step) => step.name === FIRST)
  const to = all.findIndex((step) => step.name === LAST)
  assert.ok(from >= 0 && to > from, `${file} 缺少「${FIRST}」或「${LAST}」`)
  const executed = () => readFileSync(steps, 'utf8').split('\n').filter(Boolean)
  /** 失败原因解除后重跑整个发布，线上状态沿用上一次留下的 */
  const rerun = () => {
    const { fail: _fail, interrupt: _interrupt, ...left } = JSON.parse(readFileSync(state, 'utf8'))
    writeFileSync(state, JSON.stringify(left))
    return go()
  }
  const go = async () => {
    writeFileSync(steps, '')
    writeFileSync(outputs, '')
    let output = ''
    for (const step of all.slice(from, to + 1)) {
      if (SKIPPED.test(step.name) || SKIPPED.test(step.run)) continue
      if (step.name.startsWith('Migrate')) {
        writeFileSync(steps, `${[...executed(), 'migrate'].join('\n')}\n`)
        continue
      }
      const result = await bash(step.run, {
        cwd: root,
        env: {
          HOME: dir,
          PATH: `${bin}${delimiter}${dirname(process.execPath)}${delimiter}${process.env.PATH}`,
          NODE_OPTIONS: `--import ${network}`,
          STATE: state,
          STEPS: steps,
          GITHUB_OUTPUT: outputs,
          RUNNER_TEMP: temp,
          GITHUB_WORKSPACE: root,
          RELEASE_TOOLS: join(ROOT, 'scripts/production'),
          DEPLOY_SHA: NEW,
          STAGING_URL: `https://${HOST}`,
          PRODUCTION_URL: `https://${HOST}`,
          ...Object.fromEntries(
            Object.entries(step.env ?? {}).map(([key, value]) => [key, resolve(value)]),
          ),
        },
      })
      output += result.output
      assert.doesNotMatch(result.output, /secret-/)
      if (result.code) return { failedAt: step.name, steps: executed(), output, rerun }
    }
    return {
      failedAt: null,
      steps: executed(),
      output,
      firstRelease: readFileSync(outputs, 'utf8').includes('first_release=true'),
      owner: JSON.parse(readFileSync(state, 'utf8')).owner,
      front,
      main,
    }
  }
  return go()
}

for (const [file, environment] of [
  ['deploy-staging.yml', 'staging'],
  ['deploy-production.yml', 'production'],
])
  describe(`${file} 的发布命令实跑`, {
    concurrency: 3,
    skip: !existsSync(join(ROOT, '.github/workflows', file)) && '仓库没有这个工作流',
  }, () => {
    const run = (t, options) => release(t, file, environment, options)
    const DEPLOY = 'Deploy built web and front'

    test('日常：先主 Worker 后前置', async (t) => {
      const done = await run(t, { owner: 'front' })
      assert.equal(done.failedAt, null, done.output)
      assert.deepEqual(done.steps, ['migrate', 'jobs', 'web', 'front'])
    })
    test('首次切换：先前置后主 Worker，域名归前置', async (t) => {
      const done = await run(t, { owner: 'main' })
      assert.equal(done.failedAt, null, done.output)
      assert.deepEqual(done.steps, ['migrate', 'jobs', 'front', 'web'])
      assert.equal(done.owner, done.front)
    })
    test('真正的首次上线：没有主 Worker 也没有域名，先主 Worker 后前置', async (t) => {
      const done = await run(t, {})
      assert.equal(done.failedAt, null, done.output)
      assert.deepEqual(done.steps, ['migrate', 'jobs', 'web', 'front'])
      assert.equal(done.owner, done.front)
      assert.equal(done.firstRelease, true)
    })
    test('首次上线时前置没部署上：不建议回退，重跑接着完成', async (t) => {
      const stopped = await run(t, { fail: 'front' })
      assert.equal(stopped.failedAt, DEPLOY)
      assert.doesNotMatch(stopped.output, /重新发布它/)
      const done = await stopped.rerun()
      assert.equal(done.failedAt, null, done.output)
      assert.deepEqual(done.steps, ['migrate', 'jobs', 'web', 'front'])
    })
    test('首次切换时前置已接管域名却报错：重跑认出它已接住，按日常顺序完成', async (t) => {
      const stopped = await run(t, { owner: 'main', interrupt: 'front' })
      assert.equal(stopped.failedAt, DEPLOY)
      assert.deepEqual(stopped.steps, ['migrate', 'jobs', 'front'])
      const done = await stopped.rerun()
      assert.equal(done.failedAt, null, done.output)
      assert.deepEqual(done.steps, ['migrate', 'jobs', 'web', 'front'])
      assert.equal(done.firstRelease, false)
    })
    test('退回没有前置的旧提交：只部署 web，域名回到 web，核对照常通过', async (t) => {
      const done = await run(t, { owner: 'front', legacy: true })
      assert.equal(done.failedAt, null, done.output)
      assert.deepEqual(done.steps, ['migrate', 'jobs', 'web'])
      assert.equal(done.owner, done.main)
    })
    test('先部署的一步失败：另一个 Worker 不部署，也不进入线上核对', async (t) => {
      const daily = await run(t, { owner: 'front', fail: 'web' })
      assert.equal(daily.failedAt, DEPLOY)
      assert.deepEqual(daily.steps, ['migrate', 'jobs', 'web'])
      const first = await run(t, { owner: 'main', fail: 'front' })
      assert.equal(first.failedAt, DEPLOY)
      assert.deepEqual(first.steps, ['migrate', 'jobs', 'front'])
    })
    test('jobs 部署失败：主 Worker 与前置都不部署', async (t) => {
      const done = await run(t, { owner: 'front', fail: 'jobs' })
      assert.equal(done.failedAt, 'Deploy built jobs')
      assert.deepEqual(done.steps, ['migrate', 'jobs'])
    })
    test('域名归别的 Worker，或令牌缺路由权限：迁移前就停下', async (t) => {
      const taken = await run(t, { owner: 'someone-else' })
      const denied = await run(t, { owner: 'front', deny: '/workers/routes' })
      for (const done of [taken, denied]) {
        assert.equal(done.failedAt, FIRST)
        assert.deepEqual(done.steps, [])
      }
      assert.match(denied.output, /Workers Routes Read/)
    })
    test('接线：工作流里的公开地址、仓库配置里的域名与 MAIN 绑定互相一致', (t) => {
      const url = publicUrl(file)
      if (new URL(url).hostname.endsWith('.invalid')) return t.skip('公开地址还是生成器的占位值')
      const { main, front } = repositoryConfigs(environment, url)
      assert.equal(main.env[environment].vars.APP_URL, url)
      const root = mkdtempSync(join(tmpdir(), 'release-wiring-'))
      t.after(() => rmSync(root, { recursive: true, force: true }))
      mkdirSync(join(root, 'apps/web'), { recursive: true })
      const load = (address, frontConfig) => {
        writeFileSync(join(root, 'apps/web/wrangler.deploy.json'), JSON.stringify(main))
        writeFileSync(join(root, 'apps/web/wrangler.front.jsonc'), JSON.stringify(frontConfig))
        return loadTarget({ root, environment, url: address })
      }
      const target = load(url, front)
      assert.equal(target.structure, 'front')
      assert.ok(target.domains.includes(new URL(url).hostname))
      assert.throws(() => load('https://other.acme.dev', front), /没有公开域名 other\.acme\.dev/)
      const unbound = structuredClone(front)
      unbound.env[environment].services[0].service = 'other'
      assert.throws(() => load(url, unbound), /MAIN 绑定应指向/)
    })
  })
