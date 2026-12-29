import { AppError } from '@saas/shared'
import { isRedirect } from '@tanstack/react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BANNED_ERROR } from '../features/auth/login-href.ts'
import { baseLocale, locales, localizeHref, overwriteGetLocale } from '../paraglide/runtime.js'

const mocks = vi.hoisted(() => ({
  request: new Request('http://localhost/api/fn', { method: 'POST' }),
  readRequestSession: vi.fn(),
  requireFreshSession: vi.fn(),
}))

vi.mock('@saas/auth', async (original) => ({
  ...(await original<typeof import('@saas/auth')>()),
  requireFreshSession: mocks.requireFreshSession,
}))
vi.mock('@tanstack/react-start', () => ({
  createMiddleware: () => {
    const chain = {
      middleware: () => chain,
      validator: () => chain,
      client: () => chain,
      server: (handler: unknown) => handler,
    }
    return chain
  },
}))
vi.mock('@tanstack/react-start/server', () => ({ getRequest: () => mocks.request }))
vi.mock('./runtime.ts', () => ({ getWebRuntime: () => ({ db: {}, auth: {} }) }))
vi.mock('../features/i18n/session.server.ts', () => ({
  readRequestSession: mocks.readRequestSession,
}))

import { LOGIN_PATH, withRealSession, withSession } from './middleware.ts'

type MiddlewareFn = (ctx: {
  context?: { db: unknown }
  next: (arg: unknown) => unknown
}) => Promise<unknown>

async function runWithSession(method: 'GET' | 'POST', error: unknown, url = '/_serverFn/fn') {
  mocks.request = new Request(new URL(url, 'http://localhost'), { method })
  mocks.readRequestSession.mockRejectedValueOnce(error)
  try {
    await (withSession as unknown as MiddlewareFn)({ next: vi.fn() })
    return null
  } catch (caught) {
    return caught
  }
}

async function runWithRealSession(method: 'GET' | 'POST', url = '/_serverFn/fn') {
  mocks.request = new Request(new URL(url, 'http://localhost'), { method })
  try {
    await (withRealSession as unknown as MiddlewareFn)({ context: { db: {} }, next: vi.fn() })
    return null
  } catch (caught) {
    return caught
  }
}

beforeEach(() => {
  mocks.readRequestSession.mockReset()
  mocks.requireFreshSession.mockReset()
})

describe('withSession 拒绝跳转', () => {
  it('POST 且 403 封禁时在登录页地址带上 error=USER_BANNED', async () => {
    const caught = await runWithSession(
      'POST',
      new AppError('USER_BANNED', 'Account suspended', { status: 403 }),
    )
    expect(isRedirect(caught)).toBe(true)
    expect((caught as { options: { href: string } }).options.href).toBe(
      `${LOGIN_PATH}?error=${BANNED_ERROR}`,
    )
  })

  it.each([
    ['GET', 403, 'USER_BANNED'],
    ['POST', 401, 'SESSION_REQUIRED'],
    ['GET', 401, 'SESSION_REQUIRED'],
  ] as const)('%s 且 %i 时跳转普通登录页 %s', async (method, status, code) => {
    const caught = await runWithSession(method, new AppError(code, 'denied', { status }))
    expect(isRedirect(caught)).toBe(true)
    expect((caught as { options: { href: string } }).options.href).toBe(LOGIN_PATH)
  })
})

const hrefOf = (caught: unknown) => (caught as { options: { href: string } }).options.href
const missing = () => new AppError('SESSION_REQUIRED', 'denied', { status: 401 })

