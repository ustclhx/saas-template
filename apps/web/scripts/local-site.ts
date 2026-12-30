// 在本机运行构建产物：计数、主 Worker 与前置各一个进程（local-worker.mjs），经绑定相连，与线上结构相同。
// 链接检查、关键样式核对与 test/front 的用例都从前置访问，得到的是访客看到的地址与跳转。
// 临时配置、注册表与本地存储都放在自己的临时目录，不改 dist，也不和别的 wrangler 进程互相发现。
//
// 用法（先 `pnpm build`）：pnpm --filter @saas/web preview:front，按 Ctrl-C 结束。
import { type ChildProcess, spawn } from 'node:child_process'
import {
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readLocalEnv } from '@saas/db/worktree-env'
import { isMain } from '../../../scripts/lib/is-main.mjs'
import { webOutput } from './local-demo-build.mjs'
import { fallbackDevVars } from './prerender-env.ts'

const WEB_ROOT = fileURLToPath(new URL('..', import.meta.url))
/** 主 Worker、前置与计数的产物目录；本地演示（local-demo.mjs）是另一个 */
const OUTPUT = join(WEB_ROOT, webOutput('cloudflare'))
const WORKER = join(WEB_ROOT, 'scripts/local-worker.mjs')
const START_TIMEOUT_MS = 60_000
const STOP_TIMEOUT_MS = 10_000
/** local-worker.mjs 端口被占时的固定说法 */
const PORT_TAKEN = '已被别的程序占用'
export const HYPERDRIVE = 'CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_'

export type Config = Record<string, unknown> & { vars?: Record<string, string> }
export type BuiltConfigs = Readonly<Record<'server' | 'front' | 'limiter', Config>>

export interface LocalProcess {
  readonly url: string
  readonly pid: number
  /** 最近的输出，失败时附在报错里 */
  log(): string
  /** 结束整个进程组（含它启动的 workerd），等它们全部退出 */
  stop(): Promise<void>
}

// 只记录自己启动的进程组、自己建的目录与调用方登记的清理。退出时同步执行，中断与抛错都会走到这里
const groups = new Set<number>()
const directories = new Set<string>()
const cleanups = new Set<() => void>()
let hooked = false

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal)
    return true
  } catch {
    return false
  }
}

function hookExit() {
  if (hooked) return
  hooked = true
  process.on('exit', () => {
    for (const pid of groups) signalGroup(pid, 'SIGKILL')
    for (const clean of cleanups) clean()
    for (const directory of directories) rmSync(directory, { recursive: true, force: true })
  })
  process.once('SIGINT', () => process.exit(130))
  process.once('SIGTERM', () => process.exit(143))
  process.once('SIGHUP', () => process.exit(129))
}

/** 登记退出时要做的同步清理；登记时即接管中断信号，须在建出要清理的东西之前调用 */
export function onExit(clean: () => void) {
  hookExit()
  cleanups.add(clean)
}

/** 登记一个以 `detached` 启动的子进程：本进程退出或中断时结束它的整个进程组 */
export function trackGroup(child: ChildProcess): number {
  hookExit()
  const { pid } = child
  if (pid === undefined) throw new Error(`没能启动 ${child.spawnfile}`)
  groups.add(pid)
  return pid
}

/** 带固定原因的错误：说明文字里有运行日志，不能照抄的检查（test/front/error-exit.mjs）只输出 `reason` */
class LocalSiteError extends Error {
  readonly reason: string
  constructor(reason: string, message: string) {
    super(message)
    this.name = 'LocalSiteError'
    this.reason = reason
  }
}

/** 结束自己启动的进程组并等它全部退出；超时报错，不一直等下去 */
export async function stopGroup(pid: number): Promise<void> {
  // 数据都是临时的，不需要等它收尾
  signalGroup(pid, 'SIGKILL')
  const deadline = Date.now() + STOP_TIMEOUT_MS
  while (signalGroup(pid, 0)) {
    if (Date.now() > deadline)
      throw new LocalSiteError(
        '进程没有按时退出',
        `进程组 ${pid} 在 ${STOP_TIMEOUT_MS / 1000} 秒内没有退出`,
      )
    await new Promise((done) => setTimeout(done, 20))
  }
  groups.delete(pid)
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.on('error', reject)
    server.listen(0, () => {
      const address = server.address()
      server.close(() =>
        typeof address === 'object' && address
          ? resolve(address.port)
          : reject(new Error('没有取到空闲端口')),
      )
    })
  })
}

