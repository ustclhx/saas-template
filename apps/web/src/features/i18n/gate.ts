import { templateConfig } from '../../server/template-config.ts'
import { missingAppAreaPath, NOT_FOUND_PATH } from './app-area.ts'
import { prefixLocale } from './locale-url.ts'

/**
 * Worker 入口中的语言守卫（tasks.md 1.1）：应用区不加语言前缀，带前缀访问（`/<locale>/app` 等）
 * 改写到不存在的路径，由应用用地址里的语言渲染普通的 404 页面；其余请求原样返回。
 * 在规范化跳转（request.server.ts）之前处理，大小写或编码不同的写法也直接 404，不先跳转。
 * 只在服务端使用，路由器的 URL 改写见 routing.ts，两边共用 app-area.ts 的判断。
 */
export function gateLocaleRequest(request: Request): Request {
  const url = new URL(request.url)
  const { i18n } = templateConfig
  const missing = i18n.enabled
    ? missingAppAreaPath(url.pathname, i18n)
    : prefixLocale(url.pathname.split('/')[1] ?? '', i18n.locales) && NOT_FOUND_PATH
  return missing ? new Request(new URL(missing, url), request) : request
}
