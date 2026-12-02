import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { runCommand } from './lib/exec.mjs'

/**
 * add-growth-autoprovision 任务 4.3（design 决策 6）：Google 桌面 OAuth。
 *
 * - `pnpm growth:provision login google`：本机 127.0.0.1 随机端口起回调，PKCE（S256）加 state 校验，一次申请
 *   siteverification 与 webmasters 两个 scope（access_type=offline、prompt=consent 以确保拿到刷新令牌），
 *   刷新令牌经 keychain.write（security -i 标准输入）写入 growth-google-refresh-token。全程不打印令牌；
 *   授权地址不含密钥，可以打印，并尝试用 `open` 打开。
 * - gsc 步骤每次运行用刷新令牌换短期访问令牌，只放在内存中；刷新令牌失效（invalid_grant）时提示重新 login。
 *
 * 出处（2026-12-02 核对）：
 * - 桌面应用、回环地址回调与 PKCE：https://developers.google.com/identity/protocols/oauth2/native-app
 * - 授权端点 https://accounts.google.com/o/oauth2/v2/auth、令牌端点 https://oauth2.googleapis.com/token、
 *   刷新令牌与 invalid_grant：同上页「Refreshing an access token」「Token expiration」
 * - openid email 与 ID token 的 aud / iss / email 声明：https://developers.google.com/identity/openid-connect/openid-connect
 *   （「Validating an ID token」：直接从令牌端点经 HTTPS 取得的 ID token 可以不校验签名，但要核对 aud、iss 与 exp）
 * - Testing 状态下刷新令牌 7 天过期：https://developers.google.com/identity/protocols/oauth2#expiration
 * - 吊销令牌（2026-12-02 核对）：https://developers.google.com/identity/protocols/oauth2/native-app 「Token revocation」：
 *   向 https://oauth2.googleapis.com/revoke 发请求，令牌作为 token 参数，content-type 为 application/x-www-form-urlencoded，
 *   成功 200、失败 400 加错误码。官方示例把 token 放在查询串；本实现按 RFC 7009 §2.1
 *   （https://www.rfc-editor.org/rfc/rfc7009#section-2.1）用 POST 表单正文传递，令牌不进 URL。
 * - scope：https://developers.google.com/site-verification/v1/getting_started 、
 *   https://developers.google.com/webmaster-tools/v1/how-tos/authorizing
 */

export const GOOGLE_CLIENT_ITEM = 'growth-google-oauth-client'
export const GOOGLE_CLIENT_ENV = 'GROWTH_GOOGLE_OAUTH_CLIENT'
export const GOOGLE_REFRESH_ITEM = 'growth-google-refresh-token'
export const GOOGLE_REFRESH_ENV = 'GROWTH_GOOGLE_REFRESH_TOKEN'
/** 期望授权的 Google 账号（个人信息，不是密钥）：配置后授权账号必须一致，否则不写刷新令牌。 */
export const GOOGLE_ACCOUNT_ITEM = 'growth-google-account'
export const GOOGLE_ACCOUNT_ENV = 'GROWTH_GOOGLE_ACCOUNT'
/** 业务需要的 scope：站点验证与 Search Console。 */
export const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/siteverification',
  'https://www.googleapis.com/auth/webmasters',
]
/**
 * login 时另外申请 openid email，只用来从 ID token 读出授权账号的邮箱：回调地址只绑本机端口，
 * 本机其他进程可能抢先回调，主人也可能有多个 Google 账号，写入刷新令牌前要确认是哪个账号（design 决策 6）。
 */
export const LOGIN_SCOPES = ['openid', 'email', ...GOOGLE_SCOPES]
const ID_TOKEN_ISSUERS = ['https://accounts.google.com', 'accounts.google.com']
const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'
const REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke'
const LOGIN_HINT = '重新运行 `pnpm growth:provision login google`，以主人账号授权'

export class GoogleAuthError extends Error {
  constructor(message, { code, status } = {}) {
    super(message)
    this.name = 'GoogleAuthError'
    this.code = code
    this.status = status
  }
}

/** 解析 Google 下载的桌面客户端 JSON（`installed` 结构）；失败信息不含原文。 */
export function parseClientJson(text) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new GoogleAuthError(`${GOOGLE_CLIENT_ITEM} 不是有效的 JSON`, { code: 'bad_client' })
  }
  const installed = parsed?.installed
  if (!installed) {
    const kind = parsed?.web ? '「Web 应用」' : '未知类型'
    throw new GoogleAuthError(
      `${GOOGLE_CLIENT_ITEM} 是${kind}客户端，需要在 GCP 创建「桌面应用」OAuth 客户端并存入下载的 JSON`,
      { code: 'bad_client' },
    )
  }
  if (!installed.client_id || !installed.client_secret)
    throw new GoogleAuthError(`${GOOGLE_CLIENT_ITEM} 缺少 client_id 或 client_secret`, {
      code: 'bad_client',
    })
  return { clientId: installed.client_id, clientSecret: installed.client_secret }
}

