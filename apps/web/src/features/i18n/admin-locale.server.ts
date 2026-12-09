import { AsyncLocalStorage } from 'node:async_hooks'
import { overwriteServerAsyncLocalStorage } from '../../paraglide-admin/runtime.js'
import { type AdminLocale, resolveAdminLocale } from '../admin/admin-locale.ts'
import { withAdminRequestTime } from '../admin/request-time.server.ts'
import { languageUrl } from './preference.ts'

/** 与 Paraglide 运行时的服务端存储同形（locale、origin、本次请求调用过的文案） */
interface AdminLocaleStore {
  locale?: AdminLocale
  origin?: string
  messageCalls?: Set<string>
}

const storage = new AsyncLocalStorage<AdminLocaleStore>()
overwriteServerAsyncLocalStorage(storage)

/** 后台页面，以及从后台页面发出的 Server Function 调用（按同源来源页判断） */
export function isAdminRequest(request: Request): boolean {
  const { pathname } = languageUrl(request)
  return pathname === '/admin' || pathname.startsWith('/admin/')
}

/** 本次后台请求已解析的后台语言；不是后台请求时为 undefined（根布局据此输出 `<html lang>`） */
export function currentAdminLocale(): AdminLocale | undefined {
  return storage.getStore()?.locale
}

/**
 * 后台语言（admin-charts-console 决策 4）：按 admin-locale.ts 的 resolveAdminLocale 解析
 * （Cookie `admin_locale` → Accept-Language，跳过权重为 0 的语言 → 英文）。
 * 与站点前台的语言识别（request.server.ts）互不影响：不读账号语言，也不写 Cookie。
 * 后台页面响应不可被共享缓存，并按 Cookie 与浏览器语言区分。
 */
export async function withAdminLocale(
  request: Request,
  next: () => Response | Promise<Response>,
): Promise<Response> {
  if (!isAdminRequest(request)) return next()
  const locale = resolveAdminLocale(request.headers)
  const response = await storage.run(
    { locale, origin: new URL(request.url).origin, messageCalls: new Set() },
    () => withAdminRequestTime(next),
  )
  if (!new URL(request.url).pathname.startsWith('/admin')) return response
  const result = new Response(response.body, response)
  result.headers.set('cache-control', 'private, no-store')
  result.headers.append('vary', 'Cookie, Accept-Language')
  return result
}
