/**
 * 前置 Worker 与主 Worker 的发布（openspec add-front-worker design §5、§11）。
 *
 *   node scripts/deploy/deploy-web.mjs check  --env <环境> --url <公开地址> [--root <目标检出>]
 *   node scripts/deploy/deploy-web.mjs deploy --env <环境> --url <公开地址> --sha <完整提交> --output-dir <目录> [--root <目标检出>]
 *
 * check：资源解析之后、数据库迁移之前运行。只读核对域名归属与运行位置，有问题就在改动任何东西之前停下。
 * deploy：jobs 部署之后运行。重新查一次归属（check 之后可能有变），按 release-target.mjs 的顺序部署并逐步等健康，
 *   任一步失败即停，并写明线上停在哪、怎么恢复；重跑时按当时的归属重新决定顺序。
 *   两个 Worker 的 wrangler 输出写到 <目录>/wrangler-web.ndjson 与 wrangler-front.ndjson，供 verify-activation.mjs 核对。
 *
 * 凭据只读环境变量 CLOUDFLARE_API_TOKEN 与 CLOUDFLARE_ACCOUNT_ID；wrangler 的输出去掉这两个值后再打印。
 * 退出码：0 成功，1 核对或部署失败，2 用法错误。
 */
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { isMain } from '../lib/is-main.mjs'
import { createCloudflareApi, createCloudflareDnsApi } from './cloudflare-api.mjs'
import { checkPlacement, placementRegion } from './placement.mjs'
import { customDomains, loadTarget, planRelease, ReleaseBlocked } from './release-target.mjs'
import { parseUpload, verifyActivation } from './verify-activation.mjs'
import { waitHealthy } from './wait-healthy.mjs'

const USAGE = `用法：
  node scripts/deploy/deploy-web.mjs check  --env <staging|production> --url <https://公开域名> [--root <目标检出>]
  node scripts/deploy/deploy-web.mjs deploy --env <staging|production> --url <https://公开域名> --sha <40 位提交> --output-dir <目录> [--root <目标检出>]`

const PLAN_LABELS = {
  switch: '首次切换：先部署前置，再部署主 Worker',
  daily: '日常：先部署主 Worker，再部署前置',
  first: '首次上线：先部署主 Worker，再部署前置',
  legacy: '旧结构（目标提交没有前置）：只部署 web，由它取回域名',
}

const REDEPLOY_OLD = '重新发布上一个提交，由旧的 web 取回域名'
/** 失败时线上停在哪、怎么恢复。键为「顺序:失败的一步」。 */
const RECOVERY = {
  'switch:front': `主 Worker 没有改动。域名可能已归前置；网站不正常时${REDEPLOY_OLD}，否则修好后重跑。`,
  'switch:web': `前置已接管域名，主 Worker 可能还是旧版本。网站不正常时${REDEPLOY_OLD}，否则修好后重跑。`,
  'daily:web':
    '前置没有改动，预渲染页照常。按现有流程重新发布上一个提交，让主 Worker 与前置回到同一版本，或修好后重跑。',
  'daily:front':
    '主 Worker 已是新版本，前置可能还是旧版本，页面仍可用。修好后重跑，或重新发布上一个提交让两者一致。',
  'first:web': '前置没有部署，公开域名还没有启用，没有访客受影响。修好后重跑。',
  'first:front': '主 Worker 已部署但没有公开地址；前置或公开域名还没有生效。修好后重跑。',
  'legacy:web': '域名可能仍归前置。修好后重跑，或重新发布回滚前的提交。',
}

export function parseCliArgs(argv) {
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        env: { type: 'string' },
        url: { type: 'string' },
        root: { type: 'string' },
        sha: { type: 'string' },
        'output-dir': { type: 'string' },
      },
    })
  } catch (cause) {
    return { error: `${cause.message}\n${USAGE}` }
  }
  const { values, positionals } = parsed
  const [command, ...rest] = positionals
  if (rest.length || !['check', 'deploy'].includes(command) || !values.env || !values.url)
    return { error: USAGE }
  if (!/^https:\/\/[a-z0-9.-]+$/.test(values.url))
    return { error: `--url 要写成 https://<小写主机名>，不带末尾斜杠、端口或路径\n${USAGE}` }
  if (command === 'deploy' && (!/^[0-9a-f]{40}$/.test(values.sha ?? '') || !values['output-dir']))
    return { error: `deploy 需要 --sha <40 位提交> 与 --output-dir\n${USAGE}` }
  return { command, ...values, outputDir: values['output-dir'] }
}

