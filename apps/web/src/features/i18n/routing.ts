import type { LocationRewrite } from '@tanstack/react-router'
import {
  deLocalizeUrl,
  getLocale,
  isLocale,
  localizeUrl,
  overwriteGetLocale,
} from '../../paraglide/runtime.js'
import { templateConfig } from '../../server/template-config.ts'
import { isAppAreaPath, NOT_FOUND_PATH, prefixedAppAreaLocale } from './app-area.ts'

/**
 * 语言路由（tasks.md 1.1，design.md 决策 3）：默认语言无前缀，其他配置语言 `/<locale>/...`。
 *
 * - 语言识别与 URL 映射由 Paraglide 负责（src/server.ts 的 `paraglideMiddleware` 与这里的 rewrite）；
 *   前缀为语言 id 的小写形式（locale-url.ts）；`/<默认语言>/...` 与大小写不同的前缀由 request.server.ts
 *   在进入 Paraglide 前 301 到唯一地址。
 * - 未配置的前缀（如 `/fr/pricing`）不会被去掉，路由器找不到对应页面而返回 404。
 * - 应用区不加语言前缀：带前缀访问由 gate.ts 改写到 404，生成链接时也不给应用区加前缀。浏览器里的路由器看到的
 *   仍是原地址，这里同样换成不存在的路径，否则响应是 404，页面却换成应用区内容。原地址整条编码在后面，
 *   生成地址时原样还原，地址栏不变。
 */
const MISSING = `${NOT_FOUND_PATH}/`

function withPathname(url: URL, pathname: string): URL {
  const next = new URL(url)
  next.pathname = pathname
  return next
}

/** 路由器的 URL 改写：进入时去掉语言前缀，生成链接时按当前语言加前缀（应用区除外） */
export const localeRewrite = {
  input: ({ url }) => {
    if (!templateConfig.i18n.enabled) return url
    return prefixedAppAreaLocale(url.pathname, templateConfig.i18n.locales)
      ? withPathname(url, MISSING + encodeURIComponent(url.pathname))
      : deLocalizeUrl(url)
  },
  output: ({ url }) => {
    if (!templateConfig.i18n.enabled || isAppAreaPath(url.pathname)) return url
    const original = missingOriginal(url.pathname)
    return original ? withPathname(url, original) : localizeUrl(url)
  },
} satisfies LocationRewrite

/** 还原 input 编码进去的原地址；访客自己输入的 `/__not-found/…` 不算 */
function missingOriginal(pathname: string): string | undefined {
  if (!pathname.startsWith(MISSING)) return undefined
  try {
    const original = decodeURIComponent(pathname.slice(MISSING.length))
    return prefixedAppAreaLocale(original, templateConfig.i18n.locales) && original
  } catch {
    return undefined
  }
}

/**
 * 浏览器端：带前缀的应用区地址（404 页面）按地址里的前缀取语言，与服务端一致；其他地址照旧。
 * Paraglide 会去掉前缀再比一次路径，把它当成应用区按 Cookie 取语言，也不认大小写与编码不同的前缀。
 */
export function installMissingPageLocale(): void {
  if (!templateConfig.i18n.enabled) return
  const base = getLocale
  let path: string | undefined
  let locale: string | undefined
  overwriteGetLocale(() => {
    // 每条文案都会取一次语言，同一地址只判断一次
    if (window.location.pathname !== path) {
      path = window.location.pathname
      locale = prefixedAppAreaLocale(path, templateConfig.i18n.locales)
    }
    return isLocale(locale) ? locale : base()
  })
}
