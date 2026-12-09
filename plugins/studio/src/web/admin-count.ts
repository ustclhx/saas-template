import { getAdminStudioWorkCount } from './moderation.functions.ts'

/**
 * 后台「作品审核」标签的待处理数量，web.ts 经 import() 加载。不直接 import() moderation.functions.ts：
 * 它同时被审核页与路由加载器静态导入，按需加载它时打包要为它造一个模块命名空间，会多出一个公共运行时分包、
 * 进所有页面的水合脚本（admin-charts-console 任务 5.4）。本模块别处不要静态导入。
 */
export const studioAdminCount = () => getAdminStudioWorkCount()