/** 运行位置核对；写了 off 时不读 Hyperdrive。返回要打印的一行。 */
async function placementLine({ target, environment, api, table }) {
  const { placement, hyperdrive } = target.main
  if (!placement)
    throw new ReleaseBlocked(
      `apps/web/wrangler.jsonc 的 env.${environment} 没有写 placement：写 { "region": "<地区>" }，确实不要放置时写 { "mode": "off" }`,
    )
  if (placementRegion(placement) === 'off') return '主 Worker 不设运行位置，跳过地区比较'
  const hosts = await Promise.all(hyperdrive.map((id) => api.hyperdriveHost(id)))
  const { problem, message } = checkPlacement({ placement, hosts, environment, table })
  if (problem) throw new ReleaseBlocked(problem)
  return message
}

/** 构建产物必须来自同一环境、同一结构；主 Worker 产物若带域名，部署时会从前置抢走它。 */
function checkArtifacts(root, target) {
  const read = (path) => {
    const file = join(root, 'apps', 'web', path)
    if (!existsSync(file)) throw new ReleaseBlocked(`找不到 apps/web/${path}：先构建 web`)
    return JSON.parse(readFileSync(file, 'utf8'))
  }
  const same = (a, b) => [...a].sort().join() === [...b].sort().join()
  const problems = []
  const main = read('dist/server/wrangler.json')
  if (main.name !== target.main.name)
    problems.push(
      `主 Worker 构建产物是 ${main.name}，应为 ${target.main.name}：核对 CLOUDFLARE_ENV`,
    )
  if (target.structure === 'legacy') {
    if (!same(customDomains(main.routes), target.domains))
      problems.push('web 构建产物里的域名与配置不同，重新构建')
  } else {
    const front = read('dist/front/wrangler.json')
    if (main.routes?.length) problems.push('主 Worker 构建产物带有 routes，会抢走前置的域名')
    if (placementRegion(main.placement) !== placementRegion(target.main.placement))
      problems.push('主 Worker 构建产物的运行位置与配置不同，重新构建')
    if (
      front.name !== target.front.name ||
      front.services?.find((item) => item.binding === 'MAIN')?.service !== target.main.name ||
      !same(customDomains(front.routes), target.domains)
    )
      problems.push('前置构建产物的名称、MAIN 绑定或域名与配置不同，重新构建')
  }
  if (problems.length) throw new ReleaseBlocked(problems)
}

/** 首次切换时旧主 Worker 不认识前置，健康接口没有 front 字段，只能确认经公开地址首页与健康接口都正常。 */
async function waitServing(url, { fetch, attempts, intervalMs }) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const get = (path) =>
        fetch(`${url}${path}`, { redirect: 'manual', signal: AbortSignal.timeout(10_000) })
      const home = await get('/')
      const health = await get('/api/health')
      if (home.status < 400 && health.status === 200) return true
    } catch {
      // 不输出网络异常与响应正文
    }
    if (attempt < attempts) await sleep(intervalMs)
  }
  return false
}

