// 在构建产物上检查：数据库不可用时，函数、页面与接口只返回固定错误和通用提示。
// 用法（先构建 web）：node scripts/check-error-exit.mjs
// 所有依赖都在本机：数据库端口由本进程占住并立即断开连接，Sentry 指向本机接收端，会话是假值；
// 在只含必要变量的子进程里运行，配置与存储放临时目录。只输出每条出口的结论，不输出日志与事件的内容。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'

const DIRECTORY = 'ERROR_EXIT_DIRECTORY'
if (!process.env[DIRECTORY]) {
  const directory = mkdtempSync(join(tmpdir(), 'error-exit-'))
  try {
    const { status } = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
      stdio: 'inherit',
      env: {
        PATH: process.env.PATH,
        HOME: directory,
        TMPDIR: directory,
        WRANGLER_SEND_METRICS: 'false',
        [DIRECTORY]: directory,
      },
    })
    process.exitCode = status ?? 1
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
} else await main(process.env[DIRECTORY])

function listen(server) {
  return new Promise((done, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => done(server.address().port))
  })
}

/** 通用提示的标题（全部语言）：500 用出错提示，503 用暂时不可用提示 */
function notices(root) {
  const found = { 500: [], 503: [] }
  for (const locale of readdirSync(join(root, 'messages'), { withFileTypes: true })) {
    if (!locale.isDirectory()) continue
    const directory = join(root, 'messages', locale.name)
    for (const file of readdirSync(directory).filter((name) => name.endsWith('.json')))
      for (const [key, value] of Object.entries(
        JSON.parse(readFileSync(join(directory, file), 'utf8')),
      )) {
        if (/^(?:common|marketing)_error_title$/.test(key)) found[500].push(value)
        if (/^(?:common|marketing)_unavailable_title$/.test(key)) found[503].push(value)
      }
  }
  return found
}

