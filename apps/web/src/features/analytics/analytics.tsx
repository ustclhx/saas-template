import { useRouterState } from '@tanstack/react-router'
import { useEffect, useLayoutEffect } from 'react'
import { templateConfig } from '../../server/template-config.ts'
import { startPostHog } from './client.ts'
import { ensureFirstTouch, startClarity, startPvuv, trackEvent } from './track.ts'

export function ProductAnalytics() {
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  // pvuv 读取根路由 head 输出的 #saas-pvuv：location 在导航开始时就变了，head 按已匹配路由（matches）输出，
  // 要等匹配解析完成才更新（从敏感页客户端跳到公开页时，按 location 触发会读到旧 head 里没有配置）。
  // 所以与根路由 head 一样按 matches 的末项路径触发，并用 layout effect：与新 head、新页面同一次提交，
  // 且先于页面组件的 effect（如定价页的 paywall_view），事件转发时分包已在加载、可以排队
  const matchedPathname = useRouterState({ select: (state) => state.matches.at(-1)?.pathname })
  useEffect(() => {
    if (templateConfig.features.analytics !== 'posthog' || /^\/(admin|api)(\/|$)/.test(pathname))
      return
    return startPostHog(templateConfig)
  }, [pathname])
  useEffect(() => {
    // 先写首触再发事件，首个 page_view 就能带上来源。
    ensureFirstTouch()
    trackEvent('page_view')
    startClarity(pathname)
  }, [pathname])
  useLayoutEffect(() => {
    if (matchedPathname) void startPvuv(matchedPathname)
  }, [matchedPathname])
  return null
}
