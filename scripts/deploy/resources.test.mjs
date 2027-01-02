import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readSourcesDoc } from '../growth/lib/manifest.mjs'
import { parseJsonc } from '../production/check-wrangler-envs.mjs'
import { DEPLOY_CONFIG, parseArgs, run } from './resources.mjs'
import { fakeCloudflare, generatedTexts, wranglerText } from './test-fixtures.mjs'

const CREDS = { CLOUDFLARE_API_TOKEN: 'tok', CLOUDFLARE_ACCOUNT_ID: 'acct' }
const SECRET_URL = 'postgres://app:s3cr3t-pass@db.example.com/saas_staging'

/** 在临时 Git 仓库中放入 wrangler 配置与本仓库的 .gitignore，并提交，便于检查工作树。 */
function repo(texts = { web: wranglerText('web'), jobs: wranglerText('jobs') }) {
  const root = mkdtempSync(join(tmpdir(), 'deploy-resources-'))
  for (const app of ['web', 'jobs']) {
    mkdirSync(join(root, 'apps', app), { recursive: true })
    writeFileSync(join(root, 'apps', app, 'wrangler.jsonc'), texts[app])
  }
  copyFileSync(new URL('../../.gitignore', import.meta.url), join(root, '.gitignore'))
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  git('init', '-q')
  git('add', '.')
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'init')
  return { root, status: () => git('status', '--porcelain') }
}

async function exec(root, argv, { env = CREDS, fake } = {}) {
  const out = []
  const err = []
  const code = await run({
    root,
    argv,
    env,
    fetch: fake?.fetch ?? (() => assert.fail('unexpected fetch')),
    log: (line) => out.push(line),
    error: (line) => err.push(line),
  })
  return { code, out: out.join('\n'), err: err.join('\n'), all: [...out, ...err].join('\n') }
}

const deployConfig = (root, app) =>
  JSON.parse(readFileSync(join(root, 'apps', app, DEPLOY_CONFIG), 'utf8'))
const creates = (fake) => fake.calls.filter((call) => call.method === 'POST')
const hyperdrives = (prefix, environment) => [
  { id: 'hd-plain', name: `${prefix}hyperdrive-${environment}` },
  { id: 'hd-cached', name: `${prefix}hyperdrive-cached-${environment}` },
]

test('arguments: --env is required and --create-hyperdrive needs --apply', () => {
  assert.deepEqual(parseArgs(['--env', 'staging', '--apply']).apply, true)
  assert.equal(parseArgs(['--', '--env=production']).env, 'production')
  assert.throws(() => parseArgs([]), /缺少 --env/)
  assert.throws(() => parseArgs(['--env', 'staging', '--force']), /未知参数/)
  assert.throws(() => parseArgs(['--env', 'staging', '--create-hyperdrive']), /--apply/)
})

test('--root points the release-tools copy at the target checkout', async () => {
  assert.equal(parseArgs(['--env', 'staging', '--root=/x']).root, '/x')
  assert.throws(() => parseArgs(['--env', 'staging', '--root']), /--root/)
  const target = repo()
  const tools = mkdtempSync(join(tmpdir(), 'deploy-resources-tools-'))
  const result = await exec(tools, ['--env', 'staging', '--root', target.root], { env: {} })
  assert.equal(result.code, 0, result.all)
  assert.equal(
    deployConfig(target.root, 'jobs').env.staging.kv_namespaces[0].id,
    'f4d49b7c082b4f01ae20335683d3a21b',
  )
  assert.equal(existsSync(join(tools, 'apps')), false)
  assert.equal(target.status(), '')
})

test('fully pinned template staging makes no API call and needs no credentials', async () => {
  const { root, status } = repo()
  const result = await exec(root, ['--env', 'staging'], { env: {} })
  assert.equal(result.code, 0, result.all)
  assert.match(result.out, /KV CACHE\s+cache-staging\s+已固定\s+f4d49b7c082b4f01ae20335683d3a21b/)
  const web = deployConfig(root, 'web')
  assert.equal(web.env.staging.kv_namespaces[0].id, 'f4d49b7c082b4f01ae20335683d3a21b')
  assert.equal(web.env.staging.hyperdrive[1].id, 'ad4f2267382b427fbdd2ffe60d3a64de')
  // 公开地址开关与运行位置原样带进部署配置
  const { workers_dev, preview_urls, placement } = web.env.staging
  assert.deepEqual(
    { workers_dev, preview_urls, placement },
    {
      workers_dev: false,
      preview_urls: false,
      placement: parseJsonc(wranglerText('web')).env.staging.placement,
    },
  )
  assert.equal(
    deployConfig(root, 'jobs').env.staging.queues.consumers[1].dead_letter_queue,
    'events-dlq-staging',
  )
  assert.equal(status(), '')
  // --apply 同样不调用 API
  assert.equal((await exec(root, ['--env', 'staging', '--apply'], { env: {} })).code, 0)
})

