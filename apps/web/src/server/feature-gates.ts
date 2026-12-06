import { AppError } from '@saas/shared'
import { createMiddleware } from '@tanstack/react-start'
import { aiTextEnabled } from '../features/ai/text-enabled.ts'
import { templateConfig } from './template-config.ts'

export function requireFeature(feature: 'billing' | 'credits') {
  if (!templateConfig[feature].enabled)
    throw new AppError('NOT_FOUND', 'Not Found', { status: 404 })
}

/**
 * 文字对话关闭时，站内对话、停止、会话管理、对象对话与文字模型选择的服务端入口一律按不存在处理：
 * 只隐藏导航不够——登录用户仍可直接访问地址或调用接口。
 */
export function requireAiText() {
  if (!aiTextEnabled()) throw new AppError('NOT_FOUND', 'Not Found', { status: 404 })
}

/**
 * server function 版本：抛错时框架默认仍回 HTTP 200（错误放在响应体里），先把响应状态设为 404，
 * 调用方与监控看到的就是真正的 404。setResponseStatus 只能在服务端加载：本模块也被浏览器端的
 * *.functions.ts 引用（构建的导入保护会拒绝静态导入 @tanstack/react-start/server），所以在服务端回调里按需导入。
 */
export async function rejectWithoutAiText() {
  if (aiTextEnabled()) return
  const { setResponseStatus } = await import('@tanstack/react-start/server')
  setResponseStatus(404)
  requireAiText()
}

/** 计费、积分关闭时 server function 同样回真正的 HTTP 404（原因同 rejectWithoutAiText） */
export async function rejectWithoutFeature(feature: 'billing' | 'credits') {
  if (templateConfig[feature].enabled) return
  const { setResponseStatus } = await import('@tanstack/react-start/server')
  setResponseStatus(404)
  requireFeature(feature)
}

export const withBilling = createMiddleware({ type: 'function' }).server(async ({ next }) => {
  await rejectWithoutFeature('billing')
  return next()
})
export const withAiText = createMiddleware({ type: 'function' }).server(async ({ next }) => {
  await rejectWithoutAiText()
  return next()
})
export const withCredits = createMiddleware({ type: 'function' }).server(async ({ next }) => {
  await rejectWithoutFeature('credits')
  return next()
})
