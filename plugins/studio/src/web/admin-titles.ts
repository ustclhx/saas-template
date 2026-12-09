import type { AdminLocale } from '@web/features/admin/admin-locale.ts'
import { studio_admin_title } from '@web/paraglide-admin/messages/studio_admin_title.js'

/**
 * 后台作品审核页标题（admin-charts-console 任务 5.4）：路由的 beforeLoad 经 import() 取，head 读 context。
 * beforeLoad 与 head 不按路由拆包，静态导入后台文案会进所有页面的水合脚本；本模块别处不要静态导入。
 */
export const studioAdminTitle = (locale: AdminLocale) => studio_admin_title({}, { locale })
