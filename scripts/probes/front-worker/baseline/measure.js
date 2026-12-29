// 一次测量的实际请求（add-front-worker design 7.2）：探针 Worker 与本机共用同一份代码。
// 只请求预发这一个域名；Cookie、邮箱、密码只在内存里用，返回值里没有。

export const TARGET = 'https://staging-app.ezarouter.cc'

/** 页面与接口。登录流程里的几步见 signInFlow */
export const PAGES = {
  home: '/',
  pricing: '/pricing',
  login: '/login',
  register: '/register',
  'forgot-password': '/forgot-password',
}

const SERVER_FUNCTIONS = {
  'pricing-data': ['src/features/marketing/pricing.functions.ts', 'getMarketingPricing'],
  impersonation: ['src/features/admin/impersonation.functions.ts', 'getImpersonation'],
  notifications: ['src/features/notifications/notifications.functions.ts', 'getNotifications'],
}

/** 站内接口的地址由源码路径与函数名算出（TanStack Start 生产构建的规则），两种结构下相同 */
async function serverFunction(name) {
  const [file, fn] = SERVER_FUNCTIONS[name]
  const entry = new TextEncoder().encode(`${file}--${fn}_createServerFn_handler`)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', entry))
  return `/_serverFn/${[...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

const FUNCTION_HEADERS = {
  origin: TARGET,
  'sec-fetch-site': 'same-origin',
  'x-tsr-serverFn': 'true',
  accept: 'application/x-tss-framed, application/x-ndjson, application/json',
}

/** 发一次请求。`sample` 是可以落盘的记录，`response` 与 `text` 只供流程内部使用 */
async function timed(target, path, { expect = 200, ...init } = {}) {
  const at = new Date()
  const base = { target, expectedStatus: expect, at: at.toISOString() }
  try {
    const response = await fetch(TARGET + path, { redirect: 'manual', ...init })
    const headersAt = Date.now()
    const text = await response.text()
    const endedAt = new Date()
    const sample = {
      ...base,
      endedAt: endedAt.toISOString(),
      exitCode: 0,
      status: response.status,
      colo: /-([A-Z]{3})$/.exec(response.headers.get('cf-ray') ?? '')?.[1] ?? null,
      placement:
        /^(?:local|remote)-[A-Z]{3}$/.exec(response.headers.get('cf-placement') ?? '')?.[0] ?? null,
      cache: response.headers.get('cf-cache-status'),
      waitMs: headersAt - at,
      totalMs: endedAt - at,
    }
    return { sample, response, text }
  } catch (error) {
    return {
      sample: {
        ...base,
        endedAt: new Date().toISOString(),
        exitCode: 1,
        status: null,
        colo: null,
        placement: null,
        error: String(error?.name ?? 'Error'),
      },
    }
  }
}

/** 先取一次不经过 Worker 的边缘地址：建好连接，后面的首字节就不含建连；它的耗时单独记下 */
async function connect() {
  const start = Date.now()
  const response = await fetch(`${TARGET}/cdn-cgi/trace`)
  await response.text()
  return Date.now() - start
}

export async function measurePage(target) {
  const edgeMs = await connect()
  const { sample } =
    target === 'pricing-data'
      ? await timed(target, await serverFunction(target), { headers: FUNCTION_HEADERS })
      : target === 'health'
        ? await timed(target, '/api/health')
        : await timed(target, PAGES[target])
  return [{ ...sample, edgeMs }]
}

function signIn(email, password, expect) {
  return timed('login-submit', '/api/auth/sign-in/email', {
    method: 'POST',
    expect,
    headers: {
      'content-type': 'application/json',
      origin: TARGET,
      // 预发用官方测试密钥，这是官方测试令牌
      'x-turnstile-token': 'XXXX.DUMMY.TOKEN.XXXX',
    },
    body: JSON.stringify({ email, password }),
  })
}

/** 登录提交 → /app 跳转 → 工作台页面 → 页面脚本就绪后并行的三个接口；最后退出这次会话 */
export async function signInFlow({ email, password }) {
  const edgeMs = await connect()
  const samples = []
  const step = async (promise) => {
    const result = await promise
    samples.push({ ...result.sample, edgeMs })
    return result.sample.status === result.sample.expectedStatus ? result : null
  }
  const signedIn = await step(signIn(email, password, 200))
  if (!signedIn) return samples
  const cookie = signedIn.response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ')
  const entry = await step(timed('app-redirect', '/app', { expect: 307, headers: { cookie } }))
  const location = entry && new URL(entry.response.headers.get('location') ?? '/', TARGET)
  if (location?.origin === TARGET && location.pathname.startsWith('/app/')) {
    const slug = location.pathname.split('/')[2]
    const headers = { ...FUNCTION_HEADERS, cookie }
    if (await step(timed('workbench', location.pathname, { headers: { cookie } }))) {
      const query = new URLSearchParams({ payload: notificationsPayload(slug) })
      const [impersonation, notifications] = await Promise.all(
        ['impersonation', 'notifications'].map(serverFunction),
      )
      await Promise.all([
        step(timed('impersonation', impersonation, { headers })),
        step(
          timed('get-session', '/api/auth/get-session?disableCookieCache=true', {
            headers: { cookie },
          }),
        ),
        step(timed('notifications', `${notifications}?${query}`, { headers })),
      ])
    }
  }
  await step(
    timed('sign-out', '/api/auth/sign-out', {
      method: 'POST',
      headers: { cookie, origin: TARGET, 'content-type': 'application/json' },
      body: '{}',
    }),
  )
  return samples
}

/** `{ data: { slug, offset: 0 } }` 按框架的序列化格式（seroval）写出 */
function notificationsPayload(slug) {
  const object = (i, keys, values) => ({ t: 10, i, p: { k: keys, v: values }, o: 0 })
  const data = object(
    1,
    ['slug', 'offset'],
    [
      { t: 1, s: slug },
      { t: 0, s: 0 },
    ],
  )
  return JSON.stringify({ t: object(0, ['data'], [data]), f: 63, m: [] })
}

/** 限流基线的一次尝试；`limiter` 区分是哪一层拦下的 */
export async function failedSignIn(email, password) {
  const { sample, text } = await signIn(email, password, 401)
  let code = null
  try {
    code = JSON.parse(text).code ?? null
  } catch {
    // 没有响应或不是 JSON
  }
  const limiter =
    sample.status !== 429 ? null : code === 'RATE_LIMITED' ? 'RL_AUTH' : 'better-auth 内置'
  return { ...sample, code: /^[A-Z_]{1,60}$/.test(code ?? '') ? code : null, limiter }
}
