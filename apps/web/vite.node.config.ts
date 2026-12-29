import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { nitro } from 'nitro/vite'
import { defineConfig, type Plugin } from 'vite'
import { localDemoUrl, webOutput } from './scripts/local-demo-build.mjs'
import { ogImages } from './scripts/og-images.ts'
import { pricingSnapshotPlugin } from './scripts/pricing-snapshot.ts'
import { sitePlugins } from './scripts/vite-shared.ts'

const version =
  process.env.APP_VERSION ??
  execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: fileURLToPath(new URL('../../', import.meta.url)),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()
if (!/^[a-f0-9]{40}$/.test(version)) throw new Error('APP_VERSION must be a full git SHA')

// 本地演示（pnpm preview:demo）：不读数据库与环境变量，产物写到单独的目录
const demoUrl = localDemoUrl()

// Nitro 默认 buildDir 下的 Vite SSR service 中间产物；其 map 已指向 TypeScript 并含源码。
const serviceOutput = fileURLToPath(
  new URL('./node_modules/.nitro/vite/services/', import.meta.url),
)

/**
 * Nitro 第二遍 rolldown 把 service 中间 JS 当作普通输入，不读取其 map，
 * 最终 `_ssr/*.mjs.map` 只指向会被丢弃的中间文件。load 时交出中间 map，由 rolldown 串接到源码。
 */
const serviceInputMaps = {
  name: 'saas:service-input-maps',
  async load(id: string) {
    if (!id.startsWith(serviceOutput) || !id.endsWith('.js')) return null
    const map = await readFile(`${id}.map`, 'utf8').catch(() => null)
    if (!map) return null
    return { code: await readFile(id, 'utf8'), map }
  },
}

const httpEntry = fileURLToPath(new URL('./src/node/http.ts', import.meta.url))

/**
 * HTTP 入口装配的运行资源会交给页面代码使用，两边必须是同一份模块：各打包一份时，抛出的 AppError 在另一边
 * `instanceof` 不成立，按请求保存的上下文与进程内登记表也对不上。因此入口随页面代码在第一遍一起编译，
 * 第二遍（Nitro）直接取编译结果。check-node-duplicates.mjs 核对产物。
 */
const httpEntryChunk: Plugin = {
  name: 'saas:http-entry-chunk',
  apply: 'build',
  applyToEnvironment: (environment) => environment.name === 'ssr',
  buildStart() {
    this.emitFile({
      type: 'chunk',
      id: httpEntry,
      fileName: 'http.js',
      preserveSignature: 'strict',
    })
  },
}
const compiledHttpEntry = {
  name: 'saas:compiled-http-entry',
  load: (id: string) =>
    id === httpEntry ? `export * from ${JSON.stringify(`${serviceOutput}ssr/http.js`)}` : null,
}

// 工作区包的裸导入（只匹配开头，不匹配 node_modules 下的绝对路径）。由原文 scope 字符串拼出：
// 生成器按原文改写包 scope，正则字面量里的转义写法不会改名（check-rename-escapes 守着）。
const workspaceScope = '@saas/'
const workspaceImport = new RegExp(`^${workspaceScope}`)
// 组件与插件用到 React 和 Vite 别名，由第一遍编译；其余工作区包与它们的第三方依赖留给第二遍，
// 按下面的 external、treeshake 与 trace 规则打包。
const sharedPackageImport = new RegExp(`^${workspaceScope}(?!ui(?:/|$)|plugin-)`)

export default defineConfig({
  // Node 构建不读取部署 dotenv 或数据库，生产校验只在直接启动产物时执行。
  envDir: false,
  build: { sourcemap: 'hidden' },
  define: {
    __APP_VERSION__: JSON.stringify(version),
    __LOCAL_DEMO__: JSON.stringify(demoUrl ?? false),
  },
  environments: {
    // SSR service 只打包 web 根解析不到的依赖（如 @saas/ui 引入的 lucide-react 走 node 条件的 CJS 版、
    // use-sync-external-store），react 等根依赖保持外置。默认的 require polyfill 会把这些 CJS 里的
    // require('react') 变成 createRequire 运行时调用，Nitro 第二遍看不到它，另行打包的 react 与运行时
    // 从 node_modules 加载的 react 成为两个实例，SSR 时 hooks dispatcher 为 null。
    // 保留裸 require 交给第二遍 rolldown 解析，使所有引用汇合到同一份 react。
    ssr: {
      build: {
        rolldownOptions: { external: sharedPackageImport, output: { polyfillRequire: false } },
      },
    },
  },
  plugins: [
    httpEntryChunk,
    ogImages(),
    pricingSnapshotPlugin(demoUrl ? null : undefined),
    ...sitePlugins('server.node.ts', 'node'),
    nitro({
      preset: 'node_server',
      output: { dir: fileURLToPath(new URL(`./${webOutput('node')}`, import.meta.url)) },
      // 只有 Workers 解析此文件，Nitro 会把它当作普通文件公开。
      ignore: ['public/_headers'],
      sourcemap: true,
      // bootstrap 独立编译，SDK 仍需被 trace 到可复制的生产产物。
      // cf-workers-og 的 Node 入口按 import.meta.url 读取包内 WASM，必须保留包目录结构，不能打进 _libs。
      traceDeps: ['@sentry/node', 'cf-workers-og'],
      entry: httpEntry,
      serverEntry: false,
      // 默认 sourcemapMinify 会删除 sourcesContent，并清空来源全在 node_modules（含上述中间产物）的 mappings。
      experimental: { asyncContext: true, sourcemapMinify: false },
      // workspace 源码必须编译，第三方/原生依赖由 Nitro trace 到独立产物。
      noExternals: [workspaceImport],
      // B 的 barrel 导出尚未装配，保留外置边界并移除未使用的引擎导入。
      rolldownConfig: {
        // 页面 chunk 会从入口 chunk 导入共用代码，入口须一开始就用最终文件名；
        // index.mjs 留给 build-node-bootstrap.mjs 生成的启动文件。
        output: { entryFileNames: 'application.mjs' },
        plugins: [compiledHttpEntry, serviceInputMaps],
        external: ['@dbos-inc/dbos-sdk', 'pg'],
        treeshake: { moduleSideEffects: (id) => !['@dbos-inc/dbos-sdk', 'pg'].includes(id) },
      },
    }),
  ],
})
