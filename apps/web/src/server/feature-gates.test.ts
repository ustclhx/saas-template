import type { CreateAuthDeps } from '@saas/auth'
import type { Database } from '@saas/db'
import { beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  template: {
    billing: { enabled: false },
    credits: { enabled: false },
    ai: { text: { enabled: false } },
  },
  auth: vi.fn((_env: unknown, _db: unknown, deps: CreateAuthDeps) => ({
    ...deps,
    handler: async () => {
      deps.onAccountActive?.({ id: 'user' })
      return new Response('signed in')
    },
  })),
  grant: vi.fn(async () => ({ status: 'disabled' })),
}))
vi.mock('./template-config.ts', () => ({ templateConfig: mocks.template }))
vi.mock('@saas/auth', () => ({
  createAuth: mocks.auth,
  findPersonalWorkspace: async () => ({ id: 'user', deletedAt: null }),
}))
vi.mock('@saas/billing', () => ({
  grantSignupBonus: mocks.grant,
  signupNetworkHash: async () => 'network',
}))
vi.mock('@tanstack/react-start', () => ({
  createMiddleware: () => ({ server: (handler: unknown) => handler }),
}))
const status = vi.hoisted(() => vi.fn())
vi.mock('@tanstack/react-start/server', () => ({ setResponseStatus: status }))

import { createWebAuth } from './auth.ts'
import {
  rejectWithoutAiText,
  rejectWithoutFeature,
  requireFeature,
  withAiText,
  withBilling,
  withCredits,
} from './feature-gates.ts'
import { resolveWorkspaceMaxSeats } from './workspace-data.ts'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.template.billing.enabled = false
  mocks.template.credits.enabled = false
  mocks.template.ai.text.enabled = false
})

it('resolves workspace membership seats without billing plans or seed when billing is disabled', async () => {
  const sql = {
    unsafe: vi.fn(() => {
      throw new Error('Billing tables must not be read')
    }),
  }
  await expect(resolveWorkspaceMaxSeats('workspace', sql)).resolves.toBeNull()
  expect(sql.unsafe).not.toHaveBeenCalled()
})

it('积分关闭时登录照常，注册赠送按 0 处理', async () => {
  const auth = createWebAuth(
    { APP_URL: 'https://example.test', BETTER_AUTH_SECRET: 'fixture' },
    {} as Database,
    { sendEmail: vi.fn(), clientIp: '203.0.113.9' },
  )
  expect((auth as unknown as CreateAuthDeps).config).toBe(mocks.template)
  const signIn = async () => {
    const response = await auth.handler(new Request('https://example.test/api/auth/sign-in/email'))
    expect(await response.text()).toBe('signed in')
  }
  await signIn()
  expect(mocks.grant).toHaveBeenLastCalledWith(
    expect.objectContaining({ userId: 'user', auto: true, config: { signupBonusCredits: 0 } }),
  )
  mocks.template.credits.enabled = true
  await signIn()
  expect(mocks.grant).toHaveBeenLastCalledWith(
    expect.objectContaining({ config: mocks.template.billing }),
  )
})

it('denies disabled billing and credits entrypoints with 404', () => {
  for (const feature of ['billing', 'credits'] as const) {
    expect(() => requireFeature(feature)).toThrow(
      expect.objectContaining({ code: 'NOT_FOUND', status: 404 }),
    )
    mocks.template[feature].enabled = true
    expect(() => requireFeature(feature)).not.toThrow()
  }
})

// server function 抛错时框架默认回 HTTP 200（错误放在响应体），文字对话关闭时必须先把响应状态设成 404
it('rejects AI text server functions with an HTTP 404 status unless billing and AI text are both on', async () => {
  for (const [billing, text] of [
    [false, false],
    [true, false],
    [false, true],
  ] as const) {
    status.mockClear()
    mocks.template.billing.enabled = billing
    mocks.template.ai.text.enabled = text
    await expect(rejectWithoutAiText()).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 })
    expect(status).toHaveBeenCalledWith(404)
    const next = vi.fn(async () => 'next')
    await expect(
      (withAiText as unknown as (ctx: { next: typeof next }) => Promise<unknown>)({ next }),
    ).rejects.toMatchObject({ status: 404 })
    expect(next).not.toHaveBeenCalled()
  }
  status.mockClear()
  mocks.template.billing.enabled = true
  mocks.template.ai.text.enabled = true
  await expect(rejectWithoutAiText()).resolves.toBeUndefined()
  expect(status).not.toHaveBeenCalled()
})

it('计费、积分关闭时 server function 中间件同样设 HTTP 404 再拒绝', async () => {
  for (const [feature, middleware] of [
    ['billing', withBilling],
    ['credits', withCredits],
  ] as const) {
    status.mockClear()
    mocks.template[feature].enabled = false
    const next = vi.fn(async () => 'next')
    await expect(
      (middleware as unknown as (ctx: { next: typeof next }) => Promise<unknown>)({ next }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 })
    expect(status).toHaveBeenCalledWith(404)
    expect(next).not.toHaveBeenCalled()
    mocks.template[feature].enabled = true
    status.mockClear()
    await expect(rejectWithoutFeature(feature)).resolves.toBeUndefined()
    expect(status).not.toHaveBeenCalled()
  }
})
