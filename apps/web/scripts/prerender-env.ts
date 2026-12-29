// 预渲染使用的本地 preview Worker 的环境变量（openspec add-marketing-i18n-seo tasks.md 3.1）。
//
// TanStack Start 的预渲染在构建后启动 preview（workerd）请求页面；preview 只从 dist/server/.dev.vars 读本地变量
// （Wrangler 在有这个文件时不再看进程环境变量，没有公开接口能在内存里补值）。Cloudflare 插件发现本地变量时会生成这个文件，
// 内容就是它实际选中的变量（按它解析的配置目录、CLOUDFLARE_ENV 与 secrets 声明）。没有本地变量（CI），
// 或选中的变量缺项（例如本地支付同步只写了支付五项）时，Worker 入口的启动校验会让所有页面返回 500、
// 预渲染首页失败并中止构建。这里以插件生成的变量为唯一的本地来源，只对其中缺失或为空的键补 .dev.vars.example 的
// 假值 / 公开测试值（签名密钥每次构建随机生成），写回同一个构建产物；不改动工作区里的文件。
// 解析都用 Wrangler 自带的 dotenv 实现。dist/server/.dev.vars 不随部署上传，预渲染的页面不读取任何密钥。
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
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

/**
 * 写进预渲染登录类页面的公开值。所选环境的 wrangler 配置里有时以配置为准，本地变量与示例不能覆盖：
 * 否则在本机按正式环境构建时，静态页会带上开发用的测试 key（scripts/check-auth-html.mjs 也会拦下）。
 */
const PAGE_VARS = ['TURNSTILE_SITE_KEY']

type Vars = Record<string, string>

/** Wrangler 读取 dir 下的 .dev.vars（env 给定时 .dev.vars.<env> 优先），只取值。 */
function wranglerVars(dir: string, env: string | undefined): Vars {
  const loaded = unstable_getVarsForDev(join(dir, 'wrangler.jsonc'), undefined, {}, env, true)
  const vars: Vars = {}
  for (const [key, binding] of Object.entries(loaded)) {
    const value = (binding as { value?: unknown }).value
    if (typeof value === 'string') vars[key] = value
  }
  return vars
}

/** 用 Wrangler 的 dotenv 实现解析一段 .dev.vars 文本（行尾注释、引号、多行值与 preview 读到的一致）。 */
function parseDevVars(source: string): Vars {
  const dir = mkdtempSync(join(tmpdir(), 'saas-dev-vars-'))
  try {
    writeFileSync(join(dir, '.dev.vars'), source, { mode: 0o600 })
    return wranglerVars(dir, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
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
 * 预渲染 preview 变量；没有 .dev.vars.example 时返回 null。
 * - `selected` 为 Cloudflare 插件生成的变量文本（它实际选中的本地变量），其中有值的键原样保留；
 * - 缺失或为空的键用示例值：示例中为空的 OAuth ID 与 Turnstile 凭据用假 ID 和公开测试值，为空的 `*_SECRET` / `*_TOKEN`
 *   每次随机生成（项目新增的必填密钥只需在示例中写空值），空值对 Worker 等于缺失，会让启动校验失败；
 * - 例外：进程环境变量 APP_URL 非空时覆盖插件选中的值。构建时 vite.config.ts 也把它写进 Worker 的 vars，
 *   preview 须与之一致，预渲染页的 canonical、sitemap 才用同一地址（features/seo/README.md 的分环境构建）。
 * - 例外：`configured` 为所选环境 wrangler 配置里的 vars，其中有值的 PAGE_VARS 不写进结果，preview 直接用配置里的值。
 * 在本机运行构建产物（local-site.ts，链接图检查等都经它启动）时，dist/server/.dev.vars 缺失也用它（不传 selected）：Turbo 缓存刻意不保存
 * .dev.vars（apps/web/turbo.json），缓存命中恢复的产物里没有这个文件。结果只写入已忽略的 dist 或临时目录，不进入提交。
 */
export function fallbackDevVars(
  root = WEB_ROOT,
  selected?: string,
  configured: Readonly<Record<string, unknown>> = {},
): string | null {
  if (!existsSync(join(root, '.dev.vars.example'))) return null
  // 环境名 example 让 Wrangler 读取 .dev.vars.example
  const vars = wranglerVars(root, 'example')
  for (const [key, value] of Object.entries(vars)) {
    if (value !== '') continue
    const authDefault = previewAuthDefaults[key]
    if (authDefault) vars[key] = authDefault
    else if (key.endsWith('_SECRET') || key.endsWith('_TOKEN'))
      vars[key] = randomBytes(32).toString('base64')
  }
  if (selected !== undefined)
    for (const [key, value] of Object.entries(parseDevVars(selected)))
      if (value !== '' || !(key in vars)) vars[key] = value
  // 例外见上：与 vite.config.ts 写进 Worker vars 的 APP_URL 保持一致
  if (process.env.APP_URL) vars.APP_URL = process.env.APP_URL
  for (const key of PAGE_VARS) if (configured[key]) delete vars[key]
  return serialize(vars)
}

/**
 * 项目插件用此函数添加或覆盖 preview 变量：按 dotenv 键合并（多行值整体替换），`overrides` 优先于 `base`，
 * 输出为每行 `键='值'`，注释不保留。
 */
export function mergeDevVars(base: string, overrides: string): string {
  return serialize({ ...parseDevVars(base), ...parseDevVars(overrides) })
}

/** 本地演示的预渲染也要运行条件（src/server/demo-guard.ts）：只给构建期的 preview，构建完由 local-demo.mjs 连同配置一起删掉 */
export function demoDevVars(): Plugin {
  return {
    name: 'saas:demo-dev-vars',
    apply: 'build',
    applyToEnvironment: (environment) => environment.name === 'ssr',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: '.dev.vars', source: 'LOCAL_DEMO=1\n' })
    },
  }
}

/**
 * 预渲染 preview 的 dist/server/.dev.vars：插件生成的变量为唯一本地来源，只补缺失或为空的键（fallbackDevVars）。
 */
export function prerenderEnvFallback(root = WEB_ROOT): Plugin {
  return {
    name: 'saas:prerender-env-fallback',
    apply: 'build',
    enforce: 'post',
    applyToEnvironment: (environment) => environment.name === 'ssr',
    generateBundle(_options, bundle) {
      const copied = bundle['.dev.vars']
      const selected = copied?.type === 'asset' ? String(copied.source) : undefined
      // Cloudflare 插件写出的部署配置：vars 已是所选环境（CLOUDFLARE_ENV）的值
      const output = bundle['wrangler.json']
      const config = output?.type === 'asset' ? JSON.parse(String(output.source)) : {}
      const source = fallbackDevVars(root, selected, config.vars)
      if (source === null) return
      if (copied?.type === 'asset') copied.source = source
      else this.emitFile({ type: 'asset', fileName: '.dev.vars', source })
    },
  }
}
