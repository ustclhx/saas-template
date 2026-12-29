// 在构建产物上测前置与主 Worker（add-front-worker 任务 2.3）。先 `pnpm build`，再 `pnpm --filter @saas/web test:front`。
// 数据库是一次性容器，密钥与模型都是假的，不连外部服务；中断或失败时也只清理这里自己启动的容器与进程。
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createTestHarness } from 'wrangler'
import {
  freePort,
  HYPERDRIVE,
  localConfig,
  localDirectory,
  startLocalSite,
  startWorker,
  stopGroup,
  trackGroup,
} from '../../scripts/local-site.ts'
import { fallbackDevVars, mergeDevVars } from '../../scripts/prerender-env.ts'
import { startModel } from './model.ts'
import { secrets, startDatabase } from './services.mjs'

const web = fileURLToPath(new URL('../../', import.meta.url))
const started = performance.now()
const step = (name) =>
  console.log(`[test:front] ${((performance.now() - started) / 1000).toFixed(1)}s ${name}`)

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

/** 只起主 Worker，并从它的配置里去掉一类绑定：环境校验失败时定价页仍要能打开 */
async function startBrokenMain(change) {
  const directory = localDirectory()
  const config = localConfig('server', directory, change)
  writeFileSync(join(directory, 'server/.dev.vars'), devVars, { mode: 0o600 })
  // 动态地址此时都是 500，定价页又会把还没有套餐的目录缓存下来，所以用静态文件判断就绪
  const asset = readdirSync(join(web, 'dist/client/assets')).find((name) => name.endsWith('.js'))
  return startWorker({
    config,
    directory,
    port: await freePort(),
    ready: `/assets/${asset}`,
    env: { [`${HYPERDRIVE}HYPERDRIVE`]: database, [`${HYPERDRIVE}HYPERDRIVE_CACHED`]: database },
  })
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

// 本进程、Vitest 与故障站点的临时文件都放进来，退出时一起删
process.env.TMPDIR = localDirectory()
const model = await startModel()
const modelVars = Object.entries({ ...secrets, OPENAI_BASE_URL: `${model.url}/v1` })
  .map(([key, value]) => `${key}=${value}\n`)
  .join('')
const devVars = mergeDevVars(fallbackDevVars() ?? '', modelVars)
const mainOnly = `/assets/main-only-${process.pid}.js`

const database = await startDatabase()
step('数据库就绪')
const site = await startLocalSite({
  database,
  devVars,
  mainOnlyFiles: { [mainOnly]: 'export default "main-only"' },
})
step('计数、主 Worker 与前置就绪')
const fault = await startFaultSite()
step('故障用的前置就绪')
const { kv_namespaces } = JSON.parse(readFileSync(join(web, 'dist/server/wrangler.json'), 'utf8'))
const kvNamespace = kv_namespaces.find(({ binding }) => binding === 'CACHE').id
const [noQueue, noDatabase] = await Promise.all([
  startBrokenMain((config) => {
    config.queues = {
      producers: config.queues.producers.filter((q) => q.binding !== 'EMAIL_QUEUE'),
    }
  }),
  startBrokenMain((config) => {
    config.hyperdrive = []
  }),
])
step('缺邮件队列、缺数据库的主 Worker 就绪')
const code = await runTests({
  url: site.url,
  main: { url: site.main.url, pid: site.main.pid },
  fault: fault.url,
  noQueue: noQueue.url,
  noDatabase: noDatabase.url,
  kvNamespace,
  model: model.url,
  database,
  mainOnly,
  secret: secrets.BETTER_AUTH_SECRET,
  stripeSecret: secrets.STRIPE_WEBHOOK_SECRET,
})
if (code !== 0)
  console.error(`主 Worker 日志：\n${site.main.log()}\n前置日志：\n${site.front.log()}`)
await Promise.all([site.stop(), fault.stop(), noQueue.stop(), noDatabase.stop()])
model.stop()
await assertClosed([site.main, site.front, site.limiter, fault, noQueue, noDatabase])
step('进程已全部退出，端口已释放')
process.exit(code)
