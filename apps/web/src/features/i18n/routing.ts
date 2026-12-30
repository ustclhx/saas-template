import type { LocationRewrite } from '@tanstack/react-router'
import { deLocalizeUrl, localizeUrl } from '../../paraglide/runtime.js'
import { templateConfig } from '../../server/template-config.ts'
import { isAppAreaPath, isPrefixedAppAreaPath } from './app-area.ts'

/**
 * 语言路由（tasks.md 1.1，design.md 决策 3）：默认语言无前缀，其他配置语言 `/<locale>/...`。
 *
 * - 语言识别与 URL 映射由 Paraglide 负责（src/server.ts 的 `paraglideMiddleware` 与这里的 rewrite）；
 *   前缀为语言 id 的小写形式（locale-url.ts）；`/<默认语言>/...` 与大小写不同的前缀由 request.server.ts
 *   在进入 Paraglide 前 301 到唯一地址。
 * - 未配置的前缀（如 `/fr/pricing`）不会被去掉，路由器找不到对应页面而返回 404。
 * - 应用区不加语言前缀：带前缀访问由 gate.ts 改写到 404，生成链接时也不给应用区加前缀。浏览器里的路由器看到的
 *   仍是原地址，这里同样不去掉前缀，两边都按不存在的页面处理；否则响应是 404，页面却换成应用区内容。
 */

const untouched = ({ pathname }: URL) =>
  !templateConfig.i18n.enabled || isPrefixedAppAreaPath(pathname, templateConfig.i18n.locales)

/** 路由器的 URL 改写：进入时去掉语言前缀，生成链接时按当前语言加前缀（应用区除外） */
export const localeRewrite = {
  input: ({ url }) => (untouched(url) ? url : deLocalizeUrl(url)),
  output: ({ url }) => (untouched(url) || isAppAreaPath(url.pathname) ? url : localizeUrl(url)),
} satisfies LocationRewrite
