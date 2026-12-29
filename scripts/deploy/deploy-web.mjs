/**
 * 计数、前置与主 Worker 的发布（openspec add-front-worker design §5、§11）。
 *
 *   node scripts/deploy/deploy-web.mjs check       --env <环境> --url <公开地址> [--root <目标检出>]
 *   node scripts/deploy/deploy-web.mjs check-build --env <环境> --url <公开地址> [--root <目标检出>]
 *   node scripts/deploy/deploy-web.mjs deploy      --env <环境> --url <公开地址> --sha <完整提交> --output-dir <目录> [--root <目标检出>]
 *
 * check：资源解析之后、数据库迁移之前运行。只读核对域名归属、运行位置、第三方登录与前置的密钥名称，有问题就在改动数据库与线上 Worker 之前停下。
 *   首次切换不能同时打开运行位置：两件事一起做，出问题时分不清是哪一步引起的。deploy 会再判断一次。
 * check-build：构建之后立即运行，不联网，只需要 CLOUDFLARE_ACCOUNT_ID。核对网站各 Worker 产物的环境、名称、路由、运行位置与绑定和配置一致，
 *   以及 jobs 要上传的入口文件存在、解析后的配置是本环境的程序和账号；
 *   deploy 临部署前会再核对一次，但那时迁移与 jobs 已经执行。
 * deploy：jobs 部署之后运行。重新读一次归属，按 release-target.mjs 的表决定顺序；每次部署前紧挨着再核对一次归属、路由和 DNS，
 *   任一步失败或超时即停，不再写入。中断后重跑即可继续：顺序只看当时的归属，不另存进度。
 *   各 Worker 的 wrangler 输出写到 <目录>/wrangler-{limiter,web,front}.ndjson，供 verify-activation.mjs 核对。
 *
 * 凭据只读环境变量 CLOUDFLARE_API_TOKEN 与 CLOUDFLARE_ACCOUNT_ID。日志是白名单：固定步骤名、退出码、校验过格式的版本 ID 与提交、
 * 公开域名、已登记地区与 Cloudflare 数字错误码；不转发 wrangler 原文、异常正文和接口正文。
 * 退出码：0 成功，1 核对或部署失败，2 用法错误。
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs, stripVTControlCharacters } from 'node:util'
import { demoFiles } from '../../apps/web/scripts/check-demo-artifact.mjs'
import { isMain } from '../lib/is-main.mjs'
import { createCloudflareApi } from './cloudflare-api.mjs'
import { mainBindingProblem } from './front-binding.mjs'
import { limiterBindingProblem } from './limiter-binding.mjs'
import { oauthSecretsLine } from './oauth-secrets.mjs'
import { checkPlacement, configuredRegion } from './placement.mjs'
import {
  errorText,
  FRONT_COMMIT_HEADER,
  FRONT_CONFIG,
  inspectDomains,
  inspectMain,
  JOBS_CONFIG,
  loadTarget,
  mainEntries,
  ReleaseBlocked,
  readConfig,
  readJson,
  releaseOrder,
  routeList,
  servingProblem,
} from './release-target.mjs'
import { parseUpload, verifyActivation } from './verify-activation.mjs'
import { waitHealthy } from './wait-healthy.mjs'

const USAGE = `用法：
  node scripts/deploy/deploy-web.mjs check       --env <staging|production> --url <https://公开域名> [--root <目标检出>]
  node scripts/deploy/deploy-web.mjs check-build --env <staging|production> --url <https://公开域名> [--root <目标检出>]
  node scripts/deploy/deploy-web.mjs deploy      --env <staging|production> --url <https://公开域名> --sha <40 位提交> --output-dir <目录> [--root <目标检出>]`

const COMMANDS = ['check', 'check-build', 'deploy']

/** 单次 wrangler deploy 的时限：正常几十秒，超过说明卡住了 */
export const WRANGLER_TIMEOUT_MS = 10 * 60_000
/** 部署前置后，每个域名连续这么多次由本次前置回应才算接住 */
const PROOF_ROUNDS = 3

