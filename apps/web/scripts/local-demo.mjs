// 本地演示：不建数据库、不配密钥、不起 jobs，直接看公开页（openspec add-local-demo-mode）。
//   pnpm dev:demo      开发服务器，改代码即时生效
//   pnpm preview:demo  先构建再运行，看到的与正式产物相同；加 --node 看自托管的产物（自托管项目默认就是）
// 端口从 WEB_PORT 或 3000 起找第一个空闲的。演示标记只由这里设置，构建产物不能部署。
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readLocalEnv } from '@saas/db/worktree-env'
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
  const first = Number(readLocalEnv('WEB_PORT') ?? 3000)
  for (let port = first; port < first + 50; port += 1)
    if ((await free(port, '127.0.0.1')) && (await free(port, '::1'))) return port
  throw new Error(`${first} 起的 50 个端口都被占用了`)
}

const port = await pickPort()
process.env.LOCAL_DEMO = '1'
process.env.WEB_PORT = String(port)
const url = localDemoUrl()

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
process.env.APP_VERSION ??= version()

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

/** 构建会让 .wrangler/deploy/config.json 指向演示产物，做完恢复原样，之后的 wrangler 与 vite preview 不会用错 */
async function buildCloudflare() {
  const pointer = join(root, '.wrangler/deploy/config.json')
  const before = existsSync(pointer) ? readFileSync(pointer) : null
  const restore = () => {
    if (before === null) rmSync(pointer, { force: true })
    else {
      mkdirSync(dirname(pointer), { recursive: true })
      writeFileSync(pointer, before)
    }
  }
  process.once('exit', restore)
  await run(vite, ['build'])
  restore()
  process.off('exit', restore)
  await run('scripts/inline-critical-css.mjs')
  await run('scripts/build-front.ts')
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
  })
} else {
  await buildCloudflare()
  const { startLocalSite } = await import('./local-site.ts')
  await startLocalSite({ port, devVars: '' })
  banner()
}
