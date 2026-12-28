// 构建后核对静态文件与 Worker 的分工（wrangler.jsonc 的说明）：
// 1. run_worker_first 不许有 `!`：被排除的路径不论文件在不在都归静态层，404 会带上 _headers 的长期缓存，发版瞬间取不到的
//    脚本被浏览器记住一年；
// 2. 先到 Worker 的写法不碰登记的静态文件（src/server/static-files.ts），否则每次请求都计费并变慢；
// 3. html_handling 为 none，预渲染页才会先到 Worker；
// 4. 构建产物里每个文件都有归属：要么登记为静态文件，要么在 run_worker_first 里，免得悄悄绕过项目闸门与安全头；
// 5. 没有 _redirects（在静态层生效，绕过项目闸门）、没有会公开的配置文件、没有同名的 X 与 X.html。
// 6. 前置（wrangler.front.jsonc）与主 Worker 带同样的静态文件，每个环境实际生效的规则要相同。
// 前三条对两份配置的顶层与各环境、以及这次构建实际生效的 dist/server/wrangler.json 都查。
// 用法：node --experimental-strip-types scripts/check-static-routing.ts [构建目录，默认 dist]
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMain } from '../../../scripts/lib/is-main.mjs'
import { parseJsonc } from '../../../scripts/production/check-wrangler-envs.mjs'
import { matchesPattern, STATIC_FILES } from '../src/server/static-files.ts'

const REGISTER = 'apps/web/src/server/static-files.ts 的 STATIC_FILES'
/** 整站都要先到 Worker 的几类文件与转义写法：静态目录里的同类文件也会先经过一次 Worker，返回的内容与缓存不变 */
const SITE_WIDE = /^\/\*(?:\.(?:html|txt|xml)|%[2-7]\*)$/
/** Wrangler 上传时固定排除、只由平台读取的文件 */
const PLATFORM_FILES = ['/_headers', '/.assetsignore']
/** Cloudflare Vite 插件写进 .assetsignore 的配置文件名；在里面才不会上传 */
const CONFIG_FILES = ['/.dev.vars', '/wrangler.json']

/** 两条规则有没有可能匹配到同一个地址；记住比过的位置，多个 `*` 时不重复计算 */
export function patternsOverlap(a: string, b: string): boolean {
  const seen = new Set<number>()
  const from = (i: number, j: number): boolean => {
    const key = i * (b.length + 1) + j
    if (seen.has(key)) return false
    seen.add(key)
    if (i === a.length && j === b.length) return true
    if (a[i] === '*' && (from(i + 1, j) || (j < b.length && from(i, j + 1)))) return true
    if (b[j] === '*' && (from(i, j + 1) || (i < a.length && from(i + 1, j)))) return true
    return i < a.length && a[i] === b[j] && from(i + 1, j + 1)
  }
  return from(0, 0)
}