const PLAN_LABELS = {
  first: '首次上线：先部署主 Worker，再部署前置',
  switch: '首次切换：有域名还归主 Worker，先部署前置，再部署主 Worker',
  daily: '日常：先部署主 Worker，再部署前置',
  repair: '前置还没有接住全部域名：先部署前置，再部署主 Worker',
  legacy: '旧结构（目标提交没有前置）：只部署 web，由它取回域名',
}

/** 能部署的 Worker：日志里的名称与构建产物目录 */
const WORKERS = {
  limiter: { step: '计数 Worker', target: 'limiter', dist: 'limiter' },
  web: { step: '主 Worker', target: 'main', dist: 'server' },
  front: { step: '前置', target: 'front', dist: 'front' },
}

/** 失败时线上可能停在哪。键为「顺序:失败的一步」；写入可能已生效而命令仍报错，所以只说「可能」。 */
const STATE = {
  limiter: '主 Worker 与前置都没有改动，网站照常；计数 Worker 可能已是新版本。',
  'first:web': '前置没有改动，公开域名还没有启用。',
  'first:front': '主 Worker 已部署、没有公开地址；公开域名可能已部分生效。',
  'switch:front': '主 Worker 没有改动；域名可能已部分或全部归前置。',
  'switch:web': '域名已归前置；主 Worker 可能是旧版本，也可能已是新版本。',
  'daily:web': '前置没有改动，预渲染页照常；主 Worker 可能已是新版本，动态页面可能受影响。',
  'daily:front': '主 Worker 已是新版本；前置可能是旧版本，也可能已是新版本。',
  'repair:front': '主 Worker 没有改动；前置可能还没有接住全部域名。',
  'repair:web': '前置已接住全部域名；主 Worker 可能是旧版本，也可能已是新版本。',
  'legacy:web': '域名可能仍归前置，也可能已回到 web。',
}
const RERUN = '处理上面的问题后重跑本次发布即可继续：会重新读取域名归属，再决定先部署哪一个。'
/** 首次上线没有可退的提交，不写这句。生产的回退门禁只查数据库的迁移记录，健康接口不通时也能退。 */
const RETREAT =
  '一时修不好，而此前有正常发布过的提交，可以重新发布它，Worker 和域名会一起换回去；发布前会先核对数据库迁移能否兼容。'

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
  } catch {
    // 解析异常会带原参数，不回显
    return { error: USAGE }
  }
  const { values, positionals } = parsed
  const [command, ...rest] = positionals
  if (rest.length || !COMMANDS.includes(command) || !values.env || !values.url)
    return { error: USAGE }
  if (!/^[a-z0-9-]+$/.test(values.env)) return { error: USAGE }
  if (!/^https:\/\/[a-z0-9.-]+$/.test(values.url))
    return { error: `--url 要写成 https://<小写主机名>，不带末尾斜杠、端口或路径\n${USAGE}` }
  if (command === 'deploy' && (!/^[0-9a-f]{40}$/.test(values.sha ?? '') || !values['output-dir']))
    return { error: `deploy 需要 --sha <40 位提交> 与 --output-dir\n${USAGE}` }
  return { command, ...values, outputDir: values['output-dir'] }
}

/** 首次切换不能同时打开运行位置。check 与 deploy 都要过：构建期间域名可能回到旧主 Worker，顺序会从日常变成首次切换。 */
function requireSwitchPlacement({ target, environment, plan }) {
  const { placement } = target.main
  if (plan === 'switch' && placement && configuredRegion(placement) !== 'off')
    throw new ReleaseBlocked(
      `域名还归旧结构的主 Worker，首次切换不能同时打开运行位置：先把 apps/web/wrangler.jsonc 的 env.${environment}.placement 写成 { "mode": "off" } 发布一次，核对正常后再单独发布写了地区的提交`,
    )
}

