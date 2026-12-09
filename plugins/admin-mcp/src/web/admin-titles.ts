import type { AdminLocale } from '@web/features/admin/admin-locale.ts'
import { m } from '@web/paraglide-admin/messages.js'

/**
 * 后台页面标题（admin-charts-console 任务 5.4）：路由的 beforeLoad 经 import() 取，head 读 context。
 * beforeLoad 与 head 不按路由拆包，静态导入后台文案会进所有页面的水合脚本；本模块别处不要静态导入。
 */
export const adminTitles = {
  apiTokens: (locale: AdminLocale) => m.admin_mcp_title({}, { locale }),
  confirmations: (locale: AdminLocale) => m.admin_confirm_list_title({}, { locale }),
  confirmation: (locale: AdminLocale) => m.admin_confirm_page_title({}, { locale }),
}