/** 解码后的路径或写法 → 请求地址里的写法（run_worker_first 按它匹配），保留 `*` */
const encodePattern = (pattern: string) =>
  pattern
    .split(/([/*])/)
    .map((part) => (part === '/' || part === '*' ? part : encodeURIComponent(part)))
    .join('')

interface Assets {
  binding?: string
  directory?: string
  html_handling?: string
  not_found_handling?: string
  run_worker_first?: unknown
}

/** 一份 assets 配置的写法 */
export function findRoutingProblems(
  assets: Assets | undefined,
  registered: readonly string[] = STATIC_FILES,
): string[] {
  const rules = assets?.run_worker_first
  if (!Array.isArray(rules)) return ['assets.run_worker_first 应为路径列表。']
  const problems: string[] = []
  if (assets?.binding !== 'ASSETS')
    problems.push('assets.binding 应为 "ASSETS"：Worker 按这个名字读取预渲染页与静态文件。')
  if (assets?.html_handling !== 'none')
    problems.push(
      'assets.html_handling 应为 "none"：默认值会让静态层不经 Worker 直接返回预渲染页，缺安全头，也不过项目闸门。',
    )
  if ((assets?.not_found_handling ?? 'none') !== 'none')
    problems.push(
      'assets.not_found_handling 应去掉：设了以后静态层会用首页或 404 页代替缺失的文件，不再交给 Worker。',
    )
  for (const rule of rules as string[]) {
    if (rule.startsWith('!')) {
      problems.push(
        `run_worker_first 里的 ${rule}：被排除的路径下，不存在的文件也由静态层返回 404，并带上 _headers 的长期缓存，浏览器会一直记住。` +
          `删掉这条，把 ${rule.slice(1)} 加进 ${REGISTER}；只给本地开发用的直接删掉，开发服务器不用这些规则（vite.config.ts）。`,
      )
      continue
    }
    const hit = SITE_WIDE.test(rule)
      ? []
      : registered.filter((pattern) => patternsOverlap(rule, encodePattern(pattern)))
    if (hit.length)
      problems.push(
        `run_worker_first 里的 ${rule} 碰到登记的静态文件 ${hit.join('、')}：这些文件每次请求都会经过 Worker，计费并变慢。` +
          `只列必须先到 Worker 的路径，不要写 "/*"；确实要先到 Worker 的，从 ${REGISTER} 里去掉。`,
      )
  }
  return problems
}

/**
 * 构建产物里的文件；files 为解码后的路径（以 / 开头）。登记的静态文件与运行时一样按解码后的路径比较，
 * run_worker_first 由平台按请求地址（编码后）匹配。
 */
export function findFileProblems(
  files: readonly string[],
  rules: readonly string[],
  { registered = STATIC_FILES, assetsIgnore = '' } = {},
): string[] {
  const problems: string[] = []
  const matches = (patterns: readonly string[], path: string) =>
    patterns.some((pattern) => matchesPattern(pattern, path))
  if (files.includes('/_redirects'))
    problems.push(
      '构建产物里有 _redirects：里面的跳转与改写由静态层执行，不经过项目闸门，也没有安全头。' +
        '删掉这个文件，把规则移到 apps/web/src/front/project.ts 的 gateProjectRequest。',
    )
  const ignored = assetsIgnore.split(/\r?\n/).map((line) => line.trim())
  const excluded = (file: string) =>
    ignored.includes(file.slice(1)) && !ignored.some((line) => line.startsWith('!'))
  const exposed = CONFIG_FILES.filter((file) => files.includes(file) && !excluded(file))
  if (exposed.length)
    problems.push(
      `构建产物里的 ${exposed.join('、')} 会被公开：.assetsignore 没有排除它。把它移出 apps/web/public；` +
        '自己写了 public/.assetsignore 的，确认末尾有换行、没有 `!` 规则。',
    )
  // 与登记无关：只登记 /item 时，/item.html 照样会跳到 /item
  const twins = files.filter((file) => files.includes(`${file}.html`))
  if (twins.length)
    problems.push(
      `构建产物里 ${twins.map((file) => `${file} 与 ${file}.html`).join('、')} 同名：两个文件会对应到同一个地址，后者打不开。给其中一个改名。`,
    )
  const known = ['/_redirects', ...CONFIG_FILES, ...PLATFORM_FILES]
  const others = files.filter((file) => !known.includes(file) && !matches(registered, file))
  const unknown = others.filter((file) => !matches(rules, encodePattern(file)))
  if (unknown.length)
    problems.push(
      `构建产物里有 ${unknown.length} 个文件没有登记归属（如 ${unknown.slice(0, 3).join('、')}）：` +
        `可以直接公开的（图片、字体等），把路径（如 /images/*）加进 ${REGISTER}；` +
        '要先过项目闸门或补安全头的，加进 wrangler.jsonc 的 run_worker_first（中文等字符写编码后的地址）。',
    )
  return problems
}

interface Config {
  assets?: Assets
  env?: Record<string, { assets?: Assets }>
}

/** 顶层与各环境的配置都查：环境里另写 assets 会整个替换顶层的 */
export function findConfigProblems(config: Config, file = 'wrangler.jsonc'): string[] {
  const own = Object.entries(config.env ?? {}).filter(([, env]) => env.assets)
  return [['顶层', config] as const, ...own].flatMap(([name, { assets }]) =>
    findRoutingProblems(assets).map((text) => `[${file} ${name}] ${text}`),
  )
}

/** 逐个环境比较两份配置实际生效的规则：环境里没写 assets 时沿用顶层 */
export function findConfigMismatches(main: Config, front: Config): string[] {
  const environments = new Set([...Object.keys(main.env ?? {}), ...Object.keys(front.env ?? {})])
  const rules = (config: Config, env?: string) =>
    JSON.stringify(((env && config.env?.[env]?.assets) || config.assets)?.run_worker_first)
  return [undefined, ...environments]
    .filter((env) => rules(main, env) !== rules(front, env))
    .map(
      (env) =>
        `[${env ?? '顶层'}] wrangler.jsonc 与 wrangler.front.jsonc 实际生效的 assets.run_worker_first 不同：两边带同样的静态文件，改一处时另一处一起改。`,
    )
}

if (isMain(import.meta.url)) {
  const dist = resolve(process.argv[2] ?? fileURLToPath(new URL('../dist', import.meta.url)))
  const client = join(dist, 'client')
  const built = join(dist, 'server/wrangler.json')
  for (const path of [client, built])
    if (!existsSync(path)) throw new Error(`没有找到构建产物 ${path}，先运行 pnpm build`)
  const read = (file: string) =>
    parseJsonc(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')) as Config
  const source = read('wrangler.jsonc')
  // 自托管项目没有前置；Cloudflare 项目缺这份配置由 scripts/production/check-front-worker.mjs 报出
  const front = existsSync(new URL('../wrangler.front.jsonc', import.meta.url))
    ? read('wrangler.front.jsonc')
    : undefined
  const { assets } = JSON.parse(readFileSync(built, 'utf8')) as { assets?: Assets }
  const files = readdirSync(client, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map(
      (entry) => `/${relative(client, join(entry.parentPath, entry.name)).replaceAll('\\', '/')}`,
    )
  const ignoreFile = join(client, '.assetsignore')
  const problems = [
    ...findConfigProblems(source),
    ...(front
      ? [
          ...findConfigProblems(front, 'wrangler.front.jsonc'),
          ...findConfigMismatches(source, front),
        ]
      : []),
    ...findRoutingProblems(assets).map((text) => `[本次构建的配置] ${text}`),
    ...(resolve(dirname(built), assets?.directory ?? '') === client
      ? []
      : [`[本次构建的配置] assets.directory 不是 ${client}，检查的不是要上传的目录。`]),
    ...findFileProblems(
      files,
      Array.isArray(assets?.run_worker_first) ? assets.run_worker_first : [],
      { assetsIgnore: existsSync(ignoreFile) ? readFileSync(ignoreFile, 'utf8') : '' },
    ),
  ]
  if (problems.length) {
    for (const problem of problems) console.error(`✗ ${problem}`)
    process.exit(1)
  }
  console.log(`静态文件归属检查通过：${files.length} 个文件都有归属，缺失的静态文件不会带长期缓存`)
}