/** 运行位置核对；写了 off 时不读 Hyperdrive。返回要打印的一行。 */
async function placementLine({ target, environment, api, table }) {
  const { placement, hyperdrive } = target.main
  if (!placement)
    throw new ReleaseBlocked(
      `apps/web/wrangler.jsonc 的 env.${environment} 没有写 placement：写 { "region": "<地区>" }，确实不要放置时写 { "mode": "off" }`,
    )
  if (configuredRegion(placement) === 'off') return '主 Worker 不设运行位置，跳过地区比较'
  const hosts = await Promise.all(hyperdrive.map((id) => api.hyperdriveHost(id)))
  const { problem, message } = checkPlacement({ placement, hosts, environment, table })
  if (problem) throw new ReleaseBlocked(problem)
  return message
}

/** 前置在 secrets.required 登记的密钥都已录入；漏了时前置部署会失败，而那时 jobs 与计数 Worker 已经发布。返回要打印的一行。 */
async function frontSecretsLine({ target, environment, api }) {
  const { name, secrets } = target.front
  if (!secrets.length) return '前置没有登记密钥，跳过密钥名称核对'
  const existing = await api.workerSecretNames(name)
  const missing = secrets.filter((item) => !existing?.includes(item))
  if (missing.length)
    throw new ReleaseBlocked(
      `${existing ? `前置 ${name} 上缺少` : `前置 ${name} 还不存在，没有`}密钥 ${missing.join('、')}。` +
        `在 apps/web 目录逐个运行 pnpm exec wrangler secret put <名称> --config wrangler.front.jsonc --env ${environment} 录入${existing ? '' : '（Worker 不存在时命令会先问要不要建一个空的，答是）'}；` +
        `不再使用的，从 ${FRONT_CONFIG} 的 secrets.required 去掉`,
    )
  return `前置的密钥名称齐全（${secrets.join('、')}）`
}

/**
 * wrangler 在该环境实际采用的名称与账号（4.146.0 源码 normalizeAndValidateEnvironment）：
 * 环境段没写 name 时为「顶层 name-环境」；account_id 从顶层继承，空字符串等于没写。
 */
function effectiveWorker(config, environment) {
  const section = config.env[environment]
  return {
    name: section.name ?? (config.name ? `${config.name}-${environment}` : undefined),
    account_id: section.account_id || config.account_id,
  }
}

/** jobs 的部署命令直接读解析后的配置，上传 dist/index.js（`wrangler deploy dist/index.js --config wrangler.deploy.json --env <环境>`）。返回问题列表。 */
function jobsProblems(root, environment, checkAccount) {
  const path = (file) => join(root, 'apps', 'jobs', file)
  const problems = existsSync(path('dist/index.js'))
    ? []
    : ['找不到 jobs 要上传的 apps/jobs/dist/index.js，先构建 jobs']
  const config = readJson(
    path('wrangler.deploy.json'),
    'apps/jobs/wrangler.deploy.json，先运行 scripts/deploy/resources.mjs 解析部署资源',
  )
  if (!config.env?.[environment])
    return [...problems, `apps/jobs/wrangler.deploy.json 没有 env.${environment}，重新解析部署资源`]
  const actual = effectiveWorker(config, environment)
  checkAccount(actual, 'jobs 部署配置')
  const source = readConfig(root, JOBS_CONFIG)
  const expected = source?.env?.[environment] && effectiveWorker(source, environment).name
  if (!expected) problems.push(`${JOBS_CONFIG} 没有 env.${environment}，或认不出它的程序名称`)
  else if (actual.name !== expected)
    problems.push(`jobs 要部署到的 Worker 不是 ${expected}，重新解析部署资源`)
  return problems
}