/** 临时目录；进程退出时删除 */
export function localDirectory(): string {
  hookExit()
  const directory = mkdtempSync(join(tmpdir(), 'saas-local-site-'))
  directories.add(directory)
  return directory
}

/** 启动一个进程运行一份配置，等 `ready` 有响应后返回 */
export async function startWorker(options: {
  config: string
  directory: string
  port: number
  ready: string
  env?: Record<string, string>
  onLog?: (text: string) => void
}): Promise<LocalProcess> {
  hookExit()
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...options.env,
    WRANGLER_SEND_METRICS: 'false',
    // 运行时的临时文件也放这里：进程被直接结束，不会自己清理
    TMPDIR: options.directory,
  }
  // 产物的配置已经选定环境，再带环境名会被当成要选下一层
  delete env.CLOUDFLARE_ENV
  const child: ChildProcess = spawn(
    process.execPath,
    [WORKER, options.config, String(options.port), options.directory],
    { cwd: options.directory, detached: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env },
  )
  const pid = trackGroup(child)
  let listening = false
  child.once('message', (message: { port: number }) => {
    listening = message.port === options.port
    child.disconnect()
  })
  let log = ''
  const keep = (chunk: Buffer) => {
    log = (log + chunk).slice(-20_000)
    options.onLog?.(String(chunk))
  }
  child.stdout?.on('data', keep)
  child.stderr?.on('data', keep)
  const stop = () => stopGroup(pid)
  const url = `http://localhost:${options.port}`
  const deadline = Date.now() + START_TIMEOUT_MS
  while (Date.now() < deadline && child.exitCode === null) {
    await new Promise((done) => setTimeout(done, 100))
    // 子进程确认端口由它监听之后才探测，否则应答的可能是占着端口的别的服务
    if (!listening) continue
    try {
      const response = await fetch(url + options.ready, {
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      })
      await response.body?.cancel()
      if (response.status < 500) return { url, pid, log: () => log, stop }
    } catch {
      // 还不能应答
    }
  }
  const { exitCode } = child
  await stop()
  const failed =
    exitCode === null
      ? `超过 ${START_TIMEOUT_MS / 1000} 秒没有就绪`
      : `启动时退出，退出码 ${exitCode}`
  throw new LocalSiteError(
    `${basename(dirname(options.config))} ${failed}${log.includes(PORT_TAKEN) ? '，端口被占用' : ''}`,
    `本机 Worker 没有就绪（端口 ${options.port}，${listening ? `${options.ready} 没有正常应答` : '没能监听'}）：\n${log}`,
  )
}

/** 读构建产物的配置，相对路径改为绝对路径，写到临时目录后返回新配置的地址 */
export function localConfig(
  built: 'server' | 'front' | 'limiter',
  directory: string,
  change: (config: Config) => void = () => {},
  configs?: BuiltConfigs,
): string {
  const source = join(OUTPUT, built, 'wrangler.json')
  if (!configs && !existsSync(source))
    throw new Error(`缺少构建产物 ${source}，请先运行 pnpm build`)
  const {
    configPath: _,
    userConfigPath: __,
    // 只有远程实现，带着它 wrangler 会要求登录
    ai: ___,
    ...config
  } = configs?.[built] ?? (JSON.parse(readFileSync(source, 'utf8')) as Config)
  config.main = join(dirname(source), config.main as string)
  if (config.assets)
    config.assets = { ...(config.assets as object), directory: join(OUTPUT, 'client') }
  change(config)
  const target = join(directory, built, 'wrangler.json')
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, JSON.stringify(config))
  return target
}

