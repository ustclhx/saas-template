/**
 * 浏览器生产包里带不带这三项统计的代码。这里恒为 true：开发、测试与服务端都按运行时配置判断。
 * 浏览器生产构建时由 scripts/client-analytics.ts 按 template.config.ts 换成固定值，没启用的那几段随之删掉，
 * 所以只能用来提前返回，不能代替原有的运行时判断。
 */
export const POSTHOG_BUNDLED: boolean = true
export const CLARITY_BUNDLED: boolean = true
export const CLOUDFLARE_BUNDLED: boolean = true
