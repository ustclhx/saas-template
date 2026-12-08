import { AsyncLocalStorage } from 'node:async_hooks'
import {
  extractLocaleFromRequest,
  type Locale,
  overwriteServerAsyncLocalStorage,
} from '../../paraglide-admin/runtime.js'
import { languageUrl } from './preference.ts'

/** 与 Paraglide 运行时的服务端存储同形（locale、origin、本次请求调用过的文案） */
interface AdminLocaleStore {
  locale?: Locale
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

/**
 * 后台语言（admin-charts-console 决策 4）：Cookie `admin_locale` → Accept-Language（任何中文变体都用中文）→ 英文。
 * 与站点前台的语言识别（request.server.ts）互不影响：不读账号语言，也不写 Cookie。
 * 后台页面响应不可被共享缓存，并按 Cookie 与浏览器语言区分。
 */
export async function withAdminLocale(
  request: Request,
  next: () => Response | Promise<Response>,
): Promise<Response> {
  if (!isAdminRequest(request)) return next()
  const locale = extractLocaleFromRequest(request)
  const response = await storage.run(
    { locale, origin: new URL(request.url).origin, messageCalls: new Set() },
    next,
  )
  if (!new URL(request.url).pathname.startsWith('/admin')) return response
  const result = new Response(response.body, response)
  result.headers.set('cache-control', 'private, no-store')
  result.headers.append('vary', 'Cookie, Accept-Language')
  return result
}
