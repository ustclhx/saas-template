import { env } from 'cloudflare:workers'
import { createAuth } from '@saas/auth'
import { defineTemplateConfig } from '@saas/config'
import { auditLog, createDb, newsletterSubscriber, setting, user, waitlist } from '@saas/db'
import type { EmailQueueMessage } from '@saas/email/queue'
import { AppError, newId } from '@saas/shared'
import { APIError } from 'better-auth/api'
import { eq, like } from 'drizzle-orm'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { runAdminAction } from '../src/features/admin/action.ts'
import { type GrowthRuntime, newsletterLink, submitGrowth } from '../src/features/growth/http.ts'
import {
  assertSignupAdmission,
  type GrowthContext,
  joinWaitlist,
  newsletterSendingList,
  newsletterUnsubscribeUrl,
  prepareWaitlistInvitations,
  sendWaitlistInvitations,
  subscribeNewsletter,
  updateNewsletterStatus,
} from '../src/features/growth/service.ts'

const domain = `${newId()}.growth.test`
const db = createDb(env.HYPERDRIVE)
const appUrl = 'http://localhost:3000'
const config = defineTemplateConfig({
  app: { name: 'Test', url: appUrl, supportEmail: 'help@example.test' },
  auth: { oauth: ['google'], turnstile: false },
  features: { waitlist: true, newsletter: true },
})
const messages: EmailQueueMessage[] = []
const ctx: GrowthContext = {
  db,
  config,
  secret: 'test-secret-0123456789-abcdefghijklmnopqrstuvwxyz',
  appUrl,
  queue: {
    available: true,
    value: {
      send: async (message) => {
        messages.push(message)
      },
    },
  },
}
const email = () => `${newId()}@${domain}`
const runtime: GrowthRuntime = {
  config: { APP_URL: appUrl, BETTER_AUTH_SECRET: ctx.secret, TURNSTILE_SECRET_KEY: undefined },
  db,
  emailQueue: { available: false },
  rateLimiter: { limit: async () => ({ success: true }) },
  requestMeta: { clientIp: '192.0.2.1', requestId: newId() },
}
function request(address: string) {
  return new Request(`${appUrl}/api/waitlist`, {
    method: 'POST',
    body: JSON.stringify({ email: address }),
  })
}