/** 读取客户端 JSON；client_secret 单独登记到 redact（错误信息可能只回显它）。 */
export async function readGoogleClient(keychain, redact) {
  const raw = await keychain.read(GOOGLE_CLIENT_ITEM, { envVar: GOOGLE_CLIENT_ENV })
  if (!raw.ok) return { ok: false, message: raw.message }
  try {
    const client = parseClientJson(raw.value)
    redact?.add(client.clientSecret)
    return { ok: true, client }
  } catch (error) {
    return { ok: false, message: error.message }
  }
}

/** gsc 步骤读取凭据；缺失项按 { item, how } 返回。 */
export async function readGoogleCredentials({ keychain, redact }) {
  const missing = []
  const client = await readGoogleClient(keychain, redact)
  if (!client.ok)
    missing.push({
      item: GOOGLE_CLIENT_ITEM,
      how: `${client.message}。内容为 GCP「桌面应用」OAuth 客户端的 JSON（启用 Site Verification API 与 Search Console API），见 docs/runbooks/growth-provision.md`,
    })
  const refresh = await keychain.read(GOOGLE_REFRESH_ITEM, { envVar: GOOGLE_REFRESH_ENV })
  if (!refresh.ok)
    missing.push({
      item: GOOGLE_REFRESH_ITEM,
      how: `${refresh.message}。${client.ok ? '' : `先存入 ${GOOGLE_CLIENT_ITEM}，再`}运行 \`pnpm growth:provision login google\` 生成`,
    })
  if (missing.length > 0) return { ok: false, missing }
  return { ok: true, client: client.client, refreshToken: refresh.value }
}

/** PKCE：43 字符的 verifier 与 S256 challenge。 */
export function createPkce() {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge, method: 'S256' }
}

export function buildAuthUrl({ clientId, redirectUri, state, challenge }) {
  const query = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: LOGIN_SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  })
  return `${AUTH_ENDPOINT}?${query}`
}

const PAGE = (text) =>
  `<!doctype html><meta charset="utf-8"><title>growth:provision</title><p>${text}</p>`

/**
 * 回调服务器：只监听 127.0.0.1 的随机端口。state 不符的请求返回 400 并继续等待（不接受其中的 code）；
 * Google 返回 error 且 state 正确时结束等待并报错；超时报错。
 */
export async function startCallbackServer({ state, timeoutMs = 300_000 }) {
  let settle
  const code = new Promise((resolve, reject) => {
    settle = { resolve, reject }
  })
  // 调用方在 await code 之前就可能关闭服务器；先挂一个空处理，避免未处理的拒绝
  code.catch(() => {})
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== '/') {
      response.writeHead(404).end()
      return
    }
    if (url.searchParams.get('state') !== state) {
      response.writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
      response.end(PAGE('state 不符，已拒绝。'))
      return
    }
    const error = url.searchParams.get('error')
    const value = url.searchParams.get('code')
    response.writeHead(error || !value ? 400 : 200, { 'content-type': 'text/html; charset=utf-8' })
    if (error || !value) {
      response.end(PAGE('授权未完成，可以关闭此页面，回到终端查看。'))
      // error 是 Google 定义的短代码（如 access_denied），不含密钥
      settle.reject(
        new GoogleAuthError(`授权未完成：${error ?? '回调中没有 code'}`, { code: error }),
      )
      return
    }
    response.end(PAGE('授权完成，可以关闭此页面。'))
    settle.resolve(value)
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { address, port } = server.address()
  const timer = setTimeout(
    () => settle.reject(new GoogleAuthError('等待授权回调超时', { code: 'timeout' })),
    timeoutMs,
  )
  timer.unref?.()
  return {
    address,
    port,
    redirectUri: `http://127.0.0.1:${port}`,
    code,
    close() {
      clearTimeout(timer)
      server.closeAllConnections?.()
      server.close()
    },
  }
}

