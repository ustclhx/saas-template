import { AppError } from '@saas/shared'
import { signInDestination } from '@web/features/auth/sign-in-destination.ts'
import { locales, localizeHref, overwriteGetLocale } from '@web/paraglide/runtime.js'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({ session: vi.fn(), target: vi.fn(), workspace: vi.fn() }))
vi.mock('@web/features/i18n/session.server.ts', () => ({ readRequestSession: api.session }))
vi.mock('@web/server/middleware.ts', () => ({ LOGIN_PATH: '/login' }))
vi.mock('@web/server/runtime.ts', () => ({
  getWebRuntime: () => ({ auth: {}, db: {} }),
  pluginUnavailable: () => false,
}))
vi.mock('@web/server/workspace-context.ts', () => ({ resolveDefaultWorkspace: api.workspace }))
vi.mock('./document.server.ts', () => ({ studioUnavailable: vi.fn() }))
vi.mock('./gallery.server.ts', () => ({ loadRemixTarget: api.target }))

import { handleRemix } from './remix.server.ts'

const SLUG = 'misty-lake-abc12345'

describe.each(locales.map((locale) => [locale] as const))('做同款跳转：%s', (locale) => {
  const path = localizeHref(`/gallery/remix/${SLUG}`, { locale })
  const location = async () => {
    const response = await handleRemix(new Request(`https://site.example${path}`), SLUG)
    expect(response.status).toBe(302)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    return response.headers.get('location') ?? ''
  }
  beforeEach(() => {
    overwriteGetLocale(() => locale)
    api.session.mockResolvedValue({ user: {}, session: { activeOrganizationId: null } })
    api.target.mockResolvedValue({ modelKey: 'flux', prompt: 'misty lake' })
    api.workspace.mockResolvedValue({ workspace: { slug: 'u-1' } })
  })

  it('未登录：进入同一语言的登录页，登录后回到同一语言的做同款地址', async () => {
    api.session.mockRejectedValue(new AppError('UNAUTHENTICATED', 'signed out', { status: 401 }))
    const login = await location()
    expect(login).toBe(localizeHref(`/login?redirect=${encodeURIComponent(path)}`, { locale }))
    expect(signInDestination(login.slice(login.indexOf('?')))).toBe(path)
  })

  it('已登录：进入创作页并预填；没有可用空间时进入应用区。应用区地址不带语言前缀', async () => {
    expect(await location()).toBe('/app/u-1/studio?model=flux&prompt=misty+lake')
    api.workspace.mockResolvedValue(null)
    expect(await location()).toBe('/app')
  })
})
