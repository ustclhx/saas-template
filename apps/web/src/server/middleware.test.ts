import { AppError } from '@saas/shared'
import { isRedirect } from '@tanstack/react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { BANNED_ERROR } from '../features/auth/session-end.ts'

const mocks = vi.hoisted(() => ({
  request: new Request('http://localhost/api/fn', { method: 'POST' }),
  readRequestSession: vi.fn(),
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

import { LOGIN_PATH, withSession } from './middleware.ts'

type MiddlewareFn = (ctx: { next: (arg: unknown) => unknown }) => Promise<unknown>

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

beforeEach(() => {
  mocks.readRequestSession.mockReset()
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
