import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

/**
 * 增长命令单测用的夹具仓库：临时目录里只放命令会读的文件，期望值不依赖本仓库的真实配置。
 * 衍生项目同步模板后，apps/web/wrangler.jsonc、template.config.ts、项目名都已是自己的值，
 * 生成器还会改写源码中的模板标识（模板 app.url、包名与 scope 前缀等，见 create-project.mjs 的 replacements），
 * 所以夹具与各测试的期望值只用 example.org 等不会被改写的写法（fixture-repo.test.mjs 检查）。
 */

/**
 * 最小的 apps/web/wrangler.jsonc：只含目标推导、pvuv 写配置与 check-wrangler-envs 读取的部分。
 * 在模板里自身通过该检查（限流绑定是它的必需项）；衍生项目可能给检查器加生产规则，测试只比较写入前后。
 */
export const FIXTURE_WRANGLER = `{
  // 增长命令单测夹具，不是部署配置
  "ratelimits": [
    { "name": "RL_SHARE_CARD", "namespace_id": "9001", "simple": { "limit": 30, "period": 60 } }
  ],
  "vars": {
    "APP_URL": "http://localhost:3000"
  },
  "env": {
    "staging": {
      "ratelimits": [
        { "name": "RL_SHARE_CARD", "namespace_id": "9002", "simple": { "limit": 30, "period": 60 } }
      ],
      "vars": {
        "PLAUSIBLE_DOMAIN": "fixture-staging",
        // staging 与 production 不得共用 pvuv site id
        "PVUV_SITE": "",
        "PVUV_SITES": "",
        "APP_URL": "https://staging.example.org"
      }
    },
    "production": {
      "ratelimits": [
        { "name": "RL_SHARE_CARD", "namespace_id": "9003", "simple": { "limit": 30, "period": 60 } }
      ],
      "vars": {
        "PLAUSIBLE_DOMAIN": "",
        "PLAUSIBLE_HOST": "",
        // pvuv 的公开 site id，可由 \`pnpm growth:provision --only pvuv --write-config\` 写入
        "PVUV_SITE": "",
        "PVUV_SITES": "",
        "APP_URL": "https://example.org"
      }
    }
  }
}
`

/** 最小的 template.config.ts：可被 loadTargets 导入，末尾形态与真实文件一致（pvuv 写配置依赖）。 */
export const FIXTURE_TEMPLATE_CONFIG = `// 增长命令单测夹具，不是项目配置
const defineTemplateConfig = (config: object) => config

export default defineTemplateConfig({
  plugins: {
    'admin-mcp': { maxTokenDays: 30 },
  },
  features: {
    analytics: 'plausible',
  },
})
`

/** 事件字典夹具：loadTargets 从 packages/shared/src/analytics.ts 读取目标与属性。 */
const FIXTURE_ANALYTICS = `export const ANALYTICS_EVENTS = ['page_view', 'sign_up', 'fixture_goal']
export function analyticsProps() {
  return { source: '', locale: '' }
}
`

/**
 * 在系统临时目录建夹具仓库并返回根目录，调用方负责删除。files 按相对路径覆盖或追加文件：
 * 值为 null 时不写该文件，undefined 时用默认内容。
 * 默认文件：package.json（name 为 fixture-pkg）、apps/web/wrangler.jsonc、template.config.ts、
 * 事件字典，以及 admin-mcp 插件配置的占位文件（loadTargets 只检查它是否存在，schema 用模板源码）。
 */
export function createFixtureRepo(files = {}) {
  const root = mkdtempSync(join(tmpdir(), 'growth-fixture-'))
  const all = {
    'package.json': `${JSON.stringify({ name: 'fixture-pkg', private: true, type: 'module' })}\n`,
    'apps/web/wrangler.jsonc': FIXTURE_WRANGLER,
    'template.config.ts': FIXTURE_TEMPLATE_CONFIG,
    'packages/shared/src/analytics.ts': FIXTURE_ANALYTICS,
    'plugins/admin-mcp/src/config.ts': '',
  }
  for (const [path, content] of Object.entries(files))
    if (content !== undefined) all[path] = content
  for (const [path, content] of Object.entries(all)) {
    if (content === null) continue
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  return root
}
