import { templateConfig } from '../../server/template-config.ts'

/**
 * AI 文字对话是否对外开放：依赖计费（积分预扣），且 `ai.text.enabled` 打开。
 * 独立成不含服务端依赖的小模块，页面路由的 beforeLoad 与导航也能在浏览器里判断；
 * 服务端入口的 404 守卫见 server/feature-gates.ts 的 requireAiText / withAiText。
 */
export function aiTextEnabled() {
  return templateConfig.billing.enabled && templateConfig.ai.text.enabled
}
