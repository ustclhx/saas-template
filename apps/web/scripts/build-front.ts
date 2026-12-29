// 打包前置 Worker（src/front）：在 vite build 之后运行，写出 dist/front/index.js 与已选定环境的 dist/front/wrangler.json。
// 与主 Worker 共用 dist/client。不用 Cloudflare Vite 插件的附属 Worker：它只给入口 Worker 配静态资源
// （https://developers.cloudflare.com/workers/vite-plugin/reference/static-assets/ ，2026-12-24 核对），而主 Worker 要保留自己的一份。
// 用法：node --experimental-strip-types scripts/build-front.ts（所选环境与 vite build 相同：CLOUDFLARE_ENV）
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { plausibleSite, pvuvSite } from '@saas/config/analytics'
import { type BuildResult, build } from 'esbuild'
import { type Unstable_Config, unstable_readConfig } from 'wrangler'
import { mainBindingProblem } from '../../../scripts/deploy/front-binding.mjs'
import { isMain } from '../../../scripts/lib/is-main.mjs'
import templateConfig from '../../../template.config.ts'
import { localizedPrivatePaths } from '../src/features/seo/private-paths.ts'
import { projectFrontConfig } from '../src/front/config.project.ts'
import type { FrontSecurity } from '../src/security-headers.ts'
import { resolveAppVersion } from './app-version.ts'
import { DEMO_MARKER } from './check-demo-artifact.mjs'
import { localDemoUrl } from './local-demo-build.mjs'

const path = (file: string) => fileURLToPath(new URL(file, import.meta.url))

type TemplateAnalytics = Pick<typeof templateConfig, 'features' | 'analytics' | 'i18n'>

/** 与主 Worker（src/server.ts）用同一组公开值算出静态页策略，地址只在主 Worker 的配置里写一份 */
export function frontSecurity(
  vars: Record<string, string | undefined>,
  config: TemplateAnalytics = templateConfig,
): FrontSecurity {
  return {
    r2AccountId: vars.R2_ACCOUNT_ID,
    analyticsOrigin: plausibleSite(config.features.analytics, vars)?.origin,
    clarity: Boolean(config.analytics.clarityProjectId.trim()),
    pvuv: pvuvSite(config.features.analytics, vars) !== null,
    privatePaths: localizedPrivatePaths(config.i18n),
  }
}

/** 前置产物的部署配置；两个 Worker 不是同一环境时停止，否则预发前置可能转到生产 */
export function frontDeployConfig(front: Unstable_Config, mainName: string | undefined) {
  const problem = mainBindingProblem(front.services, mainName)
  if (problem)
    throw new Error(
      `前置 Worker ${front.name} ${problem}。本次构建的主 Worker 是 ${mainName ?? '（没有名称）'}：` +
        '两次构建要用同一个 CLOUDFLARE_ENV，绑定在 wrangler.front.jsonc 该环境的 services 里改。',
    )
  // 去掉本机路径，以及只会引出警告的空字段
  const { configPath: _, userConfigPath: __, unsafe: ___, ...config } = front
  return {
    ...config,
    main: 'index.js',
    no_bundle: true,
    rules: [{ type: 'ESModule', globs: ['**/*.js'] }],
    assets: { ...front.assets, directory: '../client' },
  }
}

export function bundleFront(
  options: {
    security: FrontSecurity
    /** 项目钩子的公开配置（src/front/config.project.ts） */
    project: object
    version: string
    outfile?: string
    banner?: string
  },
  entry = path('../src/front/index.ts'),
): Promise<BuildResult<{ metafile: true }>> {
  return build({
    entryPoints: [entry],
    ...(options.outfile ? { outfile: options.outfile } : { outdir: 'dist/front', write: false }),
    ...(options.banner ? { banner: { js: options.banner } } : {}),
    bundle: true,
    format: 'esm',
    target: 'es2024',
    // 与 wrangler 打包 Worker 时的解析条件相同
    conditions: ['workerd', 'worker', 'browser'],
    external: ['node:*', 'cloudflare:*'],
    define: {
      // 与主 Worker 共用的模块可能读它；这里不经 Vite，不写就在运行时抛错
      'import.meta.env.DEV': 'false',
      __APP_VERSION__: JSON.stringify(options.version),
      __FRONT_SECURITY__: JSON.stringify(options.security),
      __FRONT_PROJECT__: JSON.stringify(options.project),
    },
    // 与主 Worker 一样附带 source map，供体积检查按来源汇总；不加引用注释，也不上传
    sourcemap: 'external',
    metafile: true,
    logLevel: 'warning',
  })
}

/** 打包到 <产物目录>/front/index.js，返回它的部署配置；配置由调用方决定写不写（本地演示不写，见 local-demo.mjs） */
export async function buildFront(output: string) {
  const mainConfig = path(`../${output}/server/wrangler.json`)
  if (!existsSync(mainConfig)) throw new Error(`没有找到 ${mainConfig}，先运行 vite build`)
  const main = JSON.parse(readFileSync(mainConfig, 'utf8')) as Pick<
    Unstable_Config,
    'name' | 'vars'
  >
  const front = unstable_readConfig({
    config: path('../wrangler.front.jsonc'),
    env: process.env.CLOUDFLARE_ENV,
  })
  const config = frontDeployConfig(front, main.name)
  const out = path(`../${output}/front`)
  rmSync(out, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })
  const vars = main.vars as Record<string, string | undefined>
  await bundleFront({
    security: frontSecurity(vars),
    project: projectFrontConfig({ vars, config: templateConfig }),
    version: resolveAppVersion(),
    outfile: `${out}/index.js`,
    // 前置没有演示代码，标记单独写上，发布脚本才认得出
    ...(localDemoUrl() ? { banner: `// ${DEMO_MARKER}` } : {}),
  })
  console.log(`前置 Worker 已打包：${config.name} → ${main.name}`)
  return config
}

if (isMain(import.meta.url)) {
  const config = await buildFront('dist')
  writeFileSync(path('../dist/front/wrangler.json'), `${JSON.stringify(config, null, 2)}\n`)
}
