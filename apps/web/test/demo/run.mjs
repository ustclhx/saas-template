// 在真实的本地演示产物上核对「只能在本机看、发布不了」（openspec add-local-demo-mode 决策 8）：
// 本机的环境变量与环境文件进不来；停下后 Wrangler 在产物目录里发布不出主 Worker 与前置；没有启动时给的条件，主 Worker 拒绝运行。
// 用法：pnpm --filter @saas/web test:demo。自己构建演示，不用 dist，也不连外部服务；自托管入口的条件由单元测试覆盖。
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { demoBuildCleanup } from '../../scripts/local-demo-build.mjs'
import {
  freePort,
  localDirectory,
  onExit,
  startWorker,
  stopGroup,
  trackGroup,
} from '../../scripts/local-site.ts'

const web = fileURLToPath(new URL('../../', import.meta.url))
const output = join(web, '.wrangler/local-demo/cloudflare')
const PROBE = 'demo-probe-must-not-leak'
const probes = {
  SENTRY_ENVIRONMENT: 'production',
  BETTER_AUTH_SECRET: PROBE,
  CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: `postgres://${PROBE}@localhost:1/x`,
}
// 演示不许在 CI 里构建，这里是它自己的检查
const { CI, CLOUDFLARE_ENV: _, WRANGLER_DEPLOY_CONFIG: __, ...clean } = process.env

// 本机可能有真的环境文件，不去碰；CI 里没有，放上占位的
if (CI) {
  const text = Object.entries(probes)
    .map(([key, value]) => `${key}=${value}\n`)
    .join('')
  const files = ['.dev.vars', '.env', '.env.local', '../../.env', '../../.env.worktree']
    .map((file) => join(web, file))
    .filter((file) => !existsSync(file))
  onExit(() => {
    for (const file of files) rmSync(file, { force: true })
  })
  for (const file of files) writeFileSync(file, text, { flag: 'wx' })
}

const pointer = join(web, '.wrangler/deploy/config.json')
const readPointer = () => (existsSync(pointer) ? readFileSync(pointer, 'utf8') : null)
const before = readPointer()
// 中断时演示进程被直接结束，来不及自己收尾
onExit(demoBuildCleanup(web))

const demo = spawn(process.execPath, ['scripts/local-demo.mjs', 'preview'], {
  cwd: web,
  detached: true,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...clean, ...probes, WEB_PORT: String(await freePort()) },
})
const group = trackGroup(demo)
let log = ''
const url = await new Promise((resolve, reject) => {
  const keep = (chunk) => {
    log += chunk
    const found = log.match(/本地演示：(http:\S+)/)
    if (found) resolve(found[1])
  }
  demo.stdout.on('data', keep)
  demo.stderr.on('data', keep)
  demo.once('exit', (code) => reject(new Error(`演示没有启动（退出码 ${code}）：\n${log}`)))
})
const home = await fetch(url)
const health = await fetch(`${url}/api/health`)
const pages = `${await home.text()}${await (await fetch(`${url}/login`)).text()}`
assert.deepEqual([home.status, health.status, (await health.json()).mode], [200, 503, 'demo'])
assert.ok(!`${pages}${log}`.includes(PROBE), '本机的变量进了演示的页面或日志')
const exited = new Promise((done) => demo.once('exit', done))
demo.kill('SIGINT')
await exited
await stopGroup(group)
assert.equal(readPointer(), before, '.wrangler/deploy/config.json 没有恢复')
console.log('[test:demo] 首页 200、健康接口 503，本机变量没有进来')

for (const worker of ['server', 'front'])
  for (const [cwd, args] of [
    [web, ['--config', join(output, worker, 'wrangler.json')]],
    // 在产物目录里直接运行，Wrangler 会往上找配置；指明入口文件也一样
    [join(output, worker), ['index.js']],
  ]) {
    const { status, stdout, stderr } = spawnSync(
      join(web, 'node_modules/.bin/wrangler'),
      ['deploy', '--dry-run', '--outdir', localDirectory(), ...args],
      { cwd, encoding: 'utf8', env: { ...clean, WRANGLER_SEND_METRICS: 'false' } },
    )
    assert.ok(status, `Wrangler 接受了演示产物（${worker}）：\n${stdout}${stderr}`)
  }
console.log('[test:demo] Wrangler 离线 dry-run 不接受演示的主 Worker 与前置')

// 就算有人给它写好配置，没有启动条件也不运行；此时动态地址都是 500，用静态脚本判断端口就绪
const directory = localDirectory()
const config = join(directory, 'wrangler.json')
writeFileSync(
  config,
  JSON.stringify({
    name: 'demo',
    main: join(output, 'server/index.js'),
    compatibility_date: '2026-10-01',
    compatibility_flags: ['nodejs_compat'],
    no_bundle: true,
    rules: [{ type: 'ESModule', globs: ['**/*.js'] }],
    assets: {
      binding: 'ASSETS',
      directory: join(output, 'client'),
      html_handling: 'none',
      run_worker_first: ['/*.html'],
    },
    vars: { APP_URL: 'http://localhost', SENTRY_ENVIRONMENT: 'development' },
  }),
)
const asset = readdirSync(join(output, 'client/assets')).find((name) => name.endsWith('.js'))
const bare = await startWorker({
  config,
  directory,
  port: await freePort(),
  ready: `/assets/${asset}`,
})
for (const path of ['/login', '/api/health'])
  assert.equal((await fetch(bare.url + path)).status, 500, `${path} 没有启动条件也运行了`)
await bare.stop()
console.log('[test:demo] 没有启动条件时主 Worker 拒绝运行')
