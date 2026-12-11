/**
 * Turnstile 动作名（action）：前端渲染小组件时传入，服务端 checkTurnstile 核对 siteverify 返回的同名字段，
 * 防止在一个入口拿到的令牌被拿去调用另一个入口（update-turnstile-action design D1）。
 * 本文件不依赖任何模块，浏览器代码经 `@saas/auth/turnstile-actions` 只引入类型。
 * 官方限制：最多 32 个字符，只含字母、数字、`_` 与 `-`
 * （https://developers.cloudflare.com/turnstile/get-started/client-side-rendering/widget-configurations/ ，2026-12-03 核对）。
 * 新增入口时在这里加动作名，前端 useTurnstile 与服务端 requireTurnstile 传同一个值；
 * apps/web/src/features/auth/turnstile-actions.scan.test.ts 检查两边一一对应。
 */
export const TURNSTILE_ACTIONS = [
  'sign-up',
  'sign-in',
  'send-otp',
  'sign-in-otp',
  'two-factor',
  'magic-link',
  'reset-password',
  'verify-email',
  'waitlist',
  'newsletter',
  'studio_report',
] as const

export type TurnstileAction = (typeof TURNSTILE_ACTIONS)[number]