/** 令牌端点调用；错误只保留 HTTP 状态与 Google 的 error 短代码。 */
async function tokenRequest(fetch, params) {
  let response
  try {
    response = await fetch(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
      // 请求体含 client_secret 与授权码 / 刷新令牌：不跟随重定向
      redirect: 'error',
    })
  } catch (error) {
    throw new GoogleAuthError(
      `Google 令牌端点网络错误（${error?.cause?.code ?? error?.name ?? 'unknown'}）`,
      { code: 'network' },
    )
  }
  let payload = null
  try {
    payload = await response.json()
  } catch {}
  if (!response.ok) {
    const code = typeof payload?.error === 'string' ? payload.error : undefined
    throw new GoogleAuthError(
      `Google 令牌端点返回 HTTP ${response.status}${code ? `（${code}）` : ''}`,
      { code, status: response.status },
    )
  }
  return payload ?? {}
}

/** 授权码换令牌；返回 { refreshToken, accessToken, scopes }。 */
export async function exchangeCode({ fetch, client, code, verifier, redirectUri }) {
  const payload = await tokenRequest(fetch, {
    code,
    client_id: client.clientId,
    client_secret: client.clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
    code_verifier: verifier,
  })
  return {
    refreshToken: payload.refresh_token,
    accessToken: payload.access_token,
    idToken: payload.id_token,
    scopes: String(payload.scope ?? '')
      .split(' ')
      .filter(Boolean),
  }
}

/**
 * 刷新令牌换访问令牌。invalid_grant（被撤销、过期、Testing 状态 7 天到期）抛 code 为 invalid_grant 的错误，
 * 调用方据此报 blocked 并提示重新 login。访问令牌登记到 redact。
 */
export async function getAccessToken({ fetch, client, refreshToken, redact }) {
  let payload
  try {
    payload = await tokenRequest(fetch, {
      client_id: client.clientId,
      client_secret: client.clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    })
  } catch (error) {
    if (error.code === 'invalid_grant')
      throw new GoogleAuthError(`Google 刷新令牌已失效（invalid_grant）：${LOGIN_HINT}`, {
        code: 'invalid_grant',
        status: error.status,
      })
    throw error
  }
  if (!payload.access_token)
    throw new GoogleAuthError('Google 令牌端点没有返回访问令牌', { code: 'no_access_token' })
  redact?.add(payload.access_token)
  return payload.access_token
}

/**
 * 从令牌端点返回的 ID token 读出授权账号邮箱。令牌经 HTTPS 直接取自 Google 令牌端点，按 OIDC 规范可不校验签名，
 * 但要核对 aud（本客户端）、iss（Google）、exp 与 email_verified（必须为 true）。失败时的错误信息不含令牌内容。
 */
export function accountFromIdToken(idToken, clientId, now = Date.now()) {
  let claims
  try {
    const [, payload] = String(idToken ?? '').split('.')
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    throw new GoogleAuthError('Google 没有返回有效的 ID token，无法确认授权账号', {
      code: 'bad_id_token',
    })
  }
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
  if (!audiences.includes(clientId))
    throw new GoogleAuthError('ID token 的 aud 不是本客户端', { code: 'bad_id_token' })
  if (!ID_TOKEN_ISSUERS.includes(claims.iss))
    throw new GoogleAuthError('ID token 的 iss 不是 Google', { code: 'bad_id_token' })
  if (typeof claims.exp !== 'number' || claims.exp * 1000 <= now)
    throw new GoogleAuthError('ID token 已过期', { code: 'bad_id_token' })
  // email_verified 必须明确为 true：缺少该声明或取其他值都不能确认邮箱属于授权账号
  if (typeof claims.email !== 'string' || !claims.email || claims.email_verified !== true)
    throw new GoogleAuthError('ID token 中没有已验证的邮箱', { code: 'bad_id_token' })
  return claims.email.toLowerCase()
}

/**
 * 吊销刚签发的令牌（账号不一致时用，令牌不写入钥匙串）。令牌放在 POST 表单正文中，不进 URL，不跟随重定向。
 * 不抛错：返回 { ok: true } 或 { ok: false, reason }，reason 只含 HTTP 状态、Google 的 error 短代码或网络错误名。
 */
export async function revokeToken({ fetch, token }) {
  if (!token) return { ok: false, reason: '没有可吊销的令牌' }
  let response
  try {
    response = await fetch(REVOKE_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }).toString(),
      redirect: 'error',
    })
  } catch (error) {
    return { ok: false, reason: `网络错误（${error?.cause?.code ?? error?.name ?? 'unknown'}）` }
  }
  if (response.ok) return { ok: true }
  let code
  try {
    const payload = await response.json()
    if (typeof payload?.error === 'string') code = payload.error
  } catch {}
  return { ok: false, reason: `HTTP ${response.status}${code ? `（${code}）` : ''}` }
}

