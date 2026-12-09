import { m } from '../../paraglide-admin/messages.js'
import webPlugins from '../../plugins.gen.ts'
import type { AdminMessageKey } from '../plugins/contract.ts'
import type { AdminLocale } from './admin-locale.ts'

/**
 * 插件后台栏目与菜单的文字（admin-charts-console 任务 5.4）：插件按文案键登记，这里在服务端按后台语言取字，
 * 随管理员信息交给后台布局。插件 web 入口会进公开页的脚本，不能导入后台文案；浏览器端按键取字又会把全部
 * 后台文案打进后台包，所以只在服务端解析。
 */
export function pluginAdminLabels(locale: AdminLocale): Record<string, string> {
  const keys = new Set<AdminMessageKey>()
  for (const { entry } of webPlugins) {
    for (const item of entry.adminNav ?? []) keys.add(item.label)
    for (const section of entry.adminSections ?? []) keys.add(section.label)
  }
  return Object.fromEntries(
    [...keys].map((key) => [
      key,
      (m[key] as (i: object, o: { locale: AdminLocale }) => string)({}, { locale }),
    ]),
  )
}