/** 运行 wrangler deploy，逐行去掉凭据后打印；返回退出码。 */
export function runWrangler({ root, config, sha, output, env, log, spawn: run = spawn }) {
  const child = run(
    'pnpm',
    [
      '--filter',
      '@saas/web',
      'exec',
      'wrangler',
      'deploy',
      '--config',
      config,
      '--no-bundle',
      '--no-x-provision',
      '--message',
      sha,
    ],
    {
      cwd: root,
      env: { ...env, WRANGLER_OUTPUT_FILE_PATH: output },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  const secrets = [env.CLOUDFLARE_API_TOKEN, env.CLOUDFLARE_ACCOUNT_ID].filter(Boolean)
  const print = (line) =>
    log(secrets.reduce((text, secret) => text.replaceAll(secret, '***'), line))
  createInterface({ input: child.stdout }).on('line', print)
  createInterface({ input: child.stderr }).on('line', print)
  return new Promise((done) => {
    child.on('error', () => done(1))
    child.on('close', (code) => done(code ?? 1))
  })
}

/**
 * 运行 check 或 deploy，返回退出码。依赖全部可注入：`fetch` 同时用于 Cloudflare 接口与公开地址，
 * `wrangler` 代替真实部署，`wait` 覆盖各处轮询的次数与间隔。
 */
export async function run({
  argv,
  env = {},
  root: defaultRoot,
  toolsRoot = defaultRoot,
  fetch = globalThis.fetch,
  wrangler = runWrangler,
  table,
  wait = {},
  log = console.log,
  error = console.error,
}) {
  const options = parseCliArgs(argv)
  if (options.error) {
    error(options.error)
    return 2
  }
  const { command, env: environment, url, sha } = options
  const root = options.root ? resolve(options.root) : defaultRoot
  let api
  let target
  let plan
  try {
    const token = env.CLOUDFLARE_API_TOKEN
    api = createCloudflareApi({ token, accountId: env.CLOUDFLARE_ACCOUNT_ID, fetch })
    target = loadTarget({ root, environment, url, toolsRoot })
    plan = await planRelease({ target, api, dns: createCloudflareDnsApi({ token, fetch }) })
    const lines = [`发布顺序（env.${environment}）：${PLAN_LABELS[plan]}`]
    if (command === 'check' && target.structure === 'front')
      lines.push(await placementLine({ target, environment, api, table }))
    for (const line of lines) log(line)
    if (command === 'check') {
      if (env.GITHUB_STEP_SUMMARY)
        appendFileSync(env.GITHUB_STEP_SUMMARY, `${lines.map((line) => `- ${line}`).join('\n')}\n`)
      return 0
    }
    checkArtifacts(root, target)
  } catch (cause) {
    for (const line of cause.message.split('\n')) error(`::error::${line}`)
    error(
      command === 'check'
        ? '发布前核对未通过，数据库与线上 Worker 都没有改动。'
        : '前置与主 Worker 都没有部署；数据库迁移与 jobs 若已执行，不受影响，修好后重跑即可。',
    )
    return 1
  }

  const outputs = Object.fromEntries(
    ['web', 'front'].map((label) => [
      label,
      join(resolve(options.outputDir), `wrangler-${label}.ndjson`),
    ]),
  )
  // wrangler 往输出文件末尾追加：先删掉上一次的，避免把旧版本当成这次的
  for (const path of Object.values(outputs)) rmSync(path, { force: true })

  const deployWorker = async (label) => {
    log(`部署${label === 'front' ? `前置 ${target.front.name}` : `主 Worker ${target.main.name}`}`)
    const config = label === 'front' ? 'dist/front/wrangler.json' : 'dist/server/wrangler.json'
    const code = await wrangler({ root, config, sha, output: outputs[label], env, log })
    return code === 0
  }
  const healthy = async (front) =>
    (await waitHealthy(`${url}/api/health`, sha, {
      front,
      fetch,
      write: error,
      ...wait.health,
    })) === 0
  const active = async (label, domains = []) =>
    (await verifyActivation({
      api,
      uploads: { [label]: parseUpload(readFileSync(outputs[label], 'utf8'), label) },
      domains,
      fetch,
      write: error,
      ...wait.activation,
    })) === 0
  const serving = () =>
    waitServing(url, { fetch, attempts: 24, intervalMs: 5_000, ...wait.serving })

  const steps = {
    switch: [
      ['front', async () => (await active('front', target.domains)) && serving()],
      ['web', () => healthy(true)],
    ],
    daily: [
      ['web', () => healthy(false)],
      ['front', () => healthy(true)],
    ],
    // 域名还没启用、主 Worker 没有公开地址，部署前置之前只能核对控制面
    first: [
      ['web', () => active('web')],
      ['front', () => healthy(true)],
    ],
    legacy: [['web', () => healthy(false)]],
  }[plan]
  for (const [label, confirm] of steps) {
    let ok = false
    try {
      ok = (await deployWorker(label)) && (await confirm())
    } catch (cause) {
      error(`::error::${cause.message}`)
    }
    if (!ok) {
      error(
        `::error::${label === 'front' ? '前置' : '主'} Worker 部署或核对失败，已停止。${RECOVERY[`${plan}:${label}`]}`,
      )
      return 1
    }
  }
  log('前置与主 Worker 部署完成')
  return 0
}

if (isMain(import.meta.url)) {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  process.exitCode = await run({ argv: process.argv.slice(2), env: process.env, root })
}