async function openInBrowser(url) {
  if (process.platform !== 'darwin') return false
  // 授权地址只含 client_id、state 与 code_challenge，不含密钥，可以作为子进程参数
  const result = await runCommand('open', [url], { timeoutMs: 10_000 })
  return result.code === 0
}

/**
 * `pnpm growth:provision login google`。签名与 provision.mjs 的 LOGIN_PROVIDERS 一致；
 * open、listen、timeoutMs 供测试注入。
 */
export async function loginGoogle({
  keychain,
  redact,
  log,
  fetch = globalThis.fetch,
  open = openInBrowser,
  listen = startCallbackServer,
  timeoutMs = 300_000,
  now = Date.now,
}) {
  const client = await readGoogleClient(keychain, redact)
  if (!client.ok)
    throw new GoogleAuthError(
      `${client.message}。先在 GCP 创建「桌面应用」OAuth 客户端，把下载的 JSON 存入钥匙串 ${GOOGLE_CLIENT_ITEM}`,
    )
  const pkce = createPkce()
  const state = randomBytes(16).toString('base64url')
  redact.add(pkce.verifier)
  const server = await listen({ state, timeoutMs })
  try {
    const url = buildAuthUrl({
      clientId: client.client.clientId,
      redirectUri: server.redirectUri,
      state,
      challenge: pkce.challenge,
    })
    log(
      `在浏览器中打开下面的地址，用主人的 Google 账号授权（等待最多 ${Math.round(timeoutMs / 60_000)} 分钟）：\n${url}`,
    )
    try {
      await open(url)
    } catch {}
    const code = await server.code
    redact.add(code)
    const tokens = await exchangeCode({
      fetch,
      client: client.client,
      code,
      verifier: pkce.verifier,
      redirectUri: server.redirectUri,
    })
    redact.add(tokens.accessToken)
    redact.add(tokens.refreshToken)
    redact.add(tokens.idToken)
    const account = accountFromIdToken(tokens.idToken, client.client.clientId, now())
    // 邮箱是个人信息：只打印在本机终端，不写清单、仓库文档或日志文件。先打印，再读期望账号
    // （钥匙串读到的值会登记到 redact，之后同一邮箱会显示为已隐藏）
    log(`授权账号：${account}`)
    const expected = await keychain.read(GOOGLE_ACCOUNT_ITEM, { envVar: GOOGLE_ACCOUNT_ENV })
    if (!expected.ok && expected.reason !== 'missing')
      throw new GoogleAuthError(`${expected.message}；无法核对授权账号，未写入钥匙串`)
    if (expected.ok && expected.value.trim().toLowerCase() !== account) {
      // 刷新令牌不写入钥匙串，但它在 Google 侧仍然有效：顺手吊销；失败只告警，仍按账号不一致报错
      const revoked = await revokeToken({ fetch, token: tokens.refreshToken ?? tokens.accessToken })
      log(
        revoked.ok
          ? '已吊销本次为该账号签发的令牌'
          : `警告：吊销本次签发的令牌失败（${revoked.reason}），请到该 Google 账号的「第三方应用和服务」中移除此应用`,
      )
      throw new GoogleAuthError(
        `授权账号与 ${GOOGLE_ACCOUNT_ITEM} 配置的账号不一致，未写入钥匙串：请在浏览器中切换到期望的 Google 账号后${LOGIN_HINT}`,
        { code: 'account_mismatch' },
      )
    }
    if (expected.ok) log(`授权账号与 ${GOOGLE_ACCOUNT_ITEM} 一致`)
    else
      log(
        `提示：可以把期望的 Google 账号存入钥匙串 ${GOOGLE_ACCOUNT_ITEM}（或环境变量 ${GOOGLE_ACCOUNT_ENV}），之后 login 会拒绝其他账号`,
      )
    const missingScopes = GOOGLE_SCOPES.filter((scope) => !tokens.scopes.includes(scope))
    if (missingScopes.length > 0)
      throw new GoogleAuthError(`授权时没有勾选 ${missingScopes.join('、')}：${LOGIN_HINT}`)
    if (!tokens.refreshToken)
      throw new GoogleAuthError(
        `Google 没有返回刷新令牌：到 Google 账号的第三方访问中移除该应用后，${LOGIN_HINT}`,
      )
    await keychain.write(GOOGLE_REFRESH_ITEM, tokens.refreshToken)
    log(`已写入钥匙串 ${GOOGLE_REFRESH_ITEM}（account growth）`)
  } finally {
    server.close()
  }
}