function auth() {
  return createAuth(
    {
      APP_URL: appUrl,
      BETTER_AUTH_SECRET: ctx.secret,
      GOOGLE_CLIENT_ID: 'google-id',
      GOOGLE_CLIENT_SECRET: 'google-secret',
    },
    db,
    {
      config,
      sendEmail: async () => {},
      beforeUserCreate: async (account, headers) => {
        try {
          await assertSignupAdmission(ctx, account.email, headers)
        } catch (error) {
          if (error instanceof AppError)
            throw APIError.from('FORBIDDEN', { code: error.code, message: error.message })
          throw error
        }
      },
    },
  )
}
const post = (
  instance: ReturnType<typeof auth>,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) =>
  instance.handler(
    new Request(`${appUrl}/api/auth${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: appUrl, ...headers },
      body: JSON.stringify(body),
    }),
  )
const closed = () =>
  db
    .insert(setting)
    .values({ key: 'auth.signupEnabled', value: false })
    .onConflictDoUpdate({ target: setting.key, set: { value: false } })

async function invite(address: string) {
  await joinWaitlist(ctx, address)
  const [row] = await db.select().from(waitlist).where(eq(waitlist.email, address))
  if (!row) throw new Error('Missing waitlist row')
  const nonce = newId()
  const expires = new Date(Date.now() + 86400_000)
  await db
    .update(waitlist)
    .set({ invitationNonce: nonce, invitationExpiresAt: expires, invitedAt: new Date() })
    .where(eq(waitlist.id, row.id))
  await sendWaitlistInvitations(ctx, [
    { ...row, invitationNonce: nonce, invitationExpiresAt: expires, invitedAt: new Date() },
  ])
  const message = messages.at(-1)
  if (message?.template !== 'waitlist-invitation') throw new Error('Missing invite email')
  return new URL(message.props.url).searchParams.get('token') ?? ''
}

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(async () => {
  await db.delete(setting).where(eq(setting.key, 'auth.signupEnabled'))
  await db.delete(waitlist).where(like(waitlist.email, `%@${domain}`))
  await db.delete(newsletterSubscriber).where(like(newsletterSubscriber.email, `%@${domain}`))
  const sql = db.$client
  const users = await sql<{ id: string }[]>`select id from "user" where email like ${`%@${domain}`}`
  const ids = users.map((row) => row.id)
  if (!ids.length) return
  await createDb(env.HYPERDRIVE_MIGRATOR)
    .$client`delete from audit_log where actor_user_id in ${sql(ids)}`
  await sql`delete from session where user_id in ${sql(ids)}`
  await sql`delete from account where user_id in ${sql(ids)}`
  await sql`delete from member where user_id in ${sql(ids)}`
  await sql`delete from organization where id in ${sql(ids)}`
  await sql`delete from "user" where id in ${sql(ids)}`
})

describe('Waitlist', () => {
  it('normalizes and deduplicates concurrent public submissions; rate limit and Turnstile reject before insertion', async () => {
    const address = email()
    const responses = await Promise.all([
      submitGrowth(request(address.toUpperCase()), 'waitlist', runtime, ctx),
      submitGrowth(request(` ${address} `), 'waitlist', runtime, ctx),
    ])
    expect(responses.map((res) => res.status)).toEqual([200, 200])
    expect(await db.select().from(waitlist).where(eq(waitlist.email, address))).toHaveLength(1)
    const limited = {
      ...runtime,
      rateLimiter: { limit: async () => ({ success: false }) },
    }
    expect((await submitGrowth(request(email()), 'waitlist', limited, ctx)).status).toBe(429)
    const protectedCtx = {
      ...ctx,
      config: { ...config, auth: { ...config.auth, turnstile: true } },
    }
    expect((await submitGrowth(request(email()), 'waitlist', runtime, protectedCtx)).status).toBe(
      403,
    )
  })

  it('Turnstile unavailable returns 503 with an English message; rejected token returns 403; neither inserts', async () => {
    const protectedCtx = {
      ...ctx,
      config: { ...config, auth: { ...config.auth, turnstile: true } },
    }
    const protectedRuntime: GrowthRuntime = {
      ...runtime,
      config: { ...runtime.config, TURNSTILE_SECRET_KEY: 'turnstile-secret' },
    }
    const original = globalThis.fetch
    let siteverify: () => Response | Promise<Response> = () => Response.json({ success: true })
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input)
      if (!url.includes('challenges.cloudflare.com')) return original(input, init)
      return siteverify()
    })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const submit = (address: string, feature: 'waitlist' | 'newsletter' = 'waitlist') => {
      const req = request(address)
      req.headers.set('x-turnstile-token', 'token')
      return submitGrowth(req, feature, protectedRuntime, protectedCtx)
    }

    siteverify = () => new Response('', { status: 500 })
    for (const feature of ['waitlist', 'newsletter'] as const) {
      const address = email()
      const res = await submit(address, feature)
      expect(res.status).toBe(503)
      expect(await res.json()).toEqual({
        error: {
          code: 'TURNSTILE_UNAVAILABLE',
          message: 'Human verification is temporarily unavailable. Please try again later.',
        },
      })
      expect(await db.select().from(waitlist).where(eq(waitlist.email, address))).toHaveLength(0)
      expect(
        await db.select().from(newsletterSubscriber).where(eq(newsletterSubscriber.email, address)),
      ).toHaveLength(0)
    }

    siteverify = () => {
      throw new TypeError('network down')
    }
    expect((await submit(email())).status).toBe(503)

    siteverify = () => Response.json({ success: false, 'error-codes': ['invalid-input-response'] })
    const rejected = email()
    const res = await submit(rejected)
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({
      error: { code: 'TURNSTILE_FAILED', message: 'Human verification failed' },
    })
    expect(await db.select().from(waitlist).where(eq(waitlist.email, rejected))).toHaveLength(0)

    siteverify = () => Response.json({ success: true, action: 'waitlist' })
    const passed = email()
    expect((await submit(passed)).status).toBe(200)
    expect(await db.select().from(waitlist).where(eq(waitlist.email, passed))).toHaveLength(1)
    const form = fetch.mock.calls.at(-1)?.[1]?.body as FormData
    expect([form.get('secret'), form.get('response'), form.get('remoteip')]).toEqual([
      'turnstile-secret',
      'token',
      '192.0.2.1',
    ])

    // 缺少密钥时不调用 siteverify，仍为 403
    const calls = fetch.mock.calls.length
    const missingSecret = request(email())
    missingSecret.headers.set('x-turnstile-token', 'token')
    expect((await submitGrowth(missingSecret, 'waitlist', runtime, protectedCtx)).status).toBe(403)
    expect(fetch.mock.calls.length).toBe(calls)
  })

  // update-turnstile-action：生产 secret 下每个表单只接受为它签发的令牌（siteverify 返回的 action）
  it('Turnstile action: waitlist and newsletter each accept only their own token', async () => {
    const protectedCtx = {
      ...ctx,
      config: { ...config, auth: { ...config.auth, turnstile: true } },
    }
    const protectedRuntime: GrowthRuntime = {
      ...runtime,
      config: { ...runtime.config, TURNSTILE_SECRET_KEY: 'turnstile-secret' },
    }
    const original = globalThis.fetch
    let action = ''
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input)
      if (!url.includes('challenges.cloudflare.com')) return original(input, init)
      return Response.json({ success: true, action })
    })
    const submit = async (feature: 'waitlist' | 'newsletter', tokenAction: string) => {
      action = tokenAction
      const address = email()
      const req = request(address)
      req.headers.set('x-turnstile-token', 'token')
      const res = await submitGrowth(req, feature, protectedRuntime, protectedCtx)
      const table = feature === 'waitlist' ? waitlist : newsletterSubscriber
      const rows = await db.select().from(table).where(eq(table.email, address))
      return { status: res.status, rows: rows.length }
    }

    expect(
      await submit('waitlist', 'waitlist'),
      '等候名单必须期望 waitlist：同名令牌应放行',
    ).toEqual({ status: 200, rows: 1 })
    expect(
      await submit('waitlist', 'newsletter'),
      '等候名单必须期望 waitlist：订阅表单的令牌应被拒（403）且不写入',
    ).toEqual({ status: 403, rows: 0 })
    expect(
      await submit('newsletter', 'newsletter'),
      '订阅必须期望 newsletter：同名令牌应放行',
    ).toEqual({ status: 200, rows: 1 })
    expect(
      await submit('newsletter', 'waitlist'),
      '订阅必须期望 newsletter，应拒绝 waitlist 令牌（403）且不写入',
    ).toEqual({ status: 403, rows: 0 })
  })

  it('uses trusted runtime IP for rate limiting with Turnstile disabled and ignores forwarded headers', async () => {
    const calls: [string, string][] = []
    const trustedRuntime: GrowthRuntime = {
      ...runtime,
      rateLimiter: {
        limit: async (policy, key) => {
          calls.push([policy, key])
          return { success: !key.includes(':email:') }
        },
      },
    }
    const address = email()
    const forged = request(address)
    forged.headers.set('cf-connecting-ip', '198.51.100.9')
    forged.headers.set('x-forwarded-for', '198.51.100.9')
    expect((await submitGrowth(forged, 'waitlist', trustedRuntime, ctx)).status).toBe(429)
    expect(calls).toEqual([
      ['auth', 'waitlist:ip:192.0.2.1'],
      ['auth', expect.stringMatching(/^waitlist:email:[a-f0-9]{64}$/)],
    ])
    expect(await db.select().from(waitlist).where(eq(waitlist.email, address))).toHaveLength(0)
  })

  it('prepares a selected batch with an audit and queues invitations after commit', async () => {
    const instance = auth()
    const result = await post(instance, '/sign-up/email', {
      email: email(),
      password: 'password-for-testing',
      name: 'admin',
    })
    expect(result.status).toBe(200)
    const account = (await result.json()) as { user: { id: string } }
    await db.update(user).set({ role: 'admin' }).where(eq(user.id, account.user.id))
    const address = email()
    await joinWaitlist(ctx, address)
    const [row] = await db.select().from(waitlist).where(eq(waitlist.email, address))
    if (!row) throw new Error('Missing waitlist row')
    const rows = await runAdminAction({ db, admin: account.user }, 'waitlist.invite', (scope) =>
      prepareWaitlistInvitations(scope, [row.id]),
    )
    await sendWaitlistInvitations(ctx, rows)
    expect(messages.at(-1)).toMatchObject({ to: address, template: 'waitlist-invitation' })
    expect(
      await db.select().from(auditLog).where(eq(auditLog.actorUserId, account.user.id)),
    ).toEqual(expect.arrayContaining([expect.objectContaining({ action: 'waitlist.invited' })]))
  })

  it('closed email registration rejects uninvited or mismatched email and accepts a bound invitation', async () => {
    await closed()
    const instance = auth()
    const address = email()
    const token = await invite(address)
    const body = { name: 'Guest', email: address, password: 'password-for-testing' }
    const denied = await post(instance, '/sign-up/email', body)
    expect(denied.status).toBe(403)
    expect(await denied.json()).toMatchObject({ code: 'SIGNUP_DISABLED' })
    expect(
      (
        await post(
          instance,
          '/sign-up/email',
          { ...body, email: email() },
          { 'x-waitlist-invitation': token },
        )
      ).status,
    ).toBe(403)
    expect(
      (await post(instance, '/sign-up/email', body, { cookie: `waitlist-invitation=${token}` }))
        .status,
    ).toBe(200)
  })

  it('closed OAuth first login rejects without invitation and accepts the matching invited email', async () => {
    await closed()
    async function oauth(address: string, invitation?: string) {
      const instance = auth()
      const context = await instance.$context
      const provider = context.socialProviders.find((entry) => entry.id === 'google')
      if (!provider) throw new Error('Missing mock provider')
      Object.assign(provider, {
        validateAuthorizationCode: async () => ({
          accessToken: 'mock-access',
          refreshToken: 'mock-refresh',
          idToken: 'mock-id',
        }),
        getUserInfo: async () => ({
          user: { id: newId(), name: 'OAuth Guest', email: address, emailVerified: true },
          data: { sub: newId() },
        }),
      })
      const start = await post(instance, '/sign-in/social', {
        provider: 'google',
        callbackURL: '/app',
        errorCallbackURL: '/login',
      })
      const data = (await start.json()) as { url: string }
      const state = new URL(data.url).searchParams.get('state')
      const cookies = start.headers
        .getSetCookie()
        .map((cookie) => cookie.split(';')[0])
        .join('; ')
      return instance.handler(
        new Request(`${appUrl}/api/auth/callback/google?code=mock-code&state=${state}`, {
          headers: {
            cookie: `${cookies}${invitation ? `; waitlist-invitation=${invitation}` : ''}`,
          },
        }),
      )
    }
    const deniedEmail = email()
    const denied = await oauth(deniedEmail)
    expect(denied.status).toBe(302)
    expect(denied.headers.get('location')).toContain('error=')
    expect(await db.select().from(user).where(eq(user.email, deniedEmail))).toHaveLength(0)
    const address = email()
    const accepted = await oauth(address, await invite(address))
    expect(accepted.status).toBe(302)
    expect(accepted.headers.get('location')).toContain('/app')
    expect(await db.select().from(user).where(eq(user.email, address))).toHaveLength(1)
  })
})

describe('增长邮件收件人语言', () => {
  it('已注册中文收件人的 waitlist 邀请和 newsletter 确认均以账号语言入队', async () => {
    const address = email()
    await db.insert(user).values({ id: newId(), name: '中文订阅者', email: address, locale: 'zh' })
    await invite(address)
    expect(messages.at(-1)).toMatchObject({
      template: 'waitlist-invitation',
      locale: 'zh',
      to: address,
    })
    await subscribeNewsletter(ctx, address)
    expect(messages.at(-1)).toMatchObject({
      template: 'newsletter-confirmation',
      locale: 'zh',
      to: address,
    })
  })
})

describe('Newsletter', () => {
  it('excludes pending and unsubscribed addresses, requires fresh confirmation after resubscription, and accepts one-click POST', async () => {
    const address = email()
    await subscribeNewsletter(ctx, address)
    const confirmation = messages.at(-1)
    if (confirmation?.template !== 'newsletter-confirmation')
      throw new Error('Missing confirmation')
    const token = new URL(confirmation.props.url).searchParams.get('token') ?? ''
    expect(await newsletterSendingList(ctx)).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ email: address })]),
    )
    await updateNewsletterStatus(ctx, token, 'confirm')
    const [row] = await db
      .select()
      .from(newsletterSubscriber)
      .where(eq(newsletterSubscriber.email, address))
    if (!row) throw new Error('Missing subscriber')
    expect(await newsletterSendingList(ctx)).toEqual(
      expect.arrayContaining([expect.objectContaining({ email: address })]),
    )
    const url = await newsletterUnsubscribeUrl(ctx, row.id)
    const response = await newsletterLink(
      new Request(url, { method: 'POST', body: 'List-Unsubscribe=One-Click' }),
      'unsubscribe',
      ctx,
    )
    expect(response.status).toBe(200)
    expect(await newsletterSendingList(ctx)).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ email: address })]),
    )
    await expect(updateNewsletterStatus(ctx, token, 'confirm')).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
    })
    await subscribeNewsletter(ctx, address)
    await expect(updateNewsletterStatus(ctx, token, 'confirm')).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
    })
    const renewed = messages.at(-1)
    if (renewed?.template !== 'newsletter-confirmation')
      throw new Error('Missing renewed confirmation')
    await updateNewsletterStatus(
      ctx,
      new URL(renewed.props.url).searchParams.get('token') ?? '',
      'confirm',
    )
    expect(await newsletterSendingList(ctx)).toEqual(
      expect.arrayContaining([expect.objectContaining({ email: address })]),
    )
    const tampered = `${url.slice(0, -1)}!`
    expect((await newsletterLink(new Request(tampered), 'unsubscribe', ctx)).status).toBe(400)
  })

  it('rejects unavailable email capability before newsletter writes while allowing waitlist joins', async () => {
    const unavailable: GrowthContext = { ...ctx, queue: { available: false } }
    const address = email()
    const response = await submitGrowth(request(address), 'newsletter', runtime, unavailable)
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: { code: 'CAPABILITY_UNAVAILABLE' } })
    expect(
      await db.select().from(newsletterSubscriber).where(eq(newsletterSubscriber.email, address)),
    ).toHaveLength(0)
    expect((await submitGrowth(request(address), 'waitlist', runtime, unavailable)).status).toBe(
      200,
    )
    expect(await db.select().from(waitlist).where(eq(waitlist.email, address))).toHaveLength(1)

    await subscribeNewsletter(ctx, address)
    const [before] = await db
      .select()
      .from(newsletterSubscriber)
      .where(eq(newsletterSubscriber.email, address))
    if (!before) throw new Error('Missing subscriber')
    await db
      .update(newsletterSubscriber)
      .set({ status: 'unsubscribed' })
      .where(eq(newsletterSubscriber.id, before.id))
    await expect(subscribeNewsletter(unavailable, address)).rejects.toMatchObject({
      code: 'CAPABILITY_UNAVAILABLE',
    })
    const [after] = await db
      .select()
      .from(newsletterSubscriber)
      .where(eq(newsletterSubscriber.id, before.id))
    expect(after).toMatchObject({ status: 'unsubscribed', confirmToken: before.confirmToken })
  })

  it('returns 404 for disabled public submission and email links before parsing input', async () => {
    const disabled = { ...ctx, config: defineTemplateConfig({ app: config.app }) }
    for (const feature of ['waitlist', 'newsletter'] as const)
      expect(
        (
          await submitGrowth(
            new Request(`${appUrl}/api/${feature}`, { method: 'POST', body: 'bad json' }),
            feature,
            runtime,
            disabled,
          )
        ).status,
      ).toBe(404)
    expect(
      (
        await newsletterLink(
          new Request(`${appUrl}/api/newsletter/confirm?token=bad`),
          'confirm',
          disabled,
        )
      ).status,
    ).toBe(404)
    expect(
      (
        await newsletterLink(
          new Request(`${appUrl}/api/newsletter/unsubscribe?token=bad`),
          'unsubscribe',
          disabled,
        )
      ).status,
    ).toBe(404)
  })
})