test('模板预发地址处处一致：web、jobs、前置域名、流水线、文件桶跨域与增长数据源', () => {
  const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')
  const appUrl = (app) => parseJsonc(read(`apps/${app}/wrangler.jsonc`)).env.staging.vars.APP_URL
  const url = appUrl('web')
  assert.equal(appUrl('jobs'), url, 'apps/jobs/wrangler.jsonc 的预发 APP_URL 要与 web 相同')
  const { routes } = parseJsonc(read('apps/web/wrangler.front.jsonc')).env.staging
  assert.ok(
    routes.some(({ pattern }) => `https://${pattern}` === url),
    `wrangler.front.jsonc 的预发 routes 要有 ${url} 的域名`,
  )
  assert.equal(
    /STAGING_URL: (\S+)/.exec(read('.github/workflows/deploy-staging.yml'))?.[1],
    url,
    'deploy-staging.yml 的 STAGING_URL 要与预发 APP_URL 相同',
  )
  for (const rule of JSON.parse(read('scripts/deploy/files-cors.json')).rules)
    assert.ok(
      rule.allowed.origins.includes(url),
      `files-cors.json 要允许 ${url}，否则预发页面传不了文件`,
    )
  const { staging } = readSourcesDoc(read('docs/growth-sources.md')).environments
  assert.equal(staging.appUrl, url, '重跑 pnpm growth:provision --apply 更新 growth-sources.md')
  assert.ok(Object.hasOwn(staging.plausible.sites, new URL(url).host))
})

test('new project plan lists what is missing and creates nothing', async () => {
  const { root, status } = repo(generatedTexts())
  const fake = fakeCloudflare()
  const result = await exec(root, ['--env', 'staging'], { fake })
  assert.equal(result.code, 1)
  assert.match(result.out, /KV CACHE\s+acme-cache-staging\s+待创建/)
  assert.match(result.out, /R2 acme-files-staging\s+acme-files-staging\s+待创建/)
  assert.match(result.out, /队列 acme-events-dlq-staging\s+acme-events-dlq-staging\s+待创建/)
  assert.match(result.out, /Hyperdrive HYPERDRIVE\s+acme-hyperdrive-staging\s+不能自动创建/)
  assert.match(result.err, /--apply/)
  assert.equal(creates(fake).length, 0)
  assert.equal(existsSync(join(root, 'apps', 'web', DEPLOY_CONFIG)), false)
  assert.equal(status(), '')
})

test('missing credentials explain the token permissions', async () => {
  const { root } = repo(generatedTexts())
  const result = await exec(root, ['--env', 'staging', '--apply'], { env: {} })
  assert.equal(result.code, 1)
  assert.match(result.out, /待查找（缺少凭据）/)
  assert.match(result.err, /Workers KV Storage Write/)
  assert.match(result.err, /Queues Write/)
  assert.match(result.err, /Hyperdrive Read/)
  assert.doesNotMatch(result.err, /Hyperdrive Write/)
})

test('production 缺 Hyperdrive 时指向正式数据库手册', async () => {
  const { root } = repo(generatedTexts())
  const result = await exec(root, ['--env', 'production'], { fake: fakeCloudflare() })
  assert.equal(result.code, 1)
  assert.match(result.err, /Hyperdrive HYPERDRIVE：期望名称 acme-hyperdrive-production/)
  assert.match(result.err, /production-neon\.md §3a/)
  assert.doesNotMatch(result.err, /staging-neon/)
})

