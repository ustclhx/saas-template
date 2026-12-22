import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Worker 入口按需加载动态处理模块的恢复语义，用原生 workerd 的模块系统验证（vitest 的模拟工厂可重复执行，
// 会出现真实运行时没有的「重新求值后恢复」）。真实的 src/server.ts 经 esbuild 打包，动态处理模块换成夹具、
// 保持为独立的 ES 模块由 workerd 按需导入；环境校验与类导出换成替身，只看装载行为。
vi.setConfig({ testTimeout: 60_000 })

const webDir = fileURLToPath(new URL('../../../', import.meta.url))
const requireWeb = createRequire(new URL('../../../package.json', import.meta.url))
const requireWrangler = createRequire(requireWeb.resolve('wrangler/package.json'))

/** 打包真实入口：动态处理模块留作外部模块 ./dynamic.js，环境校验恒通过，类导出为空 */
async function bundleEntry(): Promise<string> {
  const { build } = await import(requireWeb.resolve('esbuild'))
  const output = await build({
    entryPoints: [`${webDir}src/server.ts`],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    conditions: ['workerd', 'worker', 'browser'],
    mainFields: ['module', 'main'],
    external: ['node:*', 'cloudflare:*'],
    logLevel: 'silent',
    plugins: [
      {
        name: 'entry-fixtures',
        setup(builder: {
          onResolve: (
            options: { filter: RegExp },
            callback: () => { path: string; external?: boolean; namespace?: string },
          ) => void
          onLoad: (
            options: { filter: RegExp; namespace: string },
            callback: (args: { path: string }) => { contents: string; loader: 'ts' },
          ) => void
        }) {
          builder.onResolve({ filter: /\/server\/cloudflare\/dynamic\.ts$/ }, () => ({
            path: './dynamic.js',
            external: true,
          }))
          builder.onResolve({ filter: /\/server\/cloudflare\/env\.ts$/ }, () => ({
            path: 'env',
            namespace: 'fixture',
          }))
          builder.onResolve({ filter: /plugins\.worker-exports\.gen\.ts$/ }, () => ({
            path: 'exports',
            namespace: 'fixture',
          }))
          builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path }) => ({
            contents: path === 'env' ? 'export const checkEnv = () => null' : 'export {}',
            loader: 'ts',
          }))
        },
      },
    ],
  })
  return output.outputFiles[0].text
}

let entry: Promise<string> | undefined
const disposers: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
})

/** 用原生 workerd 运行入口与动态处理夹具，返回依次请求 /login 的状态与正文 */
async function requests(dynamic: string, count: number) {
  entry ??= bundleEntry()
  const { Miniflare, Log, LogLevel, convertV4MiniflareOptions } = await import(
    requireWrangler.resolve('miniflare')
  )
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      log: new Log(LogLevel.NONE),
      compatibilityDate: '2026-10-01',
      compatibilityFlags: ['nodejs_compat'],
      modules: [
        { type: 'ESModule', path: 'index.js', contents: await entry },
        { type: 'ESModule', path: 'dynamic.js', contents: dynamic },
      ],
    }),
  )
  disposers.push(() => mf.dispose())
  const results: { status: number; body: string }[] = []
  for (let index = 0; index < count; index += 1) {
    const response = await mf.dispatchFetch('https://example.test/login')
    results.push({ status: response.status, body: await response.text() })
  }
  return results
}

describe('Worker 入口在 workerd 中的动态模块装载', () => {
  it('共享初始化失败只让当次请求 500（错误带 4xx 状态也一样），下一次重试成功后不再初始化', async () => {
    const results = await requests(
      `
      let setups = 0
      export function setupDynamic() {
        setups += 1
        if (setups === 1) {
          const error = new Error('Duplicate agent tool')
          error.status = 404
          throw error
        }
      }
      export async function handleDynamicRequest() {
        return new Response('dynamic after ' + setups + ' setups')
      }
      `,
      3,
    )
    expect(results.map(({ status }) => status)).toEqual([500, 200, 200])
    expect(results[1]?.body).toBe('dynamic after 2 setups')
    expect(results[2]?.body).toBe('dynamic after 2 setups')
  })

  it('模块求值失败被运行时记住：同一隔离环境内重试仍然 500（要新实例或修复后重新发布）', async () => {
    const results = await requests(
      `
      throw new Error('module evaluation failed')
      export function setupDynamic() {}
      export async function handleDynamicRequest() { return new Response('unreachable') }
      `,
      3,
    )
    expect(results.map(({ status }) => status)).toEqual([500, 500, 500])
  })
})
