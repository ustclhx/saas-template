// 构建后核对静态文件与 Worker 的分工（wrangler.jsonc 的说明）：
// 1. run_worker_first 不许有 `!`：被排除的路径不论文件在不在都归静态层，404 会带上 _headers 的长期缓存，发版瞬间取不到的
//    脚本被浏览器记住一年；
// 2. 先到 Worker 的写法不碰登记的静态文件（src/server/static-files.ts），否则每次请求都计费并变慢；
// 3. html_handling 为 none，预渲染页才会先到 Worker；
// 4. 构建产物里每个文件都有归属：要么登记为静态文件，要么在 run_worker_first 里，免得悄悄绕过项目闸门与安全头。
// 用法：node --experimental-strip-types scripts/check-static-routing.ts [客户端产物目录，默认 dist/client]
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMain } from '../../../scripts/lib/is-main.mjs'
import { parseJsonc } from '../../../scripts/production/check-wrangler-envs.mjs'
import { matchesPattern, STATIC_FILES } from '../src/server/static-files.ts'

const REGISTER = 'apps/web/src/server/static-files.ts 的 STATIC_FILES'
/** 整站都要先到 Worker 的几类文件与转义写法：碰到静态目录里的同类文件时多经一次 Worker，不影响结果 */
const SITE_WIDE = /^\/\*(?:\.(?:html|txt|xml)|%[2-7]\*)$/
/** Workers 自己读取、不公开的文件 */
const PLATFORM_FILES = [
  '/_headers',
  '/_redirects',
  '/.assetsignore',
  '/wrangler.json',
  '/.dev.vars',
]

/** 开发服务器整站先到 Worker，静态文件与端到端的测试模块（e2e/）由 Vite 提供。线上不能这样写，见上面第 1 条。 */
export const devWorkerFirst = (): string[] => [
  '/*',
  ...STATIC_FILES.map((pattern) => `!${pattern}`),
  '!/e2e/*',
]

/** 两条规则有没有可能匹配到同一个地址 */
export function patternsOverlap(a: string, b: string): boolean {
  if (!a || !b) return /^\**$/.test(a + b)
  if (a[0] === '*') return patternsOverlap(a.slice(1), b) || patternsOverlap(a, b.slice(1))
  if (b[0] === '*') return patternsOverlap(b, a)
  return a[0] === b[0] && patternsOverlap(a.slice(1), b.slice(1))
}

interface Assets {
  html_handling?: string
  run_worker_first?: unknown
}

/** files 为构建产物的地址（已编码，以 / 开头） */
export function findRoutingProblems(
  assets: Assets | undefined,
  files: readonly string[] = [],
  registered: readonly string[] = STATIC_FILES,
): string[] {
  const rules = assets?.run_worker_first
  if (!Array.isArray(rules)) return ['assets.run_worker_first 应为路径列表。']
  const problems: string[] = []
  if (assets?.html_handling !== 'none')
    problems.push(
      'assets.html_handling 应为 "none"：默认值会让静态层不经 Worker 直接返回预渲染页，缺安全头，也不过项目闸门。',
    )
  for (const rule of rules as string[]) {
    if (rule.startsWith('!')) {
      problems.push(
        `run_worker_first 里的 ${rule}：被排除的路径下，不存在的文件也由静态层返回 404，并带上 _headers 的长期缓存，浏览器会一直记住。` +
          `删掉这条，把 ${rule.slice(1)} 加进 ${REGISTER}；只给本地开发用的写进 scripts/check-static-routing.ts 的 devWorkerFirst。`,
      )
      continue
    }
    const hit = SITE_WIDE.test(rule)
      ? []
      : registered.filter((pattern) => patternsOverlap(rule, pattern))
    if (hit.length)
      problems.push(
        `run_worker_first 里的 ${rule} 碰到登记的静态文件 ${hit.join('、')}：这些文件每次请求都会经过 Worker，计费并变慢。` +
          `只列必须先到 Worker 的路径，不要写 "/*"；确实要先到 Worker 的，从 ${REGISTER} 里去掉。`,
      )
  }
  const known = [...registered, ...PLATFORM_FILES, ...(rules as string[])]
  const unknown = files.filter((file) => !known.some((pattern) => matchesPattern(pattern, file)))
  if (unknown.length)
    problems.push(
      `构建产物里有 ${unknown.length} 个文件没有登记归属（如 ${unknown.slice(0, 3).join('、')}）：` +
        `可以直接公开的（图片、字体等），把路径（如 /images/*）加进 ${REGISTER}；` +
        '要先过项目闸门或补安全头的，加进 wrangler.jsonc 的 run_worker_first。',
    )
  return problems
}

/** 顶层与各环境的配置都查：环境里另写 assets 会整个替换顶层的 */
export function findConfigProblems(
  config: { assets?: Assets; env?: Record<string, { assets?: Assets }> },
  files: readonly string[] = [],
  file = 'wrangler.jsonc',
): string[] {
  const own = Object.entries(config.env ?? {}).filter(([, env]) => env.assets)
  return [['顶层', config] as const, ...own].flatMap(([name, { assets }]) =>
    findRoutingProblems(assets, files).map((text) => `[${file} ${name}] ${text}`),
  )
}

if (isMain(import.meta.url)) {
  const client = resolve(
    process.argv[2] ?? fileURLToPath(new URL('../dist/client', import.meta.url)),
  )
  if (!existsSync(client)) throw new Error(`没有找到构建产物 ${client}，先运行 pnpm build`)
  const read = (file: string) =>
    parseJsonc(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')) as Parameters<
      typeof findConfigProblems
    >[0]
  const files = readdirSync(client, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const path = relative(client, join(entry.parentPath, entry.name)).replaceAll('\\', '/')
      return `/${path.split('/').map(encodeURIComponent).join('/')}`
    })
  // 前置与主 Worker 各带一份同样的静态文件，规则也要相同
  const problems = ['wrangler.jsonc', 'wrangler.front.jsonc'].flatMap((file) =>
    findConfigProblems(read(file), files, file),
  )
  const rules = (file: string) => JSON.stringify(read(file).assets?.run_worker_first)
  if (rules('wrangler.jsonc') !== rules('wrangler.front.jsonc'))
    problems.push(
      'wrangler.jsonc 与 wrangler.front.jsonc 的 assets.run_worker_first 不同：两边带同样的静态文件，改一处时另一处一起改。',
    )
  if (problems.length) {
    for (const problem of problems) console.error(`✗ ${problem}`)
    process.exit(1)
  }
  console.log(`静态文件归属检查通过：${files.length} 个文件都已登记，缺失的静态文件不会带长期缓存`)
}
