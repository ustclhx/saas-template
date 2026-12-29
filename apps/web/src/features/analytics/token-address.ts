import { isTokenAddress } from '@saas/shared/route-path'
import { CLARITY_BUNDLED, CLOUDFLARE_BUNDLED, POSTHOG_BUNDLED } from './bundled.ts'

/**
 * 这份文档（一次整页加载）是否到过带令牌的地址（shared 的 isTokenAddress：分享页，以及重置密码、邀请、支付回跳等），
 * 每次调用都先看地址栏当前的地址。自己读取地址的脚本（Cloudflare、Clarity、PostHog）到过之后不再启动、不再上报，
 * 它们先前记下的地址会随后续上报发出。记在 window 上，下一次整页打开才清掉；Cloudflare 的守门代码（head.ts）也读它。
 * 水合前没有应用代码来记：水合前后退到这种地址、又在水合前前进回普通页的，只有守门代码自己记住、Cloudflare 一直停着；
 * Clarity 与 PostHog 水合后照常在普通页启动，它们只看得到普通页地址和只有域名的来源，不含令牌。
 */
export function sawTokenAddress(): boolean {
  // 只有这三项会自己读取地址，都没带上时不用记
  if (!POSTHOG_BUNDLED && !CLARITY_BUNDLED && !CLOUDFLARE_BUNDLED) return false
  const page = window as Window & { __sawTokenAddress?: boolean }
  if (page.__sawTokenAddress) return true
  page.__sawTokenAddress = isTokenAddress(window.location.pathname, window.location.search)
  if (page.__sawTokenAddress) onFirstSeen?.()
  return page.__sawTokenAddress
}

let watching = false
let onFirstSeen: (() => void) | undefined

/**
 * 地址一变就记下，不等页面渲染：快速后退又前进、跳转途中改道时，也不会漏掉短暂到过的带令牌地址。
 * 在插入 Clarity、PostHog 脚本之前调用，没有启用它们的站不改动 history。首次到过时当场调用 onSeen（Clarity 用它停掉 SDK）。
 */
export function watchTokenAddress(onSeen?: () => void) {
  onFirstSeen ??= onSeen
  if (watching) return
  watching = true
  window.addEventListener('popstate', sawTokenAddress, true)
  for (const method of ['pushState', 'replaceState'] as const) {
    const original = window.history[method]
    window.history[method] = function (this: History, ...args) {
      original.apply(this, args)
      sawTokenAddress()
    }
  }
}