export interface LocalSiteOptions {
  /** 前置的端口；默认取一个空闲的 */
  port?: number
  /** 主 Worker 的本地变量（.dev.vars 格式）；默认用构建时选中的，没有时用示例值 */
  devVars?: string
  /**
   * 主 Worker 的 APP_URL：`front` 为前置的实际地址，登录与跳转留在本站；`built` 保留构建时的值，
   * 站点地图才与已写进预渲染页的 canonical、hreflang 一致（链接检查）
   */
  appUrl?: 'front' | 'built'
  /** 应用账号的数据库连接；默认取本机 worktree 的设置 */
  database?: string
  /** 只放进主 Worker 的静态文件（地址 → 内容），模拟发布途中主 Worker 先有新文件 */
  mainOnlyFiles?: Record<string, string>
  /** 三份配置的内容；默认读产物目录里的。本地演示的产物不留配置文件，由它传进来 */
  configs?: BuiltConfigs
  /** 改主 Worker 的临时配置，如换成带统计的入口（test/front/rounds）；`directory` 为临时目录 */
  prepareMain?: (config: Config, directory: string) => void
  /** 逐段收到主 Worker 的全部输出（`main.log()` 只留最近一段） */
  onMainLog?: (text: string) => void
}

export interface LocalSite {
  /** 前置的地址，即访客访问的地址 */
  readonly url: string
  readonly main: LocalProcess
  readonly front: LocalProcess
  readonly limiter: LocalProcess
  readonly directory: string
  stop(): Promise<void>
}

export async function startLocalSite(options: LocalSiteOptions = {}): Promise<LocalSite> {
  const directory = localDirectory()
  const [port, mainPort, limiterPort] = [
    options.port ?? (await freePort()),
    await freePort(),
    await freePort(),
  ]
  const prepareMain = (config: Config) => {
    if (options.appUrl !== 'built')
      config.vars = { ...config.vars, APP_URL: `http://localhost:${port}` }
    options.prepareMain?.(config, directory)
    if (!options.mainOnlyFiles) return
    const client = join(directory, 'client')
    cpSync(join(OUTPUT, 'client'), client, {
      recursive: true,
      mode: constants.COPYFILE_FICLONE,
    })
    for (const [path, body] of Object.entries(options.mainOnlyFiles))
      writeFileSync(join(client, path), body)
    config.assets = { ...(config.assets as object), directory: client }
  }
  const mainConfig = localConfig('server', directory, prepareMain, options.configs)
  // Turbo 缓存命中恢复的产物不含 .dev.vars（刻意不缓存），没有它时启动校验让所有页面返回 500
  const selected = join(OUTPUT, 'server/.dev.vars')
  const devVars =
    options.devVars ??
    (existsSync(selected) ? readFileSync(selected, 'utf8') : fallbackDevVars()) ??
    ''
  writeFileSync(join(directory, 'server/.dev.vars'), devVars, { mode: 0o600 })
  const env: Record<string, string> = {}
  for (const binding of ['HYPERDRIVE', 'HYPERDRIVE_CACHED']) {
    const database = options.database ?? readLocalEnv(HYPERDRIVE + binding)
    if (database) env[HYPERDRIVE + binding] = database
  }
  // 被绑定的先就绪再起绑定它的：启动时连不上绑定的话，首批请求会失败
  const limiter = await startWorker({
    config: localConfig('limiter', directory, undefined, options.configs),
    directory,
    port: limiterPort,
    ready: '/',
  })
  const main = await startWorker({
    config: mainConfig,
    directory,
    port: mainPort,
    ready: '/robots.txt',
    env,
    ...(options.onMainLog ? { onLog: options.onMainLog } : {}),
  })
  const front = await startWorker({
    config: localConfig('front', directory, undefined, options.configs),
    directory,
    port,
    ready: '/robots.txt',
  })
  return {
    url: front.url,
    main,
    front,
    limiter,
    directory,
    async stop() {
      await Promise.all([front.stop(), main.stop(), limiter.stop()])
      rmSync(directory, { recursive: true, force: true })
      directories.delete(directory)
    },
  }
}

if (isMain(import.meta.url)) {
  const site = await startLocalSite()
  console.log(`前置：${site.url}（访客看到的站点）\n主 Worker：${site.main.url}\n按 Ctrl-C 结束`)
}
