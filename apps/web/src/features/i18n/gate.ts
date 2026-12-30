import { templateConfig } from '../../server/template-config.ts'
import { NOT_FOUND_PATH } from '../admin/gate.ts'
import { isPrefixedAppAreaPath } from './app-area.ts'
import { canonicalLocalePath, prefixLocale, requestLocaleRouting } from './locale-url.ts'

/**
 * Worker 入口中的语言守卫（tasks.md 1.1）：应用区不加语言前缀，带前缀访问（`/<locale>/app` 等）
 * 改写到不存在的路径，由应用渲染普通的 404 页面；其余请求原样返回。
 * 只在服务端使用（引用了 admin 守卫），路由器的 URL 改写见 routing.ts。
 */
export function gateLocaleRequest(request: Request): Request {
  const url = new URL(request.url)
  const { enabled, locales } = templateConfig.i18n
  // 前缀忽略大小写：`/ZH/app` 与 `/zh/app` 一样直接 404，不先 301 再 404
  const missing = enabled
    ? isPrefixedAppAreaPath(url.pathname, locales)
    : prefixLocale(url.pathname.split('/')[1] ?? '', locales) !== undefined
  if (!missing) return request
  // 保留规范写法的语言前缀，404 页面用地址里的语言，与浏览器一致；会被 301 的前缀（默认语言、大小写不同）不保留
  const localized = new URL(`/${url.pathname.split('/')[1]}${NOT_FOUND_PATH}`, url)
  const routing = requestLocaleRouting(url, templateConfig.i18n, templateConfig.seo.linking.sites)
  const target =
    enabled && canonicalLocalePath(localized, routing) === null
      ? localized
      : new URL(NOT_FOUND_PATH, url)
  return new Request(target, request)
}
