import { APP_AREA_PREFIXES, isAppAreaPath } from '../i18n/app-area.ts'

/**
 * pvuv 的敏感页（与模板 saas-template 的 pvuv-url.ts 导出一致，可互相替换）。
 *
 * f.js 每个事件都带当前完整地址（含查询串与 hash），客户端跳转时把上一个完整地址作为 referrer。
 * 主防线是上报请求改写（pvuv-transport.ts + pvuv-rewrite.ts）；这里是第二层：敏感页不插入 f.js、不转发自定义事件，
 * 并加入 data-exclude，f.js 已在运行时客户端跳进来也不发页面浏览。本模块只依赖 APP_AREA_PREFIXES。
 */

/**
 * 公开页中地址带令牌、一次性 id、回跳地址或错误信息的路由（可带语言前缀）：
 * - /reset-password?token=…：重置密码令牌
 * - /accept-invitation?id=…：空间邀请 id
 * - /login、/register?redirect=…：回跳地址可能带 /accept-invitation?id=…；?error=…
 * - /forgot-password：认证流程页，与上面同组处理
 * - /verify-email?error=…：Better Auth 校验令牌后重定向到这里
 * - /s/<类型>/<令牌>：分享页，令牌在路径里
 * 应用区（/app、/account、/admin、/api）整体不进 pvuv，见 APP_AREA_PREFIXES。
 */
export const PVUV_SENSITIVE_PATHS = [
  '/reset-password',
  '/accept-invitation',
  '/login',
  '/register',
  '/forgot-password',
  '/verify-email',
  '/s',
] as const

function underPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`)
}

/** 去掉开头的语言前缀（只认配置中的语言，避免把 /api、/app 这类三字母段误当语言）。 */
function withoutLocale(pathname: string, locales: readonly string[]): string {
  const segment = pathname.split('/')[1]?.toLowerCase()
  return segment && locales.some((locale) => locale.toLowerCase() === segment)
    ? pathname.slice(segment.length + 1) || '/'
    : pathname
}

/** 这个路径是否可以插入 f.js、转发自定义事件：应用区与敏感页（含语言前缀形式、任意大小写）都不行。 */
export function pvuvPathAllowed(pathname: string, locales: readonly string[] = []): boolean {
  // 路由不区分大小写（生产上 /Reset-Password 同样返回 200），先转小写再判断
  const lower = pathname.toLowerCase()
  if (isAppAreaPath(lower)) return false
  const bare = withoutLocale(lower, locales)
  return !PVUV_SENSITIVE_PATHS.some((prefix) => underPrefix(bare, prefix))
}

/**
 * f.js 的 data-exclude：被排除的页面不发页面浏览、离开、点击与表单事件（自定义事件与 referrer 不受影响，
 * 所以它只是第二层）。f.js 把每项转成首尾锚定、区分大小写、只匹配 pathname 的正则，`*` 变成 `.*`、可跨多段路径。
 * 每个前缀两项 `/app,/app/*`，避免误伤 `/apple`；敏感页另加每种语言前缀的形式（地址中的语言段是小写，
 * `zh-Hant` → `/zh-hant`）。
 * f.js 的匹配区分大小写，大小写不同的路径（`/Reset-Password`、`/zh-Hant/login`）不在这一层的覆盖范围内：
 * 客户端跳进这些地址时页面浏览照常发出，地址由改写函数脱敏（pvuv-rewrite.ts），这一层只是补充。
 */
export function pvuvExclude(locales: readonly string[] = []): string {
  const sensitive = PVUV_SENSITIVE_PATHS.flatMap((path) => [
    path,
    ...locales.map((locale) => `/${locale.toLowerCase()}${path}`),
  ])
  return [...APP_AREA_PREFIXES, ...sensitive].flatMap((prefix) => [prefix, `${prefix}/*`]).join(',')
}
