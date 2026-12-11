import { AppError } from '@saas/shared'
import { isRedirect } from '@tanstack/react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { BANNED_ERROR } from '../features/auth/session-end.ts'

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

async function runWithSession(method: 'GET' | 'POST', error: unknown) {
  mocks.request = new Request('http://localhost/app', { method })
  mocks.readRequestSession.mockRejectedValueOnce(error)
  try {
    await (withSession as unknown as MiddlewareFn)({ next: vi.fn() })
    return null
  } catch (caught) {
    return caught
  }
}

async function runWithRealSession(method: 'GET' | 'POST') {
  mocks.request = new Request('http://localhost/app', { method })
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
