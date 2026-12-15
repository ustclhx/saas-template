// 预渲染使用的本地 preview Worker 的环境变量（openspec add-marketing-i18n-seo tasks.md 3.1）。
//
// TanStack Start 的预渲染在构建后启动 preview（workerd）请求页面；preview 只从 dist/server/.dev.vars 读本地变量
// （Wrangler 在有这个文件时不再看进程环境变量，没有公开接口能在内存里补值）。没有本地变量的环境（CI），
// 或本地变量缺项（例如本地支付同步只写了支付五项）时，Worker 入口的启动校验会让所有页面返回 500、
// 预渲染首页失败并中止构建。这里以 Cloudflare 插件实际选定的本地来源为准（与插件同一个 Wrangler 调用：
// .dev.vars.<CLOUDFLARE_ENV> 与 .dev.vars 二选一，都没有时读 .env），只对缺失或为空的键补 .dev.vars.example 的
// 假值 / 公开测试值（签名密钥每次构建随机生成），写进插件本来就生成的 dist/server/.dev.vars；不改动工作区里的文件。
// 解析都用 Wrangler 自带的 dotenv 实现。dist/server/.dev.vars 不随部署上传，预渲染的页面不读取任何密钥。
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Plugin } from 'vite'
import { unstable_getVarsForDev } from 'wrangler'

const WEB_ROOT = fileURLToPath(new URL('..', import.meta.url))
const previewAuthDefaults: Record<string, string> = {
  GITHUB_CLIENT_ID: 'fake-github-client-id',
  GOOGLE_CLIENT_ID: 'fake-google-client-id',
  TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
  TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA',
}

type Vars = Record<string, string>

/** Wrangler 读本地变量（与 Cloudflare 插件构建时的调用相同，只取值）。 */
function wranglerVars(root: string, env: string | undefined): Vars {
  const loaded = unstable_getVarsForDev(join(root, 'wrangler.jsonc'), undefined, {}, env, true)
  const vars: Vars = {}
  for (const [key, binding] of Object.entries(loaded)) {
    const value = (binding as { value?: unknown }).value
    if (typeof value === 'string') vars[key] = value
  }
  return vars
}

/** 插件实际选定的本地来源：.dev.vars.<CLOUDFLARE_ENV> 或 .dev.vars，二者都没有时为 .env 系列文件。 */
function localVars(root: string): Vars {
  return wranglerVars(root, process.env.CLOUDFLARE_ENV || undefined)
}

/**
 * 预渲染 preview 变量；没有 .dev.vars.example 时返回 null。
 * - 示例中为空的 OAuth ID 与 Turnstile 凭据用假 ID 和公开测试值填充；为空的 `*_SECRET` / `*_TOKEN` 每次随机生成：
 *   项目新增的必填密钥（如预渲染令牌）只需在示例中写空值；
 * - 插件选定的本地来源中有值的键优先，缺失或为空的键用上面的示例值（空值对 Worker 等于缺失，会让启动校验失败）；
 * - 环境变量 APP_URL 最后覆盖（CI 以此指定站点地址）。
 * 构建后链接图检查（check-links.mjs）在 dist/server/.dev.vars 缺失时也用它：Turbo 缓存刻意不保存
 * .dev.vars（apps/web/turbo.json），缓存命中恢复的产物里没有这个文件。结果只写入已忽略的 dist，不进入提交。
 * 项目插件用 `mergeDevVars(base, overrides)` 添加或覆盖变量。
 */
export function fallbackDevVars(root = WEB_ROOT): string | null {
  if (!existsSync(join(root, '.dev.vars.example'))) return null
  // 环境名 example 让 Wrangler 读取 .dev.vars.example（.dev.vars.<env> 优先）
  const vars = wranglerVars(root, 'example')
  for (const [key, value] of Object.entries(vars)) {
    if (value !== '') continue
    const authDefault = previewAuthDefaults[key]
    if (authDefault) vars[key] = authDefault
    else if (key.endsWith('_SECRET') || key.endsWith('_TOKEN'))
      vars[key] = randomBytes(32).toString('base64')
  }
  for (const [key, value] of Object.entries(localVars(root)))
    if (value !== '' || !(key in vars)) vars[key] = value
  if (process.env.APP_URL) vars.APP_URL = process.env.APP_URL
  return serialize(vars)
}

/** 与 Cloudflare 插件写 dist/<env>/.dev.vars 的引号规则相同，Wrangler 读回时取值不变（含多行值）。 */
function serialize(vars: Vars): string {
  return Object.entries(vars)
    .map(([key, value]) => {
      if (!value.includes("'")) return `${key}='${value}'\n`
      if (!value.includes('`')) return `${key}=\`${value}\`\n`
      if (!value.includes('"') && !/[\\\n\r]/.test(value)) return `${key}="${value}"\n`
      throw new Error(`无法写入预渲染变量 ${key}：取值同时含三种引号或换行转义`)
    })
    .join('')
}

/**
 * 项目插件用此函数添加或覆盖 preview 变量。已有键保留首次出现的位置，同一键以最后赋值为准，
 * `overrides` 优先于 `base`，新键追加到末尾。
 */
export function mergeDevVars(base: string, overrides: string): string {
  const assignment = /^([A-Za-z_][A-Za-z0-9_]*)=/
  const newline = base.includes('\r\n') ? '\r\n' : '\n'
  const lines: string[] = []
  const positions = new Map<string, number>()
  for (const line of base.split(/\r?\n/)) {
    const key = assignment.exec(line)?.[1]
    const position = key ? positions.get(key) : undefined
    if (position !== undefined) lines[position] = line
    else {
      if (key) positions.set(key, lines.length)
      lines.push(line)
    }
  }

  const extra = new Map<string, string>()
  for (const line of overrides.split(/\r?\n/)) {
    const key = assignment.exec(line)?.[1]
    if (!key) continue
    const position = positions.get(key)
    if (position !== undefined) lines[position] = line
    else extra.set(key, line)
  }
  const merged = lines.join(newline)
  if (extra.size === 0) return merged
  return `${merged.replace(/(?:\r?\n)*$/, newline)}${[...extra.values()].join(newline)}${newline}`
}

/**
 * 预渲染 preview 的 dist/server/.dev.vars：Cloudflare 插件发现本地变量时会先生成一份（内容就是它选定的本地来源），
 * 这里用 fallbackDevVars 的结果替换：同一来源，只多补了缺失或为空的键。
 */
export function prerenderEnvFallback(root = WEB_ROOT): Plugin {
  return {
    name: 'saas:prerender-env-fallback',
    apply: 'build',
    enforce: 'post',
    applyToEnvironment: (environment) => environment.name === 'ssr',
    generateBundle(_options, bundle) {
      const source = fallbackDevVars(root)
      if (source === null) return
      const copied = bundle['.dev.vars']
      if (copied?.type === 'asset') copied.source = source
      else this.emitFile({ type: 'asset', fileName: '.dev.vars', source })
    },
  }
}
