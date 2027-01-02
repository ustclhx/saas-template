import { defineConfig } from 'vitest/config'
import {
  generatePlugins,
  pluginAdminMessageDirs,
  pluginMessageDirs,
} from '../../scripts/plugins/plugins.mjs'
import templateConfig from '../../template.config.ts'
import { i18nMessages } from './scripts/i18n-project.ts'
import { examplePricingCatalog } from './scripts/pricing-snapshot.ts'
import { publicReadFunctionIds } from './scripts/public-read-function-ids.ts'
import { webAlias } from './scripts/web-alias.ts'
import { APP_AREA_PREFIXES } from './src/features/i18n/app-area.ts'

const { plugins } = await generatePlugins({ config: templateConfig, notify: () => {} })

/** public 冒烟不读取生产凭据，也不要求数据库或缓存服务。 */
export default defineConfig({
  plugins: [
    webAlias(),
    publicReadFunctionIds(),
    i18nMessages({
      i18n: templateConfig.i18n,
      appAreaPrefixes: APP_AREA_PREFIXES,
      // Node 目标：只编译支持 selfhost 的启用插件文案
      messageDirs: pluginMessageDirs(plugins, 'node'),
      adminMessageDirs: pluginAdminMessageDirs(plugins, 'node'),
    }),
  ],
  // 定价页的加载骨架按构建快照决定卡片数；与没有数据库的构建一样用仓库的套餐目录
  define: { __PRICING_SNAPSHOT__: JSON.stringify(examplePricingCatalog()) },
  test: {
    environment: 'node',
    include: [
      'src/features/i18n/**/*.test.ts',
      'src/features/marketing/**/*.test.ts',
      'src/features/seo/**/*.test.{ts,tsx}',
      'test/public-node/*.node.ts',
    ],
    // 真实 Workers KV 适配器测试依赖 Workers 运行时模块，Node 无此环境；它在 unit 项目（带替身）里照常执行
    exclude: ['src/features/marketing/*.cloudflare-*.test.ts'],
  },
})
