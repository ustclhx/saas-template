// 未知错误的统一出口在构建产物上的检查：数据库连不上时，带会话的函数调用、页面与接口只交出固定错误。
// 用法（先构建 web）：node scripts/check-error-exit.mjs
// 数据库指向没有监听的本机端口，会话 Cookie 用临时密钥签名、内容是假值，Sentry 指向本机的接收端；
// 配置、本地变量与存储都放在临时目录，不改 dist，也不连外部服务。
import assert from 'node:assert/strict'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import { fallbackDevVars, mergeDevVars } from './prerender-env.ts'

const WEB_ROOT = fileURLToPath(new URL('..', import.meta.url))
const BUILT = join(WEB_ROOT, 'dist/server/wrangler.json')
if (!existsSync(BUILT)) throw new Error('缺少构建产物 apps/web/dist，请先构建 web')

/** 取一个空闲端口后立即释放：之后连它会被拒绝 */
const refusedPort = () =>
  new Promise((done, reject) => {
    const probe = createServer().on('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => done(port))
    })
  })

const events = []
const sentry = createHttpServer(async (request, response) => {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const body = Buffer.concat(chunks)
  events.push(String(request.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body))
  response.end('{}')
})
await new Promise((done) => sentry.listen(0, '127.0.0.1', done))

const directory = mkdtempSync(join(tmpdir(), 'saas-error-exit-'))
process.on('exit', () => rmSync(directory, { recursive: true, force: true }))
// 运行时的日志经本进程的标准输出打印，先留一份再照常输出
let log = ''
for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream)
  stream.write = (chunk, ...rest) => {
    log += chunk
    return process.env.ERROR_EXIT_VERBOSE ? write(chunk, ...rest) : true
  }
}

const secret = randomBytes(32).toString('hex')
const token = `fixture-session-${randomBytes(12).toString('hex')}`
const signature = createHmac('sha256', secret).update(token).digest('base64')
const signed = encodeURIComponent(`${token}.${signature}`)
const cookie = `better-auth.session_token=${signed}; __Secure-better-auth.session_token=${signed}`

const {
  configPath: _,
  userConfigPath: __,
  ai: ___,
  ...config
} = JSON.parse(readFileSync(BUILT, 'utf8'))
config.main = join(WEB_ROOT, 'dist/server', config.main)
config.assets = { ...config.assets, directory: join(WEB_ROOT, 'dist/client') }
config.vars = { ...config.vars, SENTRY_ENVIRONMENT: 'smoke' }
const configFile = join(directory, 'wrangler.json')
writeFileSync(configFile, JSON.stringify(config))
writeFileSync(
  join(directory, '.dev.vars'),
  mergeDevVars(
    fallbackDevVars() ?? '',
    `BETTER_AUTH_SECRET=${secret}\nSENTRY_ENVIRONMENT=smoke\nSENTRY_DSN=http://fixture@127.0.0.1:${sentry.address().port}/1\n`,
  ),
  { mode: 0o600 },
)
const database = `postgres://app:app@127.0.0.1:${await refusedPort()}/db`
for (const { binding } of config.hyperdrive ?? [])
  process.env[`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`] = database
process.env.WRANGLER_SEND_METRICS = 'false'
delete process.env.CLOUDFLARE_ENV

const { unstable_startWorker } = await import('wrangler')
const worker = await unstable_startWorker({
  config: configFile,
  dev: {
    server: { hostname: '127.0.0.1', port: 0 },
    inspector: false,
    persist: join(directory, 'state'),
    registry: join(directory, 'registry'),
    watch: false,
    remote: false,
  },
})

/** 与 TanStack Start 的默认函数 ID 相同（scripts/public-read-function-ids.ts） */
const functionPath = (file, name) =>
  `/_serverFn/${createHash('sha256').update(`${file}--${name}_createServerFn_handler`).digest('hex')}`
/** 响应、日志与 Sentry 事件里都不该出现：会话令牌、签名、SQL、驱动的说明 */
const PRIVATE = [
  token,
  signature,
  signed,
  'Failed query',
  /\bselect\b[^\n]{0,400}\bfrom\b/i,
  'params:',
]
const leaks = (text) =>
  PRIVATE.filter((item) => (item instanceof RegExp ? item.test(text) : text.includes(item)))

const failures = []
try {
  const { origin } = await worker.url
  const visit = async (path, headers) => {
    const response = await fetch(origin + path, {
      redirect: 'manual',
      headers: { cookie, ...headers },
    })
    return { status: response.status, headers: [...response.headers], text: await response.text() }
  }
  const rpc = { 'x-tsr-serverFn': 'true', 'sec-fetch-site': 'same-origin', origin }
  const account = functionPath('src/features/settings/account.functions.ts', 'getAccount')
  const results = {
    函数调用: await visit(account, rpc),
    应用页面: await visit('/app', { accept: 'text/html' }),
    账号页面: await visit('/account', { accept: 'text/html' }),
    后台页面: await visit('/admin', { accept: 'text/html' }),
    会话接口: await visit('/api/auth/get-session'),
  }
  // 事件在响应之后才发出
  await new Promise((done) => setTimeout(done, 3_000))
  for (const [name, result] of Object.entries({
    ...results,
    日志: { text: log },
    'Sentry 事件': { text: events.join('\n') },
  })) {
    const found = leaks(result.text + JSON.stringify(result.headers ?? ''))
    if (found.length > 0)
      failures.push(`${name}（${result.status ?? '-'}）带有：${found.length} 类内部内容`)
  }
  // 确认真的走到了断库错误，而不是跳去登录页之类的空跑
  assert.match(results.函数调用.text, /internal-error/, '函数调用没有交出固定错误')
  assert.match(log + events.join('\n'), /database_error/, '日志与事件里没有数据库错误')
  assert.ok(events.length > 0, 'Sentry 没有收到事件')
} catch (error) {
  failures.push(error.message)
} finally {
  await worker.dispose()
  sentry.close()
}
process.stdout.write = Object.getPrototypeOf(process.stdout).write
process.stdout.write(
  failures.length > 0
    ? `未知错误出口检查失败：\n- ${failures.join('\n- ')}\n`
    : '未知错误出口检查通过\n',
)
if (process.env.ERROR_EXIT_LOG) writeFileSync(process.env.ERROR_EXIT_LOG, log + events.join('\n'))
process.exit(failures.length > 0 ? 1 : 0)
