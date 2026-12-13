import { resolveRequestSite } from '@saas/auth'
import { isMultiSite } from '@saas/config'
import { notFound } from '@tanstack/react-router'
import { createMiddleware, createServerFn } from '@tanstack/react-start'
import { getRequest } from '@tanstack/react-start/server'
import { getWebRuntime } from '../../server/runtime.ts'
import { templateConfig } from '../../server/template-config.ts'
import { resolveAdminLocale } from './admin-locale.ts'
import { isAdminNotFound, requireAdmin } from './guard.ts'
import { adminRequestNow } from './request-time.server.ts'

/**
 * `/admin` 下所有 server function 都必须挂这个中间件（路由的 `beforeLoad` 只管页面，
 * server function 可以被直接调用）。不满足条件时抛出路由的 notFound，页面与直接调用都得到 404。
 * 写操作再经 action.server.ts 的 adminAction 包装（add-admin-console tasks.md 1.1）。
 */
export const adminMiddleware = createMiddleware({ type: 'function' }).server(async ({ next }) => {
  const runtime = getWebRuntime()
  const { db, auth } = runtime
  const headers = getRequest().headers
  const admin = await requireAdmin({ auth, db, headers }).catch(rethrowNotFound)
  // IP 只使用入口完成信任校验后的请求元数据。
  return next({
    context: {
      admin: admin.user,
      db,
      ip: runtime.requestMeta.clientIp,
      // 敏感动作按此会话检查重新验证（add-admin-step-up 决策 2）
      session: { id: admin.session.id, userId: admin.user.id },
    },
  })
})

function rethrowNotFound(error: unknown): never {
  if (isAdminNotFound(error)) throw notFound()
  throw error
}

/** 后台布局使用的当前管理员信息 */
export const getAdminViewer = createServerFn({ method: 'GET' })
  .middleware([adminMiddleware])
  .handler(async ({ context }) => {
    // 与本次请求的服务端渲染用同一解析（首屏与浏览器端一致）；浏览器端按它显示后台语言
    const locale = resolveAdminLocale(getRequest().headers)
    return {
      id: context.admin.id,
      name: context.admin.name,
      email: context.admin.email,
      locale,
      // 概况尚在读取或失败时，切换器仍要选中当前请求所属的站点。
      ...(isMultiSite(templateConfig) && {
        hostSite: resolveRequestSite(templateConfig, getRequest()),
      }),
      // 后台时间「今年不带年份」的参照时刻：与本次请求的服务端渲染同一份（请求存储里只取一次），
      // 浏览器端水合与之后的渲染都用它
      now: adminRequestNow() ?? Date.now(),
      /** 插件后台栏目与菜单的文字，键为插件登记的文案键（切换后台语言会整页刷新，随之重取） */
      // 按需加载：插件注册表引用的插件 server function 又依赖本模块的 adminMiddleware，静态导入会成环
      navLabels: (await import('./plugin-labels.server.ts')).pluginAdminLabels(locale),
    }
  })