test('first apply creates KV, R2 and queues in order, fails on Hyperdrive, then reruns cleanly', async () => {
  const { root, status } = repo(generatedTexts())
  const fake = fakeCloudflare()
  const first = await exec(root, ['--env', 'staging', '--apply'], { fake })
  assert.equal(first.code, 1)
  assert.deepEqual(
    creates(fake).map((call) => call.body.title ?? call.body.name ?? call.body.queue_name),
    [
      'acme-cache-staging',
      'acme-files-staging',
      'acme-events-dlq-staging',
      'acme-email-staging',
      'acme-events-staging',
    ],
  )
  assert.match(first.err, /Hyperdrive HYPERDRIVE：期望名称 acme-hyperdrive-staging/)
  assert.match(first.err, /--create-hyperdrive/)
  assert.match(first.err, /staging-neon\.md §3/)
  assert.equal(existsSync(join(root, 'apps', 'web', DEPLOY_CONFIG)), false)

  // 维护者在控制台建好 Hyperdrive 后重跑：沿用已建资源，不再创建
  fake.state.hyperdrive.push(...hyperdrives('acme-', 'staging'))
  const before = creates(fake).length
  const second = await exec(root, ['--env', 'staging', '--apply'], { fake })
  assert.equal(second.code, 0, second.all)
  assert.equal(creates(fake).length, before)
  assert.match(second.out, /KV CACHE\s+acme-cache-staging\s+按名称找到/)
  const kvId = fake.state.kv[0].id
  for (const app of ['web', 'jobs']) {
    const config = deployConfig(root, app)
    assert.equal(config.env.staging.kv_namespaces[0].id, kvId)
    assert.deepEqual(
      config.env.staging.hyperdrive.map((item) => item.id),
      ['hd-plain', 'hd-cached'],
    )
  }
  const web = deployConfig(root, 'web')
  assert.equal(web.env.staging.vars.R2_ACCOUNT_ID, 'acct')
  assert.equal(web.env.staging.vars.AI_GATEWAY_ACCOUNT_ID, 'acct')
  // 生成配置之外不改动任何已跟踪文件
  assert.equal(status(), '')
  assert.match(second.out, /env\.staging\.kv_namespaces: \[\{ "binding": "CACHE", "id": "/)
})

test('an interrupted apply resumes without creating duplicates', async () => {
  const { root } = repo(generatedTexts())
  const seed = { hyperdrive: hyperdrives('acme-', 'staging') }
  const broken = fakeCloudflare(seed, { failAfterCreates: 2 })
  const first = await exec(root, ['--env', 'staging', '--apply'], { fake: broken })
  assert.equal(first.code, 1)
  assert.match(first.err, /HTTP 500/)
  assert.match(first.err, /本次已创建（下次运行会沿用）：acme-cache-staging、acme-files-staging/)
  const fake = fakeCloudflare(broken.state)
  const second = await exec(root, ['--env', 'staging', '--apply'], { fake })
  assert.equal(second.code, 0, second.all)
  assert.deepEqual(
    creates(fake).map((call) => call.body.queue_name),
    ['acme-events-dlq-staging', 'acme-email-staging', 'acme-events-staging'],
  )
  for (const kind of ['kv', 'r2', 'queue']) {
    const names = fake.state[kind].map((item) => item.title ?? item.name ?? item.queue_name)
    assert.equal(new Set(names).size, names.length, kind)
  }
})

test('创建前核对第三方登录的密钥名称：本地补齐资源时缺了也不创建；旧结构不核对', async () => {
  const front = (root, provider) => {
    writeFileSync(join(root, 'apps/web/wrangler.front.jsonc'), wranglerText('web'))
    writeFileSync(
      join(root, 'template.config.ts'),
      `export default { auth: { oauth: ['${provider}'] } }\n`,
    )
  }
  for (const argv of [
    ['--env', 'staging', '--apply'],
    ['--env', 'production', '--apply', '--allow-production'],
  ]) {
    const { root } = repo(generatedTexts())
    front(root, 'google')
    const fake = fakeCloudflare()
    const stopped = await exec(root, argv, { fake })
    assert.equal(stopped.code, 1)
    // 替身对没有模拟的密钥接口返回 404，即主 Worker 还不存在
    assert.match(stopped.err, /还不存在，没有第三方登录的密钥 GOOGLE_CLIENT_ID/)
    assert.match(stopped.err, /没有创建任何资源/)
    assert.equal(creates(fake).length, 0)
    assert.equal(existsSync(join(root, 'apps', 'web', DEPLOY_CONFIG)), false)
  }
})

test('production never creates without --allow-production (template placeholders, task 1.5)', async () => {
  const { root, status } = repo()
  const fake = fakeCloudflare()
  const result = await exec(root, ['--env', 'production', '--apply'], { fake })
  assert.equal(result.code, 1)
  assert.equal(creates(fake).length, 0)
  assert.match(result.out, /模式：plan（production 未开启创建）/)
  assert.match(result.out, /KV CACHE\s+cache-production\s+待创建/)
  assert.match(
    result.out,
    /Hyperdrive HYPERDRIVE_CACHED\s+hyperdrive-cached-production\s+不能自动创建/,
  )
  assert.match(result.err, /--apply --allow-production/)
  assert.equal(status(), '')
})

test('production with a read-only token resolves complete resources without writes', async () => {
  const { root } = repo(generatedTexts())
  const seed = {
    kv: [{ id: 'kv-prod', title: 'acme-cache-production' }],
    r2: [{ name: 'acme-files-production' }],
    queue: ['email', 'events', 'events-dlq'].map((name) => ({
      queue_id: `q-${name}`,
      queue_name: `acme-${name}-production`,
    })),
    hyperdrive: hyperdrives('acme-', 'production'),
  }
  const fake = fakeCloudflare(seed, {
    deny: { 'kv:create': 403, 'r2:create': 403, 'queue:create': 403, 'hyperdrive:create': 403 },
  })
  const result = await exec(root, ['--env', 'production'], { fake })
  assert.equal(result.code, 0, result.all)
  assert.equal(creates(fake).length, 0)
  assert.equal(deployConfig(root, 'jobs').env.production.kv_namespaces[0].id, 'kv-prod')
})

test('--create-hyperdrive creates both configs and never prints the connection string', async () => {
  const { root } = repo(generatedTexts())
  const fake = fakeCloudflare()
  const env = { ...CREDS, HYPERDRIVE_APP_URL: SECRET_URL }
  const argv = ['--env', 'production', '--apply', '--allow-production', '--create-hyperdrive']
  const result = await exec(root, argv, { env, fake })
  assert.equal(result.code, 0, result.all)
  const bodies = creates(fake)
    .filter((call) => call.kind === 'hyperdrive')
    .map((call) => call.body)
  assert.deepEqual(
    bodies.map((body) => [body.name, body.caching]),
    [
      ['acme-hyperdrive-production', { disabled: true }],
      ['acme-hyperdrive-cached-production', { disabled: false, max_age: 60 }],
    ],
  )
  assert.equal(bodies[0].origin.password, 's3cr3t-pass')
  assert.doesNotMatch(result.all, /s3cr3t|db\.example/)
  for (const app of ['web', 'jobs'])
    assert.doesNotMatch(readFileSync(join(root, 'apps', app, DEPLOY_CONFIG), 'utf8'), /s3cr3t/)

  // 缺少连接串时在任何 API 调用前失败
  const missing = await exec(root, argv, { fake: fakeCloudflare() })
  assert.equal(missing.code, 1)
  assert.match(missing.err, /HYPERDRIVE_APP_URL/)
})

test('a token without queue permission fails and writes no deploy config', async () => {
  const { root } = repo(generatedTexts())
  const fake = fakeCloudflare(
    { hyperdrive: hyperdrives('acme-', 'staging') },
    { deny: { 'queue:create': 403 } },
  )
  const result = await exec(root, ['--env', 'staging', '--apply'], { fake })
  assert.equal(result.code, 1)
  assert.match(result.err, /Queues 创建被拒绝（HTTP 403）：API 令牌缺少「Queues Write」权限/)
  assert.equal(existsSync(join(root, 'apps', 'jobs', DEPLOY_CONFIG)), false)
})

test('duplicate names stop the run and list every id', async () => {
  const { root } = repo(generatedTexts())
  const fake = fakeCloudflare({
    hyperdrive: [
      { id: 'dup-1', name: 'acme-hyperdrive-staging' },
      { id: 'dup-2', name: 'acme-hyperdrive-staging' },
    ],
  })
  const result = await exec(root, ['--env', 'staging', '--apply'], { fake })
  assert.equal(result.code, 1)
  assert.match(result.err, /acme-hyperdrive-staging 对应多个资源（dup-1、dup-2）/)
  assert.equal(creates(fake).length, 0)
})

test('--verify checks pinned ids and only warns about unconventional names', async () => {
  const { root } = repo()
  const seed = {
    kv: [{ id: 'f4d49b7c082b4f01ae20335683d3a21b', title: 'saas-staging-cache' }],
    r2: [{ name: 'files-staging' }],
    queue: ['email', 'events', 'events-dlq'].map((name) => ({
      queue_id: name,
      queue_name: `${name}-staging`,
    })),
    hyperdrive: [{ id: 'b3a797e705e849a196a4f7fcaf887293', name: 'saas-staging-neon' }],
  }
  const result = await exec(root, ['--env', 'staging', '--verify'], { fake: fakeCloudflare(seed) })
  assert.equal(result.code, 1)
  assert.match(result.out, /实际名称 saas-staging-cache 与约定名称 cache-staging 不一致/)
  assert.match(result.err, /ad4f2267382b427fbdd2ffe60d3a64de 在账号中不存在/)
})

test('mismatched pinned ids are configuration errors', async () => {
  const texts = { web: wranglerText('web'), jobs: wranglerText('jobs') }
  const split = repo({
    ...texts,
    jobs: texts.jobs.replace(
      'f4d49b7c082b4f01ae20335683d3a21b',
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    ),
  })
  const result = await exec(split.root, ['--env', 'staging'])
  assert.equal(result.code, 1)
  assert.match(result.err, /不同的 ID/)
})

/** 正文发到一半连接断开 */
const cutBody = () =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"success":true,"result":['))
        controller.error(new TypeError('terminated', { cause: { code: 'ECONNRESET' } }))
      },
    }),
  )

