import type { AdminLocale } from '@web/features/admin/admin-locale.ts'
import { admin_confirm_list_title } from '@web/paraglide-admin/messages/admin_confirm_list_title.js'
import { admin_confirm_page_title } from '@web/paraglide-admin/messages/admin_confirm_page_title.js'
import { admin_mcp_title } from '@web/paraglide-admin/messages/admin_mcp_title.js'

/**
 * 后台页面标题（admin-charts-console 任务 5.4）：路由的 beforeLoad 经 import() 取，head 读 context。
 * beforeLoad 与 head 不按路由拆包，静态导入后台文案会进所有页面的水合脚本；本模块别处不要静态导入。
 */
export const adminTitles = {
  apiTokens: (locale: AdminLocale) => admin_mcp_title({}, { locale }),
  confirmations: (locale: AdminLocale) => admin_confirm_list_title({}, { locale }),
  confirmation: (locale: AdminLocale) => admin_confirm_page_title({}, { locale }),
}
