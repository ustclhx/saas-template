// 探针的安全边界：口令、只请求预发、返回值里没有 Cookie 与账号。全部用替身，不访问线上。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { afterEach, test } from 'node:test'
import { TARGET } from './baseline/measure.js'
import worker from './baseline/worker.js'

const TOKEN = 'fake-probe-token'
const env = { TOKEN_SHA256: createHash('sha256').update(TOKEN).digest('hex') }
const account = { email: 'someone@example.com', password: 'fake-password' }
const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

const call = (body, token = TOKEN) =>
  worker.fetch(
    new Request('https://probe.example.com/', {
      method: 'POST',
      headers: { 'x-probe-token': token },
      body: JSON.stringify(body),
    }),
    env,
  )

/** 替身预发站：记下每次请求的地址 */
function stubSite(location = '/app/u-secret') {
  const urls = []
  globalThis.fetch = async (url) => {
    urls.push(new URL(url))
    const path = new URL(url).pathname
    const headers = new Headers({ 'cf-ray': '0123456789abcdef-NRT' })
    if (path === '/api/auth/sign-in/email')
      headers.append('set-cookie', 'session=fake-cookie; Path=/')
    if (path === '/app') headers.set('location', location)
    return new Response(path === '/app' ? null : '{}', {
      status: path === '/app' ? 307 : 200,
      headers,
    })
  }
  return urls
}

test('口令不对或没配口令时返回 404，不发出任何请求', async () => {
  const urls = stubSite()
  assert.equal((await call({ target: 'home' }, 'wrong')).status, 404)
  const request = new Request('https://probe.example.com/', { method: 'POST', body: '{}' })
  assert.equal((await worker.fetch(request, {})).status, 404)
  assert.equal(urls.length, 0)
})

test('不认识的地址直接拒绝，不能让探针请求别的网站', async () => {
  const urls = stubSite()
  for (const target of ['https://example.com/', '/api/health', 'toString'])
    assert.equal((await call({ target })).status, 400)
  assert.equal(urls.length, 0)
})

test('登录流程只请求预发，返回值里没有 Cookie、账号与空间地址', async () => {
  const urls = stubSite()
  const text = await (await call({ target: 'flow', account })).text()
  assert.ok(urls.every((url) => url.origin === TARGET))
  assert.deepEqual(
    JSON.parse(text).map((sample) => sample.target),
    [
      'login-submit',
      'app-redirect',
      'workbench',
      'impersonation',
      'get-session',
      'notifications',
      'sign-out',
    ],
  )
  for (const secret of ['fake-cookie', account.email, account.password, 'u-secret'])
    assert.ok(!text.includes(secret), secret)
})

test('跳转到别的网站时不带着会话跟过去', async () => {
  const urls = stubSite('https://evil.example.com/app/u-secret')
  await call({ target: 'flow', account })
  assert.ok(urls.every((url) => url.origin === TARGET))
})