test('资源清单读到残缺内容：--apply 停下，不创建任何资源', async () => {
  const { root } = repo(generatedTexts())
  for (const [label, path] of [
    ['KV', '/storage/kv/namespaces'],
    ['R2', '/r2/buckets'],
    ['Queues', '/queues'],
    ['Hyperdrive', '/hyperdrive/configs'],
  ]) {
    const r2 = label === 'R2'
    const list = (items, result_info) =>
      JSON.stringify({ success: true, result: r2 ? { buckets: items } : items, result_info })
    for (const body of [
      cutBody,
      () => new Response(''),
      () => new Response('<html>'),
      () => new Response('{"success":true}'),
      () => new Response('{"success":true,"result":null}'),
      () => new Response('{"success":true,"result":{}}'),
      () => new Response(list([{}])),
      () =>
        new Response(list([{ id: ' ', title: ' ', name: ' ', queue_id: ' ', queue_name: ' ' }])),
      // 空页，但分页信息说还有
      // 条数与内容不符；R2 缺必有的分页信息
      () => new Response(list([], r2 ? undefined : { count: 1 })),
      () => new Response(list([], r2 ? { cursor: 'more', total_count: 1 } : { total_count: 1 })),
    ]) {
      const fake = fakeCloudflare()
      const methods = []
      const result = await exec(root, ['--env', 'staging', '--apply'], {
        fake: {
          fetch: async (input, init) => {
            methods.push(init.method)
            return new URL(input).pathname.endsWith(path) ? body() : fake.fetch(input, init)
          },
        },
      })
      assert.equal(result.code, 1, result.all)
      assert.match(result.err, new RegExp(`^${label} 列表失败：(返回内容不完整|分页)`))
      assert.ok(methods.every((method) => method === 'GET'))
    }
  }
})

test('清单说过还有下一页而那一页是空的：--apply 停下，不创建任何资源', async () => {
  const { root } = repo(generatedTexts())
  const fake = fakeCloudflare()
  const methods = []
  const result = await exec(root, ['--env', 'staging', '--apply'], {
    fake: {
      fetch: async (input, init) => {
        methods.push(init.method)
        const url = new URL(input)
        if (!url.pathname.endsWith('/storage/kv/namespaces')) return fake.fetch(input, init)
        return Response.json(
          url.searchParams.get('page') === '1'
            ? {
                success: true,
                result: [{ id: 'other', title: 'other' }],
                result_info: { page: 1, per_page: 1, count: 1, total_pages: 2 },
              }
            : { success: true, result: [], result_info: { page: 2, per_page: 1 } },
        )
      },
    },
  })
  assert.equal(result.code, 1, result.all)
  assert.match(result.err, /^KV 列表失败：分页不完整/)
  assert.ok(methods.every((method) => method === 'GET'))
})
