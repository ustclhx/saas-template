// 在构建产物上逐条核对错误出口：只返回固定错误与通用提示，并在服务端留下这次请求的诊断记录。
// 由 `pnpm --filter @saas/web test:front` 在 run.mjs 之后运行，也可在构建后单独运行（不需要 Docker）。
// 依赖都在本机，数据是假值；在只含必要变量的子进程里运行，文件放新建的临时目录。只输出每条出口的结论。
import { spawnSync } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import {
  errorEvents,
  hasDiagnosis,
  hasRequestLog,
  logEntries,
} from '../../scripts/error-records.mjs'

// 只有父进程启动子进程时带上；直接运行一律先清理环境
const ISOLATED = '--isolated'
if (process.argv[2] === ISOLATED) await main()
else {
  const directory = mkdtempSync(join(tmpdir(), 'error-exit-'))
  try {
    const { status } = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ISOLATED], {
      stdio: 'inherit',
      env: {
        PATH: process.env.PATH,
        HOME: directory,
        TMPDIR: directory,
        WRANGLER_SEND_METRICS: 'false',
      },
    })
    process.exitCode = status ?? 1
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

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

/** 只写停在哪一步、类型与固定的原因：说明文字可能带日志内容 */
function stopped(step, error) {
  const kind = error instanceof Error ? error.name : typeof error
  return `检查没有跑完：停在${step}（${kind === 'LocalSiteError' ? error.reason : kind}）`
}

async function main() {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const { startLocalSite } = await import('../../scripts/local-site.ts')
  const { fallbackDevVars, mergeDevVars } = await import('../../scripts/prerender-env.ts')
  const { publicReadFunctionId } = await import('../../scripts/public-read-function-ids.ts')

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

  const input = `fixture-input-${randomBytes(12).toString('hex')}`
  let log = ''

  const PRIVATE = [
    token,
    signature,
    signed,
    input,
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

  /** 换一个新的运行实例：同一实例里连续的相同事件只发一次，各用一个才能分别核对 */
  const start = () =>
    startLocalSite({
      database: databaseUrl,
      devVars: mergeDevVars(
        fallbackDevVars() ?? '',
        `BETTER_AUTH_SECRET=${secret}\nSENTRY_ENVIRONMENT=smoke\nSENTRY_DSN=http://fixture@127.0.0.1:${sentryPort}/1\n`,
      ),
      prepareMain: (config) => {
        config.vars = { ...config.vars, SENTRY_ENVIRONMENT: 'smoke' }
      },
      onMainLog: (text) => {
        log += text
      },
    })
  let site
  /** 正在做哪一步，中途出错时报出来 */
  let step = '准备'
  try {
    const titles = notices(root)
    const account = `/_serverFn/${publicReadFunctionId('src/features/settings/account.functions.ts', 'getAccount')}`
    const check = async (name, path, headers, status, notice, source) => {
      const before = { log: log.length, events: events.length, connections }
      const problems = []
      const expect = (ok, message) => {
        if (!ok) problems.push(message)
      }
      const response = await fetch(site.url + path, {
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
        headers: { cookie, ...headers(site.url) },
      })
      const text = await response.text()
      expect(response.status === status, `状态是 ${response.status}，应为 ${status}`)
      const requestId = response.headers.get('x-request-id')
      expect(requestId, '响应没有请求编号')
      if (typeof notice === 'string') expect(text === notice, '正文不是既有的固定正文')
      else if (notice instanceof RegExp) expect(notice.test(text), '没有返回固定错误')
      else
        expect(
          notice.some((title) => text.includes(title.replaceAll("'", '&#x27;'))),
          '没有显示通用提示',
        )
      const inResponse = count(text + JSON.stringify([...response.headers]))
      expect(inResponse === 0, `响应里有 ${inResponse} 类不该出现的内容`)
      if (source) expect(connections > before.connections, '没有连接数据库')
      const written = {
        日志: () => log.slice(before.log),
        Sentry: () => events.slice(before.events).join('\n'),
      }
      const recorded = () => ({
        logs: logEntries(written.日志()),
        events: errorEvents(events.slice(before.events)),
      })
      if (source)
        expect(
          await until(() => hasDiagnosis(source, requestId, recorded())),
          `${source} 里没有这次请求的目标错误`,
        )
      expect(
        await until(() => hasRequestLog(requestId, path.split('?')[0], status, recorded().logs)),
        '日志里没有这次请求',
      )
      for (const [place, read] of Object.entries(written)) {
        const found = count(read())
        expect(found === 0, `${place}里有 ${found} 类不该出现的内容`)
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
    // 认证库对这个接口的既有固定正文
    const session = '{"message":"Failed to get session","code":"FAILED_TO_GET_SESSION"}'
    // 每条出口：地址、请求头、预期状态、正文、目标诊断的来源（null 表示没有）
    const rounds = [
      [
        ['函数', account, rpc, 200, /"INTERNAL_ERROR"/, 'Sentry'],
        ['解析不了的函数请求', `${account}?payload=${input}`, rpc, 500, /"INTERNAL_ERROR"/, null],
      ],
      [
        ['应用页面', '/app', html, 500, titles[500], 'Sentry'],
        ['后台页面', '/admin', html, 503, titles[503], 'admin.gate_unavailable'],
        ['会话接口', '/api/auth/get-session', () => ({}), 500, session, 'auth.library_log'],
      ],
      [['账号页面', '/account', html, 500, titles[500], 'Sentry']],
    ]
    for (const [index, round] of rounds.entries()) {
      const at = `第 ${index + 1} 轮`
      step = `${at}结束上一轮的站点`
      await site?.stop()
      step = `${at}启动站点`
      site = await start()
      step = `${at}预热`
      // 预热：新实例第一次动态请求要加载整个应用，较大的项目在本机要几十秒，不能算进下面的 15 秒。
      // 不带会话调用同一个函数，不连数据库，也不产生要核对的事件
      const warm = await fetch(site.url + account, {
        redirect: 'manual',
        signal: AbortSignal.timeout(90_000),
        headers: rpc(site.url),
      })
      await warm.arrayBuffer()
      for (const exit of round) {
        step = `${at}核对「${exit[0]}」`
        await check(...exit)
      }
    }
    step = '汇总'
    // 迟到的日志与事件
    await new Promise((done) => setTimeout(done, 1_000))
    if (count(log) + count(events.join('\n')) > 0)
      failures.push('汇总：日志或事件里有不该出现的内容')
  } catch (error) {
    failures.push(stopped(step, error))
  } finally {
    // 停不下来也要继续：先记下，再关监听器、输出汇总
    await site?.stop().catch((error) => failures.push(stopped('结束最后的站点', error)))
    sentry.close()
    database.close()
  }
  console.log(
    failures.length > 0
      ? `错误出口检查失败：\n- ${failures.join('\n- ')}`
      : `错误出口检查通过：${passed.join('，')}`,
  )
  process.exit(failures.length > 0 ? 1 : 0)
}
