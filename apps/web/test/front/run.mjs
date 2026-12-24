// 在构建产物上测前置与主 Worker（add-front-worker 任务 2.3）。先 `pnpm build`，再 `pnpm --filter @saas/web test:front`。
// 数据库是一次性容器，密钥与模型都是假的，不连外部服务；中断或失败时也只清理这里自己启动的容器与进程。
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createTestHarness } from 'wrangler'
import {
  localConfig,
  localDirectory,
  onExit,
  startLocalSite,
  stopGroup,
  trackGroup,
} from '../../scripts/local-site.ts'
import { fallbackDevVars, mergeDevVars } from '../../scripts/prerender-env.ts'
import { startModel } from './model.ts'

const web = fileURLToPath(new URL('../../', import.meta.url))
const repository = join(web, '../..')
const started = performance.now()
const step = (name) =>
  console.log(`[test:front] ${((performance.now() - started) / 1000).toFixed(1)}s ${name}`)

function docker(...args) {
  // 首次运行要下载镜像，时限放宽
  const result = spawnSync('docker', args, { encoding: 'utf8', timeout: 300_000 })
  if (result.error?.code === 'ENOENT')
    throw new Error('找不到 docker 命令：test:front 用它起一次性数据库，请先安装并启动 Docker')
  if (result.error) throw new Error(`docker ${args[0]} 没有完成：${result.error.message}`)
  if (result.status !== 0)
    throw new Error(
      `docker ${args[0]} 失败（${result.signal ?? `退出码 ${result.status}`}）：${result.stderr.trim()}`,
    )
  return result.stdout.trim()
}

async function startDatabase() {
  // 编号由 docker 在建好容器时写入：命令中途被打断也能按编号清理；没有编号就什么都不删
  const idFile = join(localDirectory(), 'container-id')
  const id = () => (existsSync(idFile) ? readFileSync(idFile, 'utf8').trim() : '')
  onExit(() => {
    if (id()) spawnSync('docker', ['rm', '--force', id()], { stdio: 'ignore', timeout: 30_000 })
  })
  // 账号与权限用本地开发同一套初始化脚本；库名须是隔离检查接受的测试库
  docker(
    'run',
    '--detach',
    '--rm',
    '--cidfile',
    idFile,
    '--publish',
    '127.0.0.1::5432',
    '--tmpfs',
    '/var/lib/postgresql/data',
    '--env',
    'POSTGRES_PASSWORD=postgres',
    '--env',
    'POSTGRES_DB=saas_test',
    '--volume',
    `${join(repository, 'infra/local/initdb')}:/docker-entrypoint-initdb.d:ro`,
    'postgres:17',
  )
  const port = docker('port', id(), '5432/tcp').split(':').at(-1)
  // 初始化期间的临时实例只监听 socket，从 TCP 连得上才算就绪
  const ready = ['exec', id(), 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres']
  for (let attempt = 0; spawnSync('docker', ready).status !== 0; attempt++) {
    if (attempt > 150) throw new Error('测试数据库没有就绪')
    await new Promise((done) => setTimeout(done, 200))
  }
  const url = (user) => `postgres://${user}:${user}@127.0.0.1:${port}/saas_test`
  process.env.MIGRATION_DATABASE_URL = url('migrator')
  await (await import('@saas/db/test/global-setup')).default()
  return url('app')
}

async function startFaultSite() {
  const directory = localDirectory()
  const front = localConfig('front', directory)
  const { services } = JSON.parse(readFileSync(front, 'utf8'))
  const main = join(directory, 'main.json')
  writeFileSync(
    main,
    JSON.stringify({
      name: services.find(({ binding }) => binding === 'MAIN').service,
      main: join(web, 'test/front/fault-main.js'),
      compatibility_date: '2026-10-01',
      compatibility_flags: ['enable_request_signal'],
      // 打包时 wrangler 会加一层把异常变成 500 的中间件；线上产物不经它打包
      no_bundle: true,
    }),
  )
  // 同一个运行时里的绑定才会把异常传给调用方，跨进程的代理会换成它自己的响应
  const server = createTestHarness({ workers: [{ configPath: front }, { configPath: main }] })
  const { url } = await server.listen()
  return { url: new URL(url).origin, stop: () => server.close() }
}

function runTests(context) {
  return new Promise((done, reject) => {
    const child = spawn(
      process.execPath,
      ['node_modules/vitest/vitest.mjs', 'run', '--config', 'vitest.front.config.ts'],
      {
        cwd: web,
        stdio: 'inherit',
        detached: true,
        env: {
          ...process.env,
          FRONT_TEST_CONTEXT: JSON.stringify(context),
        },
      },
    )
    child.on('error', reject)
    const pid = trackGroup(child)
    child.on('exit', (code) => stopGroup(pid).then(() => done(code ?? 1), reject))
  })
}

async function assertClosed(processes) {
  for (const { url, pid } of processes) {
    const open = await new Promise((done) => {
      const socket = connect({ port: Number(new URL(url).port), timeout: 5_000 })
      const finish = (result) => {
        socket.destroy()
        done(result)
      }
      // 迟迟没有结果也当作仍被占用
      socket.on('connect', () => finish(true)).on('timeout', () => finish(true))
      socket.on('error', () => finish(false))
    })
    if (open) throw new Error(`${url} 在退出后仍有进程监听${pid ? `（进程组 ${pid}）` : ''}`)
  }
}

if (!existsSync(join(web, 'dist/front/wrangler.json')))
  throw new Error('缺少构建产物，请先运行 pnpm build')

const secrets = {
  BETTER_AUTH_SECRET: randomBytes(32).toString('hex'),
  PAYMENT_MODE: 'test',
  STRIPE_SECRET_KEY: 'sk_test_offline_only',
  STRIPE_WEBHOOK_SECRET: `whsec_${randomBytes(16).toString('hex')}`,
  R2_ACCOUNT_ID: '0'.repeat(32),
  R2_ACCESS_KEY_ID: 'local',
  R2_SECRET_ACCESS_KEY: 'local',
  AI_TEXT_EGRESS: 'direct',
  OPENAI_API_KEY: 'local',
}
// 本进程、Vitest 与故障站点的临时文件都放进来，退出时一起删
process.env.TMPDIR = localDirectory()
const model = await startModel()
const devVars = Object.entries({ ...secrets, OPENAI_BASE_URL: `${model.url}/v1` })
  .map(([key, value]) => `${key}=${value}\n`)
  .join('')
const mainOnly = `/assets/main-only-${process.pid}.js`

const database = await startDatabase()
step('数据库就绪')
const site = await startLocalSite({
  database,
  devVars: mergeDevVars(fallbackDevVars() ?? '', devVars),
  mainOnlyFiles: { [mainOnly]: 'export default "main-only"' },
})
step('前置与主 Worker 就绪')
const fault = await startFaultSite()
step('故障用的前置就绪')
const code = await runTests({
  url: site.url,
  main: { url: site.main.url, pid: site.main.pid },
  fault: fault.url,
  model: model.url,
  database,
  mainOnly,
  secret: secrets.BETTER_AUTH_SECRET,
  stripeSecret: secrets.STRIPE_WEBHOOK_SECRET,
})
if (code !== 0)
  console.error(`主 Worker 日志：\n${site.main.log()}\n前置日志：\n${site.front.log()}`)
await Promise.all([site.stop(), fault.stop()])
model.stop()
await assertClosed([site.main, site.front, fault])
step('进程已全部退出，端口已释放')
process.exit(code)