/** 构建产物必须来自同一环境、同一结构；主 Worker 产物不能带任何公开入口，路由与配置逐条相同。 */
function checkArtifacts(root, target, environment, accountId) {
  const read = (path) => readJson(join(root, 'apps', 'web', path), `apps/web/${path}，先构建 web`)
  // 逐项比较：拼成一个字符串时，一条含逗号的路由会与两条路由相等
  const same = (a, b) => isDeepStrictEqual([...a].sort(), [...b].sort())
  const problems = []
  const main = read('dist/server/wrangler.json')
  if (main.name !== target.main.name)
    problems.push(`主 Worker 构建产物不是 ${target.main.name}：核对 CLOUDFLARE_ENV`)
  // 主 Worker、前置与它们共用的静态文件都要查：前置不经主 Worker 就能返回网页
  const demo = demoFiles(join(root, 'apps/web/dist'))
  if (demo.length)
    problems.push(
      `构建产物里有不接数据库的本地演示（${demo.slice(0, 5).join('、')}${demo.length > 5 ? ` 等 ${demo.length} 个文件` : ''}），不能部署：用 pnpm build 重新构建`,
    )
  // wrangler 优先用产物里的 account_id，而核对用的是环境变量里的账号
  const checkAccount = (config, label) => {
    if (config.account_id && config.account_id !== accountId)
      problems.push(`${label}写的 account_id 不是本次发布使用的账号`)
  }
  problems.push(...jobsProblems(root, environment, checkAccount))
  checkAccount(main, target.structure === 'legacy' ? 'web 构建产物' : '主 Worker 构建产物')
  if (target.limiter) {
    const limiter = read('dist/limiter/wrangler.json')
    checkAccount(limiter, '计数 Worker 构建产物')
    if (limiter.name !== target.limiter.name)
      problems.push(`计数 Worker 构建产物不是 ${target.limiter.name}：核对 CLOUDFLARE_ENV`)
    const counter = limiterBindingProblem(main.durable_objects, target.limiter.name)
    if (counter) problems.push(`主 Worker 构建产物${counter}`)
  }
  if (target.structure === 'legacy') {
    if (!same(routeList(main), target.main.routes))
      problems.push('web 构建产物里的路由与配置不同，重新构建')
  } else {
    const front = read('dist/front/wrangler.json')
    checkAccount(front, '前置构建产物')
    problems.push(...mainEntries(main).map((text) => `主 Worker 构建产物${text}`))
    if (!isDeepStrictEqual(main.placement, target.main.placement))
      problems.push('主 Worker 构建产物的运行位置与配置不同，重新构建')
    const binding = mainBindingProblem(front.services, target.main.name)
    if (binding) problems.push(`前置构建产物${binding}`)
    if (front.name !== target.front.name || !same(routeList(front), target.front.routes))
      problems.push('前置构建产物的名称或路由与配置不同，重新构建')
  }
  if (problems.length) throw new ReleaseBlocked(problems)
}

/** 读一次某个域名的健康接口，每次换一个查询参数，不会读到缓存：由哪个提交的前置回应（没有标识为 null），以及状态码。跳转不跟随，也不算证明。 */
async function probe(host, fetch) {
  try {
    const response = await fetch(`https://${host}/api/health?probe=${randomUUID()}`, {
      redirect: 'manual',
      headers: { 'cache-control': 'no-cache' },
      signal: AbortSignal.timeout(10_000),
    })
    const commit = response.headers.get(FRONT_COMMIT_HEADER)
    await response.body?.cancel()
    return { commit: /^[0-9a-f]{40}$/.test(commit ?? '') ? commit : null, status: response.status }
  } catch {
    // 不输出网络异常
    return { commit: null, status: null }
  }
}

const NO_MARK =
  '的响应没有前置标识。三种可能：还没有切到前置，稍后重跑；前置自身出错，看前置的错误日志，修好后重跑；' +
  '或它在 Cloudflare 跳转规则里先被跳走了，按 docs/07-infrastructure.md「域名被跳转规则先截走」的顺序处理'

