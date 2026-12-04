import { AppError } from '@saas/shared'
import { createMiddleware } from '@tanstack/react-start'
import { templateConfig } from './template-config.ts'

type Feature = 'billing' | 'credits' | 'aiText'

/** 功能开关；`aiText` 是站内文字对话（对话页、上下文对话、选文字模型与补全接口） */
export function featureEnabled(feature: Feature) {
  return feature === 'aiText' ? templateConfig.ai.text.enabled : templateConfig[feature].enabled
}

export function requireFeature(feature: Feature) {
  if (!featureEnabled(feature)) throw new AppError('NOT_FOUND', 'Not Found', { status: 404 })
}

/** HTTP 路由用：功能都开启时返回 null，否则返回 404 响应 */
export function disabledFeatureResponse(...features: Feature[]) {
  return features.every(featureEnabled) ? null : new Response('Not Found', { status: 404 })
}

export const withBilling = createMiddleware({ type: 'function' }).server(({ next }) => {
  requireFeature('billing')
  return next()
})
export const withAiText = createMiddleware({ type: 'function' }).server(({ next }) => {
  requireFeature('aiText')
  return next()
})
export const withCredits = createMiddleware({ type: 'function' }).server(({ next }) => {
  requireFeature('credits')
  return next()
})
