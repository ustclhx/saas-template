import { afterEach, expect, it, vi } from 'vitest'
import { languageUrl } from './features/i18n/preference.ts'
import { baseLocale, locales, localizeHref } from './paraglide/runtime.js'
import { startInstance } from './start.ts'

const ORIGIN = 'https://app.example'
const TOKEN = 'SECRET-TOKEN'
const ID = '01900000-0000-7000-8000-000000000001'
const locale = locales.find((value) => value !== baseLocale) ?? baseLocale
const page = (path: string) => localizeHref(path, { locale })

afterEach(() => vi.unstubAllGlobals())

/** 在 address 这一页调用服务端函数，返回浏览器收到的请求选项 */
async function call(address: string) {
  const send = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response())
  vi.stubGlobal('fetch', send)
  vi.stubGlobal('window', { location: new URL(address, ORIGIN) })
  const { serverFns } = await startInstance.getOptions()
  await serverFns?.fetch?.('/_serverFn/x', { method: 'POST', headers: { a: 'b' } })
  const init = send.mock.calls[0]?.[1]
  expect(init).toMatchObject({
    method: 'POST',
    headers: { a: 'b' },
    referrerPolicy: 'strict-origin-when-cross-origin',
  })
  return init
}

it.each([
  [page(`/reset-password?token=${TOKEN}`), page('/reset-password')],
  [page(`/accept-invitation?id=${ID}`), page('/accept-invitation')],
  [
    page(`/login?redirect=${encodeURIComponent(page(`/accept-invitation?id=${ID}`))}`),
    page('/login'),
  ],
  [`/app/team/chat/context?token=${TOKEN}`, '/app/team/chat/context'],
  [page(`/s/sample/${TOKEN}`), page('/s/:token')],
])('来源页地址带令牌时只给路径，服务端仍按它判断语言：%s', async (address, referrer) => {
  const init = await call(address)
  expect(init?.referrer).toBe(referrer)
  const request = new Request(`${ORIGIN}/_serverFn/x`, {
    headers: { referer: `${ORIGIN}${init?.referrer}` },
  })
  expect(languageUrl(request).pathname).toBe(referrer)
})

it.each([page('/pricing?interval=year'), '/admin/users?page=2', page('/login?error=x')])(
  '其他页面照旧，由浏览器带完整的同源来源：%s',
  async (address) => {
    expect(await call(address)).not.toHaveProperty('referrer')
  },
)
