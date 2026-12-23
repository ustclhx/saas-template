import { isPvuvBlockedPath, PVUV_SENSITIVE_PATHS } from '@saas/shared/route-path'
import { APP_AREA_PREFIXES } from '../i18n/app-area.ts'

/**
 * pvuv 的敏感页（与模板 saas-template 的 pvuv-url.ts 导出一致，可互相替换）。
 *
 * f.js 每个事件都带当前完整地址（含查询串与 hash），客户端跳转时把上一个完整地址作为 referrer。
 * 主防线是上报请求改写（pvuv-transport.ts + pvuv-rewrite.ts）；这里是第二层：敏感页不插入 f.js、不转发自定义事件，
 * 并加入 data-exclude，f.js 已在运行时客户端跳进来也不发页面浏览（data-exclude 区分大小写、不解码，漏掉的写法由改写阶段按同一判定整条丢弃）。本模块只依赖 APP_AREA_PREFIXES 与无依赖的路由段模块 route-path.ts（不静态引入改写规则，改写规则由 pvuv-loader.ts 按需加载）。
 */

/** 敏感页列表定义在 route-path.ts，与上报改写共用 */
export { PVUV_SENSITIVE_PATHS }

/** 这个路径是否可以插入 f.js、转发自定义事件：应用区与敏感页（含语言前缀、编码与大小写变体）都不行。 */
export function pvuvPathAllowed(
  pathname: string,
  locales: readonly string[] = [],
  sensitivePaths: readonly string[] = PVUV_SENSITIVE_PATHS,
): boolean {
  // 路由不区分大小写、认百分号编码（生产上 /Reset-Password 同样返回 200），判定见 route-path.ts 的 isPvuvBlockedPath
  return !isPvuvBlockedPath(pathname, locales, APP_AREA_PREFIXES, sensitivePaths)
}

/**
 * f.js 的 data-exclude：被排除的页面不发页面浏览、离开、点击与表单事件（自定义事件与 referrer 不受影响，
 * 所以它只是第二层）。f.js 把每项转成首尾锚定、区分大小写、只匹配 pathname 的正则，`*` 变成 `.*`、可跨多段路径
 * （所以前缀本身区分大小写，通配的子路径任意大小写都排除：`/app/Demo` 排除，`/APP/demo` 不排除）。
 * 每个前缀两项 `/app,/app/*`，避免误伤 `/apple`；敏感页另加每种语言前缀的形式（地址中的语言段是小写，
 * `zh-Hant` → `/zh-hant`）。
 * f.js 的匹配区分大小写，大小写不同的路径（`/Reset-Password`、`/zh-Hant/login`）不在这一层的覆盖范围内：
 * 客户端跳进这些地址时 f.js 照常发出页面浏览，由改写函数（pvuv-rewrite.ts）按 isPvuvBlockedPath 整条丢弃，这一层只是补充。
 */
export function pvuvExclude(locales: readonly string[] = []): string {
  const sensitive = PVUV_SENSITIVE_PATHS.flatMap((path) => [
    path,
    ...locales.map((locale) => `/${locale.toLowerCase()}${path}`),
  ])
  return [...APP_AREA_PREFIXES, ...sensitive].flatMap((prefix) => [prefix, `${prefix}/*`]).join(',')
}
