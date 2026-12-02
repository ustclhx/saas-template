import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import {
  accountFromIdToken,
  buildAuthUrl,
  createPkce,
  GOOGLE_SCOPES,
  getAccessToken,
  LOGIN_SCOPES,
  loginGoogle,
  parseClientJson,
  startCallbackServer,
} from './google-oauth.mjs'
import { createRedactor } from './lib/redact.mjs'
import { LOGIN_PROVIDERS, run } from './provision.mjs'
import { fakeKeychain } from './steps/cloudflare-dns.fakes.mjs'

const CLIENT_SECRET = 'GOCSPX-fake-client-secret-0005'
const CLIENT_JSON = JSON.stringify({
  installed: { client_id: '555-fake.apps.googleusercontent.com', client_secret: CLIENT_SECRET },
})
const REFRESH = '1//fake-refresh-token-0005'
const ACCESS = 'ya29.fake-access-token-0005'

const CLIENT_ID = '555-fake.apps.googleusercontent.com'
const NOW = Date.parse('2026-12-02T00:00:00Z')

/** 不签名的假 ID token（只用于解析声明）。 */
function idToken(claims = {}) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${part({ alg: 'RS256' })}.${part({
    iss: 'https://accounts.google.com',
    aud: CLIENT_ID,
    exp: NOW / 1000 + 3600,
    email: 'Owner@Example.com',
    email_verified: true,
    ...claims,
  })}.fake-signature`
}

/**
 * 假令牌端点：记录表单与 redirect 选项；scope、ID token 可调。
 * 吊销端点（revoke）按 revoke 选项返回：ok 为 200，invalid 为 400 invalid_token，network 为网络错误。
 */
function fakeTokenEndpoint({
  scope = LOGIN_SCOPES.join(' '),
  refreshToken = REFRESH,
  claims,
  revoke = 'ok',
} = {}) {
  const forms = []
  const redirects = []
  const revokes = []
  async function fetch(input, init) {
    if (String(input).startsWith('https://oauth2.googleapis.com/revoke')) {
      revokes.push({
        url: String(input),
        method: init.method,
        contentType: init.headers?.['content-type'],
        redirect: init.redirect,
        form: Object.fromEntries(new URLSearchParams(init.body)),
      })
      if (revoke === 'network')
        throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } })
      if (revoke === 'invalid')
        return Response.json(
          { error: 'invalid_token', error_description: REFRESH },
          { status: 400 },
        )
      return new Response(null, { status: 200 })
    }
    assert.equal(String(input), 'https://oauth2.googleapis.com/token')
    redirects.push(init.redirect)
    const form = new URLSearchParams(init.body)
    forms.push(Object.fromEntries(form))
    return Response.json({
      access_token: ACCESS,
      ...(refreshToken ? { refresh_token: refreshToken } : {}),
      id_token: idToken(claims),
      scope,
      token_type: 'Bearer',
    })
  }
  return { fetch, forms, redirects, revokes }
}

/** 模拟浏览器：收到授权地址后直接请求回调（可篡改 state）。 */
function fakeBrowser({ tamperFirst = false } = {}) {
  const opened = []
  const responses = []
  async function open(url) {
    opened.push(url)
    const auth = new URL(url)
    const redirect = auth.searchParams.get('redirect_uri')
    const state = auth.searchParams.get('state')
    if (tamperFirst) {
      const bad = await fetch(`${redirect}/?state=forged&code=attacker-code`)
      responses.push(bad.status)
    }
    const good = await fetch(`${redirect}/?state=${encodeURIComponent(state)}&code=good-code-0005`)
    responses.push(good.status)
  }
  return { open, opened, responses }
}

describe('Google OAuth（add-growth-autoprovision 4.3）', () => {
  it('login google 已在 LOGIN_PROVIDERS 中登记', () => {
    assert.equal(LOGIN_PROVIDERS.google, loginGoogle)
  })

  it('授权地址：两个 scope、offline、consent、PKCE S256；challenge 为 verifier 的 SHA-256', () => {
    const pkce = createPkce()
    assert.equal(pkce.verifier.length, 43)
    assert.equal(pkce.challenge, createHash('sha256').update(pkce.verifier).digest('base64url'))
    const url = new URL(
      buildAuthUrl({
        clientId: 'cid',
        redirectUri: 'http://127.0.0.1:5555',
        state: 's',
        challenge: pkce.challenge,
      }),
    )
    assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth')
    assert.deepEqual(url.searchParams.get('scope').split(' '), [
      'openid',
      'email',
      ...GOOGLE_SCOPES,
    ])
    assert.equal(url.searchParams.get('access_type'), 'offline')
    assert.equal(url.searchParams.get('prompt'), 'consent')
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
    assert.equal(url.searchParams.get('code_challenge'), pkce.challenge)
    assert.equal(url.searchParams.get('response_type'), 'code')
  })

  it('回调服务器只监听 127.0.0.1；state 不符时拒绝并继续等待正确的回调', async () => {
    const server = await startCallbackServer({ state: 'expected', timeoutMs: 5_000 })
    try {
      assert.equal(server.address, '127.0.0.1')
      assert.match(server.redirectUri, /^http:\/\/127\.0\.0\.1:\d+$/)
      const forged = await fetch(`${server.redirectUri}/?state=wrong&code=evil`)
      assert.equal(forged.status, 400)
      const missing = await fetch(`${server.redirectUri}/?code=evil`)
      assert.equal(missing.status, 400)
      const good = await fetch(`${server.redirectUri}/?state=expected&code=right`)
      assert.equal(good.status, 200)
      assert.equal(await server.code, 'right')
    } finally {
      server.close()
    }
  })

  it('Google 返回 error 时结束等待；超时报错', async () => {
    const denied = await startCallbackServer({ state: 's', timeoutMs: 5_000 })
    try {
      await fetch(`${denied.redirectUri}/?state=s&error=access_denied`)
      await assert.rejects(denied.code, /access_denied/)
    } finally {
      denied.close()
    }
    const slow = await startCallbackServer({ state: 's', timeoutMs: 20 })
    try {
      await assert.rejects(slow.code, /超时/)
    } finally {
      slow.close()
    }
  })

  it('完整登录：PKCE 换令牌，刷新令牌写入钥匙串，输出中不含任何令牌或 client_secret', async () => {
    const redact = createRedactor()
    const keychain = fakeKeychain({ 'growth-google-oauth-client': CLIENT_JSON }, redact)
    const token = fakeTokenEndpoint()
    const browser = fakeBrowser({ tamperFirst: true })
    const logs = []
    await loginGoogle({
      keychain,
      redact,
      log: (text) => logs.push(redact.apply(text)),
      fetch: token.fetch,
      open: browser.open,
      timeoutMs: 5_000,
      now: () => NOW,
    })
    assert.deepEqual(browser.responses, [400, 200])
    assert.deepEqual(keychain.writes, [{ service: 'growth-google-refresh-token', value: REFRESH }])
    const [form] = token.forms
    assert.equal(token.forms.length, 1)
    assert.equal(form.grant_type, 'authorization_code')
    assert.equal(form.code, 'good-code-0005')
    const challenge = new URL(browser.opened[0]).searchParams.get('code_challenge')
    assert.equal(createHash('sha256').update(form.code_verifier).digest('base64url'), challenge)
    assert.equal(form.redirect_uri, new URL(browser.opened[0]).searchParams.get('redirect_uri'))
    const output = logs.join('\n')
    assert.match(output, /accounts\.google\.com/)
    for (const secret of [REFRESH, ACCESS, CLIENT_SECRET, form.code_verifier, 'good-code-0005'])
      assert.ok(!output.includes(secret))
    // 未配置期望账号：打印授权账号邮箱，并提示可以配置
    assert.match(output, /授权账号：owner@example\.com/)
    assert.match(output, /可以把期望的 Google 账号存入钥匙串 growth-google-account/)
    // 令牌端点不跟随重定向
    assert.deepEqual(token.redirects, ['error'])
  })

  /** 以给定的钥匙串内容与 ID token 声明跑一次登录，返回写入记录、输出与错误。 */
  async function loginWith(values, claims, endpoint = {}) {
    const redact = createRedactor()
    const keychain = fakeKeychain({ 'growth-google-oauth-client': CLIENT_JSON, ...values }, redact)
    const token = fakeTokenEndpoint({ claims, ...endpoint })
    const logs = []
    let error
    try {
      await loginGoogle({
        keychain,
        redact,
        // 记录原文（不经 redact），断言令牌本身就没有被拼进输出
        log: (text) => logs.push(text),
        fetch: token.fetch,
        open: fakeBrowser().open,
        timeoutMs: 5_000,
        now: () => NOW,
      })
    } catch (caught) {
      error = caught
    }
    return { writes: keychain.writes, output: logs.join('\n'), error, revokes: token.revokes }
  }

  /** 输出与错误信息中不含任何注入的假密钥。 */
  function assertNoSecrets(result) {
    const text = `${result.output}\n${result.error?.message ?? ''}`
    for (const secret of [REFRESH, ACCESS, CLIENT_SECRET, 'good-code-0005'])
      assert.ok(!text.includes(secret), secret)
  }

  it('配置了期望账号且一致（大小写不敏感）：写入钥匙串', async () => {
    const result = await loginWith({ 'growth-google-account': 'OWNER@example.COM' })
    assert.equal(result.error, undefined)
    assert.deepEqual(result.writes, [{ service: 'growth-google-refresh-token', value: REFRESH }])
    assert.match(result.output, /授权账号：owner@example\.com/)
    assert.match(result.output, /授权账号与 growth-google-account 一致/)
  })

  it('配置了期望账号但授权的是另一个账号：报错，不写钥匙串', async () => {
    const result = await loginWith(
      { 'growth-google-account': 'owner@example.com' },
      { email: 'someone-else@example.org' },
    )
    assert.match(result.error?.message ?? '', /不一致，未写入钥匙串/)
    assert.equal(result.error.code, 'account_mismatch')
    assert.deepEqual(result.writes, [])
    assert.match(result.output, /授权账号：someone-else@example\.org/)
    // 顺手吊销刚签发的刷新令牌：POST 表单正文，令牌不进 URL，不跟随重定向
    assert.deepEqual(result.revokes, [
      {
        url: 'https://oauth2.googleapis.com/revoke',
        method: 'POST',
        contentType: 'application/x-www-form-urlencoded',
        redirect: 'error',
        form: { token: REFRESH },
      },
    ])
    assert.match(result.output, /已吊销本次为该账号签发的令牌/)
    assertNoSecrets(result)
  })

  it('账号不一致且吊销失败：只告警，仍报 account_mismatch，输出不含令牌', async () => {
    for (const revoke of ['invalid', 'network']) {
      const result = await loginWith(
        { 'growth-google-account': 'owner@example.com' },
        { email: 'someone-else@example.org' },
        { revoke },
      )
      assert.equal(result.error?.code, 'account_mismatch', revoke)
      assert.deepEqual(result.writes, [])
      assert.equal(result.revokes.length, 1)
      assert.match(
        result.output,
        revoke === 'invalid'
          ? /警告：吊销本次签发的令牌失败（HTTP 400（invalid_token））/
          : /警告：吊销本次签发的令牌失败（网络错误（ECONNRESET））/,
      )
      assertNoSecrets(result)
    }
  })

  it('账号一致时不调用吊销接口', async () => {
    const result = await loginWith({ 'growth-google-account': 'owner@example.com' })
    assert.equal(result.error, undefined)
    assert.deepEqual(result.revokes, [])
  })

  it('ID token 的 aud、iss、exp 或邮箱不对：报错，不写钥匙串', async () => {
    for (const claims of [
      { aud: 'other-client.apps.googleusercontent.com' },
      { iss: 'https://evil.example.com' },
      { exp: NOW / 1000 - 10 },
      { email_verified: false },
      // email_verified 必须明确为 true：缺少或为字符串都拒绝
      { email_verified: undefined },
      { email_verified: 'true' },
      { email: undefined },
    ]) {
      const result = await loginWith({}, claims)
      assert.match(result.error?.message ?? '', /ID token/, JSON.stringify(claims))
      assert.deepEqual(result.writes, [])
    }
    assert.equal(
      accountFromIdToken(idToken({ aud: [CLIENT_ID] }), CLIENT_ID, NOW),
      'owner@example.com',
    )
    assert.throws(() => accountFromIdToken('not-a-jwt', CLIENT_ID, NOW), /有效的 ID token/)
  })

  it('没有勾选全部 scope 或没有返回刷新令牌时报错，不写钥匙串', async () => {
    for (const options of [{ scope: GOOGLE_SCOPES[0] }, { refreshToken: null }]) {
      const redact = createRedactor()
      const keychain = fakeKeychain({ 'growth-google-oauth-client': CLIENT_JSON }, redact)
      await assert.rejects(
        loginGoogle({
          keychain,
          redact,
          log: () => {},
          fetch: fakeTokenEndpoint(options).fetch,
          open: fakeBrowser().open,
          timeoutMs: 5_000,
          now: () => NOW,
        }),
        /login google/,
      )
      assert.equal(keychain.writes.length, 0)
    }
  })

  it('经 run() 调用：缺客户端时退出码 1，提示条目名', async () => {
    const errors = []
    const code = await run(['login', 'google'], {
      keychain: fakeKeychain({}),
      stdout: () => {},
      stderr: (text) => errors.push(text),
      loginProviders: { google: (deps) => loginGoogle({ ...deps, open: async () => {} }) },
    })
    assert.equal(code, 1)
    assert.match(errors.join('\n'), /growth-google-oauth-client/)
  })

  it('客户端 JSON 必须是桌面应用（installed）', () => {
    assert.deepEqual(parseClientJson(CLIENT_JSON), {
      clientId: '555-fake.apps.googleusercontent.com',
      clientSecret: CLIENT_SECRET,
    })
    assert.throws(() => parseClientJson(JSON.stringify({ web: { client_id: 'x' } })), /桌面应用/)
    assert.throws(
      () => parseClientJson(`{"installed": ${CLIENT_SECRET}`),
      (error) => !error.message.includes(CLIENT_SECRET),
    )
  })

  it('刷新令牌失效（invalid_grant）：错误码 invalid_grant，消息提示重新 login，不含令牌', async () => {
    const redact = createRedactor()
    const fetch = async () =>
      Response.json(
        { error: 'invalid_grant', error_description: `Token ${REFRESH} revoked` },
        { status: 400 },
      )
    await assert.rejects(
      getAccessToken({
        fetch,
        client: parseClientJson(CLIENT_JSON),
        refreshToken: REFRESH,
        redact,
      }),
      (error) => {
        assert.equal(error.code, 'invalid_grant')
        assert.match(error.message, /pnpm growth:provision login google/)
        assert.ok(!error.message.includes(REFRESH))
        return true
      },
    )
    const ok = async () => Response.json({ access_token: ACCESS })
    assert.equal(
      await getAccessToken({
        fetch: ok,
        client: parseClientJson(CLIENT_JSON),
        refreshToken: REFRESH,
        redact,
      }),
      ACCESS,
    )
    assert.equal(redact.apply(ACCESS), '[已隐藏]')
  })
})