/** 部署前判断：每个域名连续几次都由前置（任何提交）回应才算。只看标识，不看主 Worker 是否健康。 */
async function proveDomains(hosts, fetch) {
  const proven = new Set(hosts)
  for (let round = 0; round < PROOF_ROUNDS; round += 1)
    await Promise.all(
      hosts.map(async (host) => {
        if (!(await probe(host, fetch)).commit) proven.delete(host)
      }),
    )
  return proven
}

/**
 * 部署前置后逐域证明：每个域名都由本次提交的前置回应，连续 PROOF_ROUNDS 轮。
 * `healthyHost` 只在首次切换时给：此时旧主 Worker 仍在服务，主域健康接口应为 200。
 * 返回最后一轮的问题；只有连续满 PROOF_ROUNDS 轮才返回空数组（通过），次数用完时末轮正常也不算。
 */
async function waitServed(hosts, { sha, healthyHost, fetch, attempts = 60, intervalMs = 5_000 }) {
  let passed = 0
  let problems = []
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const results = await Promise.all(hosts.map((host) => probe(host, fetch)))
    problems = hosts.flatMap((host, index) => {
      const { commit, status } = results[index]
      if (!commit) return [`域名 ${host} ${NO_MARK}`]
      if (commit !== sha) return [`域名 ${host} 的前置还不是本次提交（现在是 ${commit}）`]
      if (host === healthyHost && status !== 200)
        return [`域名 ${host} 已由前置处理，但健康接口返回 ${status}，应为 200`]
      return []
    })
    passed = problems.length ? 0 : passed + 1
    if (passed === PROOF_ROUNDS) return []
    if (attempt < attempts) await sleep(intervalMs)
  }
  return problems.length
    ? problems
    : [`全部域名只连续 ${passed} 次由本次前置回应，需要连续 ${PROOF_ROUNDS} 次，稍后重跑`]
}

/**
 * 运行 wrangler deploy，返回 { code, codes, timedOut }。原文不打印，只从中认出 Cloudflare 数字错误码。
 * 放在自己的进程组里：pnpm 会再启动 wrangler，只结束 pnpm 时 wrangler 可能继续写入。
 */
export function runWrangler({
  root,
  config,
  sha,
  output,
  env,
  timeoutMs = WRANGLER_TIMEOUT_MS,
  graceMs = 10_000,
  spawn: run = spawn,
  kill = process.kill,
}) {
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
      detached: true,
    },
  )
  const streams = [child.stdout, child.stderr].map((stream) => {
    const chunks = []
    stream.on('data', (chunk) => chunks.push(chunk))
    return chunks
  })
  const stop = (signal) => {
    try {
      // 负数为进程组：只包含上面自己启动的进程
      if (child.pid) kill(-child.pid, signal)
    } catch {
      // 已经退出
    }
  }
  let timedOut = false
  let force
  const terminate = () => {
    timedOut = true
    stop('SIGTERM')
    force ??= setTimeout(() => stop('SIGKILL'), graceMs)
  }
  const timer = setTimeout(terminate, timeoutMs)
  // 独立进程组收不到终端与流水线的中断，由这里转达
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, terminate)
  return new Promise((done) => {
    const finish = (code) => {
      clearTimeout(timer)
      clearTimeout(force)
      for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, terminate)
      const text = streams
        .map((chunks) => stripVTControlCharacters(Buffer.concat(chunks).toString('utf8')))
        .join('\n')
      const codes = [...text.matchAll(/\[code:\s*(\d{4,6})\]/g)].map((match) => match[1])
      done({ code, codes: [...new Set(codes)], timedOut })
    }
    child.on('error', () => finish(1))
    child.on('close', (code) => finish(code ?? 1))
  })
}