describe('直接打开页面时带上原地址', () => {
  afterEach(() => overwriteGetLocale(() => baseLocale))

  it.each([
    '/app',
    '/app/u-1',
    '/app/u-1/usage',
    '/app/u-1/billing?tab=a&page=2',
    '/app/u-1/studio?mode=image&prompt=%E7%8C%AB%20%26%20%23',
    '/account',
    '/account?error=INVALID_TOKEN',
    '/app/u-1/billing-return?provider=paypal&canceled=true',
  ])('%s', async (path) => {
    const expected = `/login?redirect=${encodeURIComponent(path)}`
    expect(hrefOf(await runWithSession('GET', missing(), path))).toBe(expected)
    // 打开页面时发现封禁，与会话缺失相同
    const banned = new AppError('USER_BANNED', 'denied', { status: 403 })
    expect(hrefOf(await runWithSession('GET', banned, path))).toBe(expected)
    mocks.requireFreshSession.mockRejectedValueOnce(missing())
    expect(hrefOf(await runWithRealSession('GET', path))).toBe(expected)
  })

  it.each([...locales])('按本次请求的语言进登录页，目标本身不带语言前缀：%s', async (locale) => {
    overwriteGetLocale(() => locale)
    expect(hrefOf(await runWithSession('GET', missing(), '/app/u-1/usage'))).toBe(
      localizeHref(`/login?redirect=${encodeURIComponent('/app/u-1/usage')}`, {
        locale,
      }),
    )
  })

  it.each([
    '/_serverFn/abc?payload=%2Fapp%2Fu-1',
    '/admin/users',
    '/pricing',
    '/app/u-1/chat/context?token=T',
    '/app/u-1/billing-return?provider=stripe&providerRef=cs_1',
    '/app/u-1/billing-return?provider=paypal&token=T&PayerID=P',
    '/app/u-1/billing-return?provider=paypal&subscription_id=I-1&ba_token=BA-1&token=T',
    '/app/u-1/billing-return?provider=paypal&subscription_id=I-1',
    '/app/u-1/billing-return?provider=paypal&ba_token=BA-1',
    '/app/u-1/billing-return?provider=paypal&subscription_id=I-1&ba_token=BA-1',
    '/app/%2f%2fevil.example',
    '/app/%5cevil.example',
    '/app/u-1%0a',
  ])('不能作为登录后去处的地址不带：%s', async (path) => {
    expect(hrefOf(await runWithSession('GET', missing(), path))).toBe(LOGIN_PATH)
  })

  it('编码后的登录页地址不超过 2000 字符才带', async () => {
    const path = (length: number) => `/app/u-1?q=${'%E7'.repeat(300)}${'a'.repeat(length)}`
    const base = `/login?redirect=${encodeURIComponent(path(0))}`.length
    const longest = hrefOf(await runWithSession('GET', missing(), path(2000 - base)))
    expect(longest).toHaveLength(2000)
    expect(hrefOf(await runWithSession('GET', missing(), path(2001 - base)))).toBe(LOGIN_PATH)
  })

  it('提交（POST）不带', async () => {
    expect(hrefOf(await runWithSession('POST', missing(), '/app/u-1'))).toBe(LOGIN_PATH)
  })
})

describe('withRealSession 二次实时核对拒绝', () => {
  it('第一次核对通过、第二次 POST 403 封禁时抛带 error=USER_BANNED 的登录跳转', async () => {
    mocks.requireFreshSession.mockRejectedValueOnce(
      new AppError('USER_BANNED', 'Account suspended', { status: 403 }),
    )
    const caught = await runWithRealSession('POST')
    expect(isRedirect(caught)).toBe(true)
    expect((caught as { options: { href: string } }).options.href).toBe(
      `${LOGIN_PATH}?error=${BANNED_ERROR}`,
    )
  })

  it.each([
    ['GET', 403, 'USER_BANNED'],
    ['POST', 401, 'SESSION_REQUIRED'],
    ['GET', 401, 'SESSION_REQUIRED'],
  ] as const)('第二次核对 %s 且 %i 时跳转普通登录页 %s', async (method, status, code) => {
    mocks.requireFreshSession.mockRejectedValueOnce(new AppError(code, 'denied', { status }))
    const caught = await runWithRealSession(method)
    expect(isRedirect(caught)).toBe(true)
    expect((caught as { options: { href: string } }).options.href).toBe(LOGIN_PATH)
  })

  it('模拟登录被拒（IMPERSONATION_FORBIDDEN）原样抛出，不转成登录跳转', async () => {
    mocks.requireFreshSession.mockResolvedValueOnce({
      user: { id: 'u-1' },
      session: { id: 's-1', impersonatedBy: 'admin-1' },
    })
    const caught = await runWithRealSession('POST')
    expect(isRedirect(caught)).toBe(false)
    expect(caught).toBeInstanceOf(AppError)
    expect(caught).toMatchObject({ code: 'IMPERSONATION_FORBIDDEN', status: 403 })
  })
})
