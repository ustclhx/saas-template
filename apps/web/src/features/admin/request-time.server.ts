import { AsyncLocalStorage } from 'node:async_hooks'
import { registerAdminServerReference } from './time.ts'

/**
 * 本次后台请求判断「今年」的参照时刻（admin-charts-console 决策 9）。后台请求由 withAdminLocale 包进这份
 * 存储；第一次读取时取一次，之后同一请求里路由取数（getAdminViewer 返回给浏览器）和服务端渲染都读这一份，
 * 跨过午夜也不会一边带年份一边不带。装载时把读取方式登记给 time.ts（服务端入口经 withAdminLocale 必然装载），
 * time.ts 本身不引服务端模块。
 */
const storage = new AsyncLocalStorage<{ now?: number }>()

export function withAdminRequestTime<T>(next: () => T): T {
  return storage.run({}, next)
}

/** 不在后台请求里时为 undefined */
export function adminRequestNow(): number | undefined {
  const store = storage.getStore()
  if (!store) return undefined
  store.now ??= Date.now()
  return store.now
}

registerAdminServerReference(adminRequestNow)
