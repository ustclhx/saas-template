import { AppError } from '@saas/shared'
import { log } from '@saas/shared/log'
import { baseLocale, cookieName, isLocale, type Locale } from '../../paraglide/runtime.js'
import { paraglideMiddleware } from '../../paraglide/server.js'
import { OPTIONAL_READ_DEADLINE_MS, readWithin } from '../../server/optional-read.ts'
import { PUBLIC_READ_HEADER } from '../../server/public-read.ts'
import { isPublicReadFunctionId } from '../../server/public-read-functions.ts'
import type { WebRuntime } from '../../server/runtime.ts'
import { templateConfig } from '../../server/template-config.ts'
import { withAdminLocale } from './admin-locale.server.ts'
import { NOT_FOUND_PATH } from './app-area.ts'
import { localeRedirect, requestLocaleRouting } from './locale-url.ts'
import { languageUrl, localeCookie, readCookie, usesAccountLocale } from './preference.ts'
import { readRequestSession, withSessionCache } from './session.server.ts'

const SERVER_FN_PREFIX = '/_serverFn/'

/**
 * 中间件内用修改后的 Cookie 决定语言，交给路由器的仍是原地址与原请求头。
 * 进入 Paraglide 前先做地址规范化（locale-url.ts）：默认语言前缀与大小写不同的前缀 301，只看路径。
 * 公开页的语言只由 URL 决定，不读 Accept-Language、IP、UA 或 Cookie，也不写 Cookie。
 */
export function localizeRequest(
  request: Request,
  runtime: Pick<WebRuntime, 'db' | 'auth'>,
  next: () => Response | Promise<Response>,
): Promise<Response> {
  // 后台另有一套固定中英文的语言（admin-locale.server.ts），与下面的站点语言各自识别
  return withAdminLocale(request, () => localizeSiteRequest(request, runtime, next))
}

function localizeSiteRequest(
  request: Request,
  runtime: Pick<WebRuntime, 'db' | 'auth'>,
  next: () => Response | Promise<Response>,
): Promise<Response> {
  // 单语言构建只使用 baseLocale，不读取账号或 Cookie，也不按 URL 自动跳转。
  if (!templateConfig.i18n.enabled) return paraglideMiddleware(request, next)
  // 多站点按 Host 选出站点（seo.linking.sites[].hosts／previewHost），按站点默认语言规范化；未匹配时按全局 i18n
  // 守卫已改写成 404 的地址（gate.ts）直接渲染，不再跳转：站点默认语言与全局不同时，它的前缀会被当成多余的
  const guarded = new URL(request.url).pathname.endsWith(NOT_FOUND_PATH)
  const redirect = guarded
    ? null
    : localeRedirect(
        request,
        requestLocaleRouting(
          new URL(request.url),
          templateConfig.i18n,
          templateConfig.seo.linking.sites,
        ),
      )
  if (redirect) return Promise.resolve(redirect)
  const url = new URL(request.url)
  // 认证端点可能修改会话；不读取、不缓存会话，也不改 Cookie。
  if (url.pathname.startsWith('/api/')) return paraglideMiddleware(request, next)
  const run = request.method === 'GET' ? withSessionCache : <T>(handle: () => T) => handle()
  return run(async () => {
    const source = languageUrl(request)
    let locale: Locale | undefined
    // 声明为公开读取的 server function（server/public-read.ts）：浏览器带 x-saas-public-read: 1 且函数 ID 命中服务端登记，
    // 两者同时满足才不查实时会话；语言取同源公开来源页地址的语言，没有可用的同源来源页才按语言 Cookie／默认语言。
    // 语言识别不因此连接数据库；函数自身是否读库由函数决定。只影响文字语言，鉴权由各函数自己读会话。
    // 函数 ID 取 /_serverFn/ 后的首个路径段，与 TanStack Start 分发一致。
    // 目标函数须在服务端登记为公开读取（函数 ID 构建时定死，public-read-functions.ts）；
    // 未登记的函数即使带了请求头，也照常同步账号语言并返回私有缓存头。
    const publicRead =
      url.pathname.startsWith(SERVER_FN_PREFIX) &&
      request.headers.get(PUBLIC_READ_HEADER) === '1' &&
      isPublicReadFunctionId(url.pathname.slice(SERVER_FN_PREFIX.length).split('/')[0] ?? '')
    if (!publicRead && usesAccountLocale(source)) {
      try {
        const read = readRequestSession({
          auth: runtime.auth,
          db: runtime.db,
          headers: request.headers,
        })
        // 其余 server function 请求（如模拟登录横幅的私有读取）没有同源来源页时，账号语言最多等截止时间，
        // 冷库或连接挂起时按语言 Cookie／默认语言继续。鉴权不在这里：各 server function 自己读会话
        // （同一请求复用这次读取）。应用区页面仍等账号语言。
        const result = source.pathname.startsWith('/_serverFn/')
          ? await readWithin(read, OPTIONAL_READ_DEADLINE_MS)
          : { done: true as const, value: await read }
        if (result.done)
          locale = isLocale(result.value.user.locale) ? result.value.user.locale : baseLocale
        else log.warn('i18n.account_locale_read_slow', { deadlineMs: OPTIONAL_READ_DEADLINE_MS })
      } catch (error) {
        // 未登录（401/403）按 URL / Cookie 规则；其余错误（数据库不可达等）同样降级为无账号语言，
        // 不能让已登录访客在公开页之间导航时的 server function 失败（public-site-availability）。
        if (!(error instanceof AppError && [401, 403].includes(error.status)))
          log.warn('i18n.account_locale_read_failed', {
            code: error instanceof AppError ? error.code : undefined,
          })
      }
    }
    const headers = new Headers(request.headers)
    if (locale) {
      const cookies = (headers.get('cookie') ?? '')
        .split(';')
        .filter((part) => !part.trim().startsWith(`${cookieName}=`))
      headers.set('cookie', [...cookies, `${cookieName}=${locale}`].join('; '))
    }
    // 此 Request 仅供语言识别；请求体只交给 next 内的原始请求消费。
    const localized = new Request(request.url, { headers, method: request.method })
    const response = await paraglideMiddleware(localized, next, { effectiveRequestUrl: source })
    if (locale) {
      // 账号语言同步给客户端水合；应用区响应不可被共享缓存。
      const result = new Response(response.body, response)
      result.headers.set('cache-control', 'private, no-store')
      // 只在页面导航（GET）时改浏览器的语言 Cookie：server function 等写入请求不改。另一标签页换了账号时，
      // 旧页面的写入会以新账号的语言作答，若在这里改 Cookie，旧页面之后的提示就变成新账号的语言（#707 第 4 轮）。
      if (
        request.method === 'GET' &&
        readCookie(request.headers.get('cookie') ?? '', cookieName) !== locale
      )
        result.headers.append('set-cookie', localeCookie(locale, url.protocol === 'https:'))
      return result
    }
    return response
  })
}
