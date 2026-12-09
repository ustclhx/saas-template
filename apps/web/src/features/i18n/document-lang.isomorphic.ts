import { createIsomorphicFn } from '@tanstack/react-start'
import { currentAdminLocale } from './admin-locale.server.ts'

const ADMIN_PATH = /^\/admin(?:\/|$)/

/**
 * 页面语言与站点语言不同时的 `<html lang>`：后台页面用后台语言（admin-charts-console 决策 4），首屏由服务端
 * 按本次请求解析的后台语言直接输出，读屏软件不必等脚本执行；其余页面返回 undefined，沿用站点语言。
 * 客户端导航复用已渲染的值（进入后台后由 useAdminDocumentLang 设置），不引用后台文案运行时。
 */
export const getDocumentLang = createIsomorphicFn()
  .server((pathname: string): string | undefined =>
    ADMIN_PATH.test(pathname) ? currentAdminLocale() : undefined,
  )
  .client((pathname: string): string | undefined =>
    ADMIN_PATH.test(pathname) ? document.documentElement.lang || undefined : undefined,
  )
