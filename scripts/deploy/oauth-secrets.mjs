/**
 * 发布前核对已启用的第三方登录在主 Worker 上有凭据（openspec add-front-worker design 第 13 节）。
 * 预渲染的登录页按模板配置显示按钮，不看线上有没有凭据；缺了时主 Worker 也起不来。只比较名称，不读取也不输出任何值。
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { ReleaseBlocked } from './release-target.mjs'

const CONFIG = 'template.config.ts'

/** 各提供方的凭据变量名，与 apps/web/src/features/auth/options.ts 的 OAUTH_CREDENTIALS 相同（deploy-web.test.mjs 核对） */
export const OAUTH_SECRETS = {
  google: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
  github: ['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'],
}

/** 目标提交启用的第三方登录。配置是代码，放在不带发布令牌的子进程里读。 */
async function enabledProviders(root) {
  const path = join(root, CONFIG)
  if (!existsSync(path)) throw new ReleaseBlocked(`目标检出里没有 ${CONFIG}`)
  let providers
  try {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        '--experimental-strip-types',
        '--input-type=module',
        '-e',
        `const { default: config } = await import(${JSON.stringify(pathToFileURL(path).href)})
process.stdout.write('\\n' + JSON.stringify(config.auth.oauth))`,
      ],
      { cwd: root, env: { PATH: process.env.PATH }, timeout: 60_000 },
    )
    providers = JSON.parse(stdout.slice(stdout.lastIndexOf('\n') + 1))
  } catch {
    // 子进程的报错可能带本机路径与配置原文，不输出
  }
  if (!Array.isArray(providers) || !providers.every((item) => typeof item === 'string'))
    throw new ReleaseBlocked(`读不出 ${CONFIG} 的 auth.oauth：先安装依赖，再确认配置能通过类型检查`)
  return providers
}

/** 返回要打印的一行；缺凭据时抛 ReleaseBlocked。写在 wrangler 配置 vars 里的（如 client id）也算有。 */
export async function oauthSecretsLine({ root, target, environment, api }) {
  const providers = await enabledProviders(root)
  if (providers.length === 0) return '没有启用第三方登录，跳过密钥名称核对'
  const unknown = providers.filter((item) => !Object.hasOwn(OAUTH_SECRETS, item))
  if (unknown.length)
    throw new ReleaseBlocked(
      `不知道第三方登录 ${unknown.join('、')} 需要哪些密钥：在 scripts/deploy/oauth-secrets.mjs 的 OAUTH_SECRETS 补上`,
    )
  const { name, vars } = target.main
  const required = providers.flatMap((item) => OAUTH_SECRETS[item]).filter((item) => !vars[item])
  const existing = required.length ? await api.workerSecretNames(name) : []
  const missing = required.filter((item) => !existing?.includes(item))
  if (missing.length)
    throw new ReleaseBlocked(
      `${existing ? `主 Worker ${name} 上缺少` : `主 Worker ${name} 还不存在，没有`}第三方登录的密钥 ${missing.join('、')}。` +
        `在 apps/web 目录逐个运行 pnpm exec wrangler secret put <名称> --env ${environment} 录入${existing ? '' : '（Worker 不存在时命令会先问要不要建一个空的，答是）'}；` +
        `不用这种登录方式的，从 ${CONFIG} 的 auth.oauth 去掉`,
    )
  return `第三方登录（${providers.join('、')}）的密钥名称齐全`
}