async function main(directory) {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const built = join(root, 'dist/server/wrangler.json')
  if (!existsSync(built)) throw new Error('缺少构建产物 apps/web/dist，请先构建 web')
  const { fallbackDevVars, mergeDevVars } = await import('./prerender-env.ts')
  const { unstable_startWorker } = await import('wrangler')

  let connections = 0
  const database = createServer((socket) => {
    connections++
    socket.on('error', () => {})
    socket.resetAndDestroy()
  })
  const events = []
  const sentry = createHttpServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    events.push(String(request.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body))
    response.end('{}')
  })
  const [databasePort, sentryPort] = await Promise.all([listen(database), listen(sentry)])
  const databaseUrl = `postgres://app:app@127.0.0.1:${databasePort}/db`

  const secret = randomBytes(32).toString('hex')
  const token = `fixture-session-${randomBytes(12).toString('hex')}`
  const signature = createHmac('sha256', secret).update(token).digest('base64')
  const signed = encodeURIComponent(`${token}.${signature}`)
  const cookie = `better-auth.session_token=${signed}; __Secure-better-auth.session_token=${signed}`

  const { configPath, userConfigPath, ai, ...config } = JSON.parse(readFileSync(built, 'utf8'))
  config.main = join(root, 'dist/server', config.main)
  config.assets = { ...config.assets, directory: join(root, 'dist/client') }
  config.vars = { ...config.vars, SENTRY_ENVIRONMENT: 'smoke' }
  assert.ok(config.hyperdrive?.length > 0, '构建配置里没有数据库绑定')
  config.hyperdrive = config.hyperdrive.map(({ binding, id }) => {
    process.env[`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`] = databaseUrl
    return { binding, id, localConnectionString: databaseUrl }
  })
  assert.ok(!/"remote":\s*true/.test(JSON.stringify(config)), '构建配置里有远程绑定')
  const configFile = join(directory, 'wrangler.json')
  writeFileSync(configFile, JSON.stringify(config))
  writeFileSync(
    join(directory, '.dev.vars'),
    mergeDevVars(
      fallbackDevVars() ?? '',
      `BETTER_AUTH_SECRET=${secret}\nSENTRY_ENVIRONMENT=smoke\nSENTRY_DSN=http://fixture@127.0.0.1:${sentryPort}/1\n`,
    ),
    { mode: 0o600 },
  )

  // 运行时的日志经本进程的标准输出打印：留在内存里检查，不再输出
  let log = ''
  const print = process.stdout.write.bind(process.stdout)
  for (const stream of [process.stdout, process.stderr])
    stream.write = (chunk, ...rest) => {
      log += chunk
      rest.find((item) => typeof item === 'function')?.()
      return true
    }

  const PRIVATE = [
    token,
    signature,
    signed,
    'Failed query',
    /\bselect\b[^\n]{0,400}\bfrom\b/i,
    'params:',
  ]
  const count = (text) =>
    PRIVATE.filter((item) => (item instanceof RegExp ? item.test(text) : text.includes(item)))
      .length
  const failures = []
  const passed = []
  const until = async (check) => {
    const deadline = Date.now() + 5_000
    while (!check() && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50))
    return check()
  }

  /** 换一个新的运行实例：Sentry 会丢掉同一实例里连续的相同错误，上报 Sentry 的出口各用一个才能分别核对 */
  const start = async () => {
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
    return { worker, origin: (await worker.url).origin }
  }
  let site
  try {
    const titles = notices(root)
    // 函数 ID 按 TanStack Start 的默认规则
    const id = createHash('sha256')
      .update('src/features/settings/account.functions.ts--getAccount_createServerFn_handler')
      .digest('hex')
    const check = async (name, path, headers, status, notice, sources) => {
      const before = { log: log.length, events: events.length, connections }
      const problems = []
      const expect = (ok, message) => {
        if (!ok) problems.push(message)
      }
      const response = await fetch(site.origin + path, {
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
        headers: { cookie, ...headers(site.origin) },
      })
      const text = await response.text()
      expect(response.status === status, `状态是 ${response.status}，应为 ${status}`)
      if (notice instanceof RegExp) expect(notice.test(text), '没有返回固定错误')
      else if (notice)
        expect(
          notice.some((title) => text.includes(title.replaceAll("'", '&#x27;'))),
          '没有显示通用提示',
        )
      const inResponse = count(text + JSON.stringify([...response.headers]))
      expect(inResponse === 0, `响应里有 ${inResponse} 类不该出现的内容`)
      expect(connections > before.connections, '没有连接数据库')
      const written = {
        日志: () => log.slice(before.log),
        Sentry: () => events.slice(before.events).join('\n'),
      }
      for (const source of sources)
        expect(
          await until(() => written[source]().includes('database_error')),
          `${source}里没有数据库错误`,
        )
      const line = `"path":"${path.split('?')[0]}","status":${status}`
      expect(await until(() => written.日志().includes(line)), '日志里没有这次请求')
      for (const [source, read] of Object.entries(written)) {
        const found = count(read())
        expect(found === 0, `${source}里有 ${found} 类不该出现的内容`)
      }
      if (problems.length > 0) failures.push(`${name}：${problems.join('；')}`)
      else passed.push(`${name} ${response.status}`)
    }

    const rpc = (origin) => ({
      'x-tsr-serverFn': 'true',
      'sec-fetch-site': 'same-origin',
      origin,
    })
    const html = () => ({ accept: 'text/html' })
    /**
     * 每条出口：地址、请求头、预期状态、正文断言，以及数据库错误应出现在哪里。
     * 函数与页面的错误上报 Sentry，后台入口与会话接口自己记日志；页面请求本身另有一行带状态的请求日志。
     */
    const rounds = [
      [['函数', `/_serverFn/${id}`, rpc, 200, /internal-error/, ['Sentry']]],
      [
        ['应用页面', '/app', html, 500, titles[500], ['Sentry']],
        ['后台页面', '/admin', html, 503, titles[503], ['日志']],
        ['会话接口', '/api/auth/get-session', () => ({}), 500, null, ['日志']],
      ],
      [['账号页面', '/account', html, 500, titles[500], ['Sentry']]],
    ]
    for (const round of rounds) {
      await site?.worker.dispose()
      site = await start()
      for (const exit of round) await check(...exit)
    }
    // 迟到的日志与事件
    await new Promise((done) => setTimeout(done, 1_000))
    if (count(log) + count(events.join('\n')) > 0)
      failures.push('汇总：日志或事件里有不该出现的内容')
  } catch (error) {
    // 只报类型：说明文字可能带日志内容
    failures.push(`检查没有跑完（${error instanceof Error ? error.name : typeof error}）`)
  } finally {
    await site?.worker.dispose()
    sentry.close()
    database.close()
  }
  print(
    failures.length > 0
      ? `错误出口检查失败：\n- ${failures.join('\n- ')}\n`
      : `错误出口检查通过：${passed.join('，')}\n`,
    () => process.exit(failures.length > 0 ? 1 : 0),
  )
}
