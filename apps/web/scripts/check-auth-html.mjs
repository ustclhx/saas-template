// 预渲染的登录、注册、忘记密码页（openspec add-front-worker design 第 13 节，user-auth「登录类页面预渲染」）：
// 静态 HTML 由所有访客共用，构建环境又只有示例凭据，所以逐页核对——
// - 与清单一致（features/marketing/prerender.ts 的 prerenderedAuthPages，生成用的同一份）：少一份、多一份都失败；带令牌的认证页面不能生成；
// - 登录方式等于模板配置，人机验证的公开 key 等于所选环境的配置（构建产物 dist/server/wrangler.json 的 vars）；
// - 写进页面的认证数据只有这几项，没有「上次使用」等因访客而异的内容；
// - 生产构建的任何页面都不能有 Turnstile 官方测试 key；
// - 产物的环境与这次的 CLOUDFLARE_ENV 相同。
// 用法：node scripts/check-auth-html.mjs（Cloudflare 构建）或 node scripts/check-auth-html.mjs --node（自托管构建，不应有任何一份）。
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { isMain } from '../../../scripts/lib/is-main.mjs'
import {
  AUTH_PATHS,
  prerenderedAuthPages,
  prerenderRules,
  routePath,
} from '../src/features/marketing/prerender.ts'

/** 官方测试 key：https://developers.cloudflare.com/turnstile/troubleshooting/testing/ （2026-12-25 核对） */
const TEST_SITE_KEY = /[123]x0{20}[A-F]{2}/
const TOKEN_PATHS = ['/reset-password', '/verify-email', '/accept-invitation']

/**
 * 水合数据里的认证选项（features/auth/options.ts 的 AuthUiOptions）；页面没有时返回 null，认不出时抛错。
 * 序列化形如 `{emailPassword:!0,…,oauth:$R[12]=["google"],turnstileSiteKey:"0x…"}`。
 */
export function authOptions(html) {
  const body = /\{(emailPassword:[^{}]*)\}/.exec(html)?.[1]
  if (body === undefined) return null
  const json = body
    .replace(/\$R\[\d+\]=/g, '')
    .replace(/!0/g, 'true')
    .replace(/!1/g, 'false')
    .replace(/(^|,)([A-Za-z]\w*):/g, '$1"$2":')
  try {
    return JSON.parse(`{${json}}`)
  } catch {
    throw new Error('认不出页面里的登录选项，框架的序列化写法可能变了，更新 check-auth-html.mjs')
  }
}

/**
 * `siteKey` 为所选环境配置的公开 key；`production` 表示按正式环境构建；`rules` 为该目标的预渲染规则。
 */
export function checkAuthHtml(clientDir, config, { rules, siteKey, production = false }) {
  const { i18n, auth } = config
  const locales = i18n.enabled ? i18n.locales : [i18n.defaultLocale]
  const missing = new Set(
    prerenderedAuthPages(locales, i18n.defaultLocale, config, rules).map((path) => path.slice(1)),
  )
  const listed = new Set(missing)
  const expected = {
    emailPassword: auth.emailPassword,
    emailOtp: auth.emailOtp,
    magicLink: auth.magicLink,
    oauth: auth.oauth,
    turnstileSiteKey: auth.turnstile ? siteKey : null,
  }
  const problems = []
  if (listed.size > 0 && auth.turnstile && !siteKey)
    problems.push('所选环境的 wrangler 配置没有 TURNSTILE_SITE_KEY，静态页写不进人机验证的公开 key')
  const files = readdirSync(clientDir, { recursive: true })
    .map((file) => String(file).replaceAll('\\', '/'))
    .filter((file) => file.endsWith('.html'))
    .sort()
  for (const file of files) {
    const page = file.replace(/(?:\/index)?\.html$/, '')
    const html = readFileSync(join(clientDir, file), 'utf8')
    if (production && TEST_SITE_KEY.test(html))
      problems.push(`${file}：正式环境的页面里有人机验证的官方测试 key`)
    const route = routePath(`/${page}`, locales)
    if (TOKEN_PATHS.includes(route)) problems.push(`${file}：地址里带令牌的认证页面不能预渲染`)
    const options = authOptions(html)
    if (!listed.has(page)) {
      if (options || AUTH_PATHS.includes(route))
        problems.push(`${file}：不在登录类页面清单里，却生成了静态页`)
      continue
    }
    missing.delete(page)
    if (!options) {
      problems.push(`${file}：页面里没有登录选项，无法核对按钮与人机验证 key`)
      continue
    }
    for (const key of new Set([...Object.keys(expected), ...Object.keys(options)]))
      if (!(key in expected)) problems.push(`${file}：登录选项里多了 ${key}，静态页不能带它`)
      else if (!isDeepStrictEqual(options[key], expected[key]))
        problems.push(
          `${file}：${key} 是 ${JSON.stringify(options[key])}，应为 ${JSON.stringify(expected[key])}`,
        )
  }
  return [...[...missing].map((page) => `${page}.html：在清单里，却没有生成`), ...problems]
}

/** 产物按哪个环境构建（`built`，来自产物自己）要与这次要求的（`wanted`，CLOUDFLARE_ENV）相同；相同时返回空数组 */
export function environmentProblems(wanted, built) {
  const name = (value) => value || '默认环境'
  return name(wanted) === name(built)
    ? []
    : [
        `产物是按 ${name(built)} 构建的，这次要的是 ${name(wanted)}：用同一个 CLOUDFLARE_ENV 重新构建`,
      ]
}

if (isMain(import.meta.url)) {
  const webRoot = fileURLToPath(new URL('..', import.meta.url))
  const node = process.argv.includes('--node')
  const clientDir = join(webRoot, node ? '.output/public' : 'dist/client')
  if (!existsSync(clientDir)) throw new Error(`没有构建产物：${clientDir}`)
  const { default: config } = await import(
    new URL('../../../template.config.ts', import.meta.url).href
  )
  const worker = node
    ? {}
    : JSON.parse(readFileSync(join(webRoot, 'dist/server/wrangler.json'), 'utf8'))
  const problems = [
    ...(node ? [] : environmentProblems(process.env.CLOUDFLARE_ENV, worker.targetEnvironment)),
    ...checkAuthHtml(clientDir, config, {
      rules: prerenderRules(node ? 'node' : 'cloudflare'),
      siteKey: worker.vars?.TURNSTILE_SITE_KEY,
      production: worker.targetEnvironment === 'production',
    }),
  ]
  if (problems.length > 0) {
    console.error(
      [
        'check-auth-html: 预渲染的登录、注册、忘记密码页必须与清单、模板配置和所选环境一致',
        ...problems.map((problem) => `  - ${problem}`),
        '修法：登录方式改 template.config.ts 的 auth；人机验证的公开 key 改 apps/web/wrangler.jsonc 对应环境的 TURNSTILE_SITE_KEY；',
        '不预渲染的页面，从 apps/web/src/features/auth/auth-pages.project.ts 的清单里去掉（[] 表示全部保持动态）。',
      ].join('\n'),
    )
    process.exit(1)
  }
  console.log(
    `check-auth-html: 登录类页面与清单、模板配置和所选环境一致（${relative(process.cwd(), clientDir)}）`,
  )
}