/**
 * 运行一个命令，返回退出码。依赖全部可注入：`fetch` 同时用于 Cloudflare 接口与公开地址，
 * `wrangler` 代替真实部署（返回 runWrangler 的结果），`wait` 覆盖各处轮询的次数与间隔。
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
  const fail = (cause) => {
    for (const line of errorText(cause).split('\n')) error(`::error::${line}`)
  }
  if (command === 'check-build') {
    try {
      // 产物里写的账号要与它比较，没有它就核对不了
      if (!env.CLOUDFLARE_ACCOUNT_ID) throw new ReleaseBlocked('没有设置 CLOUDFLARE_ACCOUNT_ID')
      checkArtifacts(
        root,
        loadTarget({ root, environment, url, toolsRoot }),
        environment,
        env.CLOUDFLARE_ACCOUNT_ID,
      )
    } catch (cause) {
      fail(cause)
      error('构建产物核对未通过，各 Worker 都没有部署。')
      return 1
    }
    log(`构建产物与 env.${environment} 的配置一致`)
    return 0
  }
  const outputs = {}
  let api
  let target
  let plan
  /** 下一次部署前应看到的归属；与实际不同就停 */
  let expected
  try {
    api = createCloudflareApi({
      token: env.CLOUDFLARE_API_TOKEN,
      accountId: env.CLOUDFLARE_ACCOUNT_ID,
      fetch,
    })
    target = loadTarget({ root, environment, url, toolsRoot })
    expected = await inspectDomains({ target, api })
    if (target.structure === 'legacy') plan = 'legacy'
    else {
      const main = await inspectMain({ api, name: target.main.name })
      const proven = expected.every((item) => item.owner === 'front' && item.enabled)
        ? await proveDomains(target.domains, fetch)
        : new Set()
      plan = releaseOrder({
        mainExists: main.exists,
        mainServing: main.serving,
        domains: expected.map((item) => ({ ...item, proven: proven.has(item.host) })),
      })
      if (plan === 'blocked') throw new ReleaseBlocked(servingProblem(target.main.name))
      requireSwitchPlacement({ target, environment, plan })
    }
    const lines = [`发布顺序（env.${environment}）：${PLAN_LABELS[plan]}`]
    if (command === 'check' && target.structure === 'front')
      lines.push(
        await placementLine({ target, environment, api, table }),
        await oauthSecretsLine({ root, target, environment, api }),
        await frontSecretsLine({ target, environment, api }),
      )
    for (const line of lines) log(line)
    if (command === 'check') {
      if (env.GITHUB_STEP_SUMMARY)
        appendFileSync(env.GITHUB_STEP_SUMMARY, `${lines.map((line) => `- ${line}`).join('\n')}\n`)
      // 供工作流失败时决定要不要提示回退
      if (env.GITHUB_OUTPUT)
        appendFileSync(env.GITHUB_OUTPUT, `first_release=${plan === 'first'}\n`)
      return 0
    }
    checkArtifacts(root, target, environment, env.CLOUDFLARE_ACCOUNT_ID)
    const outputDir = resolve(options.outputDir)
    if (!existsSync(outputDir)) throw new ReleaseBlocked('--output-dir 指向的目录不存在')
    for (const label of Object.keys(WORKERS)) {
      outputs[label] = join(outputDir, `wrangler-${label}.ndjson`)
      // wrangler 往输出文件末尾追加：先删掉上一次的，避免把旧版本当成这次的
      rmSync(outputs[label], { force: true })
    }
  } catch (cause) {
    fail(cause)
    error(
      command === 'check'
        ? '发布前核对未通过，数据库与线上 Worker 都没有改动。'
        : '各 Worker 都没有部署；数据库迁移与 jobs 若已执行，不受影响，修好后重跑即可。',
    )
    return 1
  }

  const uploads = {}
  /** 紧挨着部署命令再核对一次整组归属、路由和 DNS。剩下的几秒窗口接受（design §5），不加锁。 */
  const recheck = async () => {
    const current = await inspectDomains({ target, api })
    const changed = current.filter(
      ({ owner, enabled }, index) =>
        owner !== expected[index].owner || enabled !== expected[index].enabled,
    )
    if (changed.length)
      throw new ReleaseBlocked(
        `域名 ${changed.map((item) => item.host).join('、')} 的归属在发布途中变了，没有继续部署：先弄清是谁改的`,
      )
  }
  /** 只有这一步会改域名。错误码认不准原因，所以写成条件式。 */
  const routePermission = (label, { timedOut }) =>
    !timedOut &&
    (label === 'front' || (label === 'web' && target.structure === 'legacy')) &&
    target.domains.length
      ? `。如果是没有权限改域名：检查发布令牌对 ${target.domains.join('、')} 所在的 Zone 有没有 Workers Routes 写入权限（只有读取权限能通过发布前核对），补上后重跑`
      : ''
  const deployWorker = async (label) => {
    const { step, target: key, dist } = WORKERS[label]
    await recheck()
    log(`部署${step}`)
    const result = await wrangler({
      root,
      config: `dist/${dist}/wrangler.json`,
      sha,
      output: outputs[label],
      env,
    })
    if (result.timedOut || result.code !== 0)
      throw new ReleaseBlocked(
        `部署${step}${result.timedOut ? '超时或被中断，已终止' : `失败，退出码 ${result.code}`}${result.codes.length ? `，Cloudflare 错误码 ${result.codes.join('、')}` : ''}。改动可能已经生效${routePermission(label, result)}`,
      )
    uploads[label] = parseUpload(readFileSync(outputs[label], 'utf8'), step)
    if (uploads[label].workerName !== target[key].name)
      throw new ReleaseBlocked(`部署${step}的输出文件记录的是另一个 Worker`)
    log(`${step}已部署，版本 ${uploads[label].versionId}`)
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
      uploads: { [label]: uploads[label] },
      domains,
      fetch,
      write: error,
      ...wait.activation,
    })) === 0
  /** 前置接住全部域名：控制面归它且启用，每个域名都由本次提交的前置回应 */
  const served = async (healthyHost) => {
    if (!(await active('front', target.domains))) return false
    const problems = await waitServed(target.domains, {
      sha,
      healthyHost,
      fetch,
      ...wait.served,
    })
    if (problems.length) throw new ReleaseBlocked(problems)
    expected = target.domains.map((host) => ({ host, owner: 'front', enabled: true }))
    return true
  }

  const steps = {
    // 域名还没启用、主 Worker 没有公开地址，部署前置之前只能核对控制面
    first: [
      ['web', () => active('web')],
      ['front', async () => (await served()) && healthy(true)],
    ],
    switch: [
      ['front', () => served(target.host)],
      ['web', () => healthy(true)],
    ],
    daily: [
      ['web', () => healthy(false)],
      ['front', async () => (await served()) && healthy(true)],
    ],
    // 不要求主 Worker 健康：它坏了时，这次发布正是来修它的
    repair: [
      ['front', () => served()],
      ['web', () => healthy(true)],
    ],
    legacy: [['web', async () => (await healthy(false)) && active('web', target.domains)]],
  }[plan]
  if (target.limiter) steps.unshift(['limiter', () => active('limiter')])
  for (const [label, confirm] of steps) {
    let ok = false
    try {
      await deployWorker(label)
      ok = await confirm()
    } catch (cause) {
      fail(cause)
    }
    if (!ok) {
      error(
        `::error::${WORKERS[label].step}这一步没有完成，已停止。${STATE[label] ?? STATE[`${plan}:${label}`]}${RERUN}${plan === 'first' ? '' : RETREAT}`,
      )
      return 1
    }
  }
  log('部署完成')
  return 0
}

if (isMain(import.meta.url)) {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  process.exitCode = await run({ argv: process.argv.slice(2), env: process.env, root })
}
