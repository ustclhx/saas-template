// 本地演示：不建数据库、不配密钥、不起 jobs，直接看公开页（openspec add-local-demo-mode）。
//   pnpm dev:demo      开发服务器，改代码即时生效
//   pnpm preview:demo  先构建再运行，看到的与正式产物相同；加 --node 看自托管的产物（自托管项目默认就是）
// 端口从 WEB_PORT 或 3000 起找第一个空闲的。运行条件 LOCAL_DEMO=1 只由这里在启动时给出，产物里没有，也不留能发布的配置。
// 不读本机的环境文件：下面第一个导入让它们对本进程不可见，子进程经 NODE_OPTIONS 同样处理。
import './local-demo-isolate.mjs'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEMO_MARKER } from './check-demo-artifact.mjs'
import { localDemoUrl, webOutput } from './local-demo-build.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const args = process.argv.slice(2)
const [command] = args
if (!['dev', 'preview'].includes(command ?? '')) {
  console.error('用法：node scripts/local-demo.mjs <dev|preview> [--node]')
  process.exit(2)
}

const free = (port, host) =>
  new Promise((resolve) => {
    const probe = createServer()
    // 本机没有 IPv6 等情况不算占用
    probe.on('error', ({ code }) => resolve(code !== 'EADDRINUSE'))
    probe.listen(port, host, () => probe.close(() => resolve(true)))
  })

async function pickPort() {
  const first = Number(process.env.WEB_PORT || 3000)
  for (let port = first; port < first + 50; port += 1)
    if ((await free(port, '127.0.0.1')) && (await free(port, '::1'))) return port
  throw new Error(`${first} 起的 50 个端口都被占用了`)
}

const port = await pickPort()
process.env.LOCAL_DEMO = '1'
process.env.WEB_PORT = String(port)
// 在 CI 或指定了部署环境时这里就停下，之后才清理环境变量
const url = localDemoUrl()

// 终端里导出的数据库地址、密钥与账号同样不带给子进程，只留运行程序要的
const KEEP =
  /^(?:PATH|HOME|TMPDIR|USER|SHELL|LANG|LC_\w+|TERM\w*|COLORTERM|FORCE_COLOR|NO_COLOR|LOCAL_DEMO|WEB_PORT)$/
for (const name of Object.keys(process.env)) if (!KEEP.test(name)) delete process.env[name]
process.env.NODE_OPTIONS = `--import ${new URL('./local-demo-isolate.mjs', import.meta.url).href}`
process.env.WRANGLER_SEND_METRICS = 'false'

/** 刚生成的项目还没有提交，取不到版本号 */
function version() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return '0'.repeat(40)
  }
}
process.env.APP_VERSION = version()

let child
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
  process.once(signal, () => {
    child?.kill(signal)
    // 子进程收尾后由 run 退出；没有子进程时直接退出
    if (!child) process.exit(130)
  })

/** 运行一个 Node 程序到结束；失败时以同样的退出码结束 */
function run(program, programArgs = [], env = process.env) {
  return new Promise((resolve) => {
    child = spawn(process.execPath, [program, ...programArgs], { cwd: root, stdio: 'inherit', env })
    child.once('exit', (code, signal) => {
      child = undefined
      if (code !== 0) process.exit(code ?? (signal === 'SIGINT' ? 130 : 1))
      resolve()
    })
  })
}

const vite = join(root, 'node_modules/vite/bin/vite.js')

/**
 * 构建演示，返回三个 Worker 的运行配置。配置只留在内存里：
 * - 构建期预渲染要用主 Worker 与计数的配置文件，做完（中断也一样）就删掉，Wrangler 找不到能发布的演示配置。
 *   产物目录里放一份读不通的配置：否则在那里运行 Wrangler 会往上找到正式的 wrangler.jsonc；
 * - 构建会让 .wrangler/deploy/config.json 指向演示产物，同时恢复原样。改不了它写到哪里：Cloudflare 插件（1.62.4）
 *   固定写在 Vite 根目录下，预渲染也从那里读，没有选项。
 */
async function buildCloudflare() {
  const output = join(root, webOutput('cloudflare'))
  const pointer = join(root, '.wrangler/deploy/config.json')
  const before = existsSync(pointer) ? readFileSync(pointer) : null
  const built = (worker) => join(output, worker, 'wrangler.json')
  const restore = () => {
    for (const worker of ['server', 'limiter']) rmSync(built(worker), { force: true })
    rmSync(join(output, 'server/.dev.vars'), { force: true })
    if (before === null) rmSync(pointer, { force: true })
    else {
      mkdirSync(dirname(pointer), { recursive: true })
      writeFileSync(pointer, before)
    }
  }
  process.once('exit', restore)
  rmSync(output, { recursive: true, force: true })
  mkdirSync(output, { recursive: true })
  writeFileSync(join(output, 'wrangler.json'), `本地演示的产物，不能发布（${DEMO_MARKER}）\n`)
  await run(vite, ['build'])
  await run('scripts/inline-critical-css.mjs')
  const { buildFront } = await import('./build-front.ts')
  const [front, server, limiter] = [
    await buildFront(webOutput('cloudflare')),
    ...['server', 'limiter'].map((worker) => JSON.parse(readFileSync(built(worker), 'utf8'))),
  ]
  restore()
  process.off('exit', restore)
  return { front, server, limiter }
}

const banner = () =>
  console.log(`\n本地演示：${url}\n没有连接数据库，登录、注册和提交表单不可用。\n按 Ctrl+C 停止\n`)

if (command === 'dev') {
  banner()
  await run(vite, ['dev'])
} else if (args.includes('--node') || !existsSync(join(root, 'wrangler.front.jsonc'))) {
  await run(vite, ['build', '--config', 'vite.node.config.ts'])
  await run('scripts/build-node-bootstrap.mjs')
  banner()
  const { PATH, HOME, TMPDIR } = process.env
  // 只给运行需要的变量：本机配置的数据库与密钥都不带进去
  await run(join(webOutput('node'), 'server/index.mjs'), [], {
    PATH,
    HOME,
    TMPDIR,
    HOST: 'localhost',
    PORT: String(port),
    LOCAL_DEMO: '1',
  })
} else {
  const configs = await buildCloudflare()
  const { startLocalSite } = await import('./local-site.ts')
  await startLocalSite({ port, configs, devVars: 'LOCAL_DEMO=1\n' })
  banner()
}
