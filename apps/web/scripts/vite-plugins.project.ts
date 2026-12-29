import type { PluginTarget } from '@saas/config'
import type { PluginOption } from 'vite'

/**
 * 项目自己的 Vite 插件，本地开发、端到端测试、Cloudflare 构建与自托管构建都会加载。默认没有。
 *
 * 构建前要先生成文件的（如往 public/ 写数据或图片），挂在这里的 `config` 钩子上，不要写成 package.json 的
 * `predev`、`prebuild` 或 `dev`、`build` 前面的命令：测试和自托管会直接启动 Vite，那些命令不会运行。例如：
 *
 *   return [{ name: 'project:data', config: { order: 'pre', handler: () => generateData() } }]
 *
 * 一次构建会执行多次（预渲染会再读一遍配置），生成步骤要能重复运行，内容没变就不要重写文件。
 * 新的公开路径要登记进 apps/web/src/server/static-files.ts 的 STATIC_FILES，没登记时 `pnpm build` 会停下。
 * 生成脚本放在 apps/web/scripts/ 里：仓库根目录的 scripts/ 大多不进自托管镜像，改动也不会让构建缓存失效。
 *
 * 本文件归项目所有，template-sync 不覆盖。
 */
export function projectVitePlugins(_target: PluginTarget): PluginOption[] {
  return []
}
