import { m } from '../../paraglide-admin/messages.js'
import type { AdminLocale } from './admin-locale.ts'
import { applyAdminLocale } from './apply-admin-locale.ts'
import { applyAdminReferenceTime } from './time.ts'

/**
 * 后台布局 beforeLoad 的后台文案部分（admin-charts-console 任务 5.4）：设置浏览器端后台语言与后台时间的参照
 * 时刻（决策 9），并返回页面标题。
 * beforeLoad 与 head 不按路由拆包，会进所有页面（含首页）的水合脚本，所以本模块只经 import() 加载，
 * 别处不要静态导入它（被静态导入时打包会多出一个公共运行时分包，首页脚本变大）。
 */
export function bootAdminLayout(locale: AdminLocale, now: number): string {
  applyAdminLocale(locale)
  applyAdminReferenceTime(now)
  // 标题用后台语言显式翻译：水合时 head 早于后台布局设置浏览器端语言，不带语言会取成英文
  return m.admin_admin({}, { locale })
}
