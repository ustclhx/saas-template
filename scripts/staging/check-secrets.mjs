import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { isMain } from '../lib/is-main.mjs'
import { stagingPresence } from '../production/staging-presence.mjs'

const execFileAsync = promisify(execFile)
const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const paymentSecrets = [
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'PAYPAL_CLIENT_ID',
  'PAYPAL_CLIENT_SECRET',
  'PAYPAL_WEBHOOK_ID',
]
// RESEND_API_KEY 只有 EMAIL_TRANSPORT=resend 需要；log 与 cloudflare 通道不缺它，所以只列为可选。
const optionalSecrets = ['RESEND_API_KEY', 'AI_GATEWAY_TOKEN', 'SENTRY_DSN']
const webOnlyOptionalSecrets = ['INDEXNOW_KEY', 'INDEXNOW_KEYS']
// 缺少时仅文件签名入口返回 503，不阻断认证、营销页和不需要 S3 的清理 Cron。
const storageSecrets = ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY']

export const secretRequirements = {
  web: {
    required: [
      'BETTER_AUTH_SECRET',
      'TURNSTILE_SECRET_KEY',
      'GOOGLE_CLIENT_ID',
      'GOOGLE_CLIENT_SECRET',
      'GITHUB_CLIENT_ID',
      'GITHUB_CLIENT_SECRET',
      ...paymentSecrets,
    ],
    optional: [...optionalSecrets, ...storageSecrets, ...webOnlyOptionalSecrets],
  },
  jobs: { required: paymentSecrets, optional: optionalSecrets },
}

async function listSecrets(worker, environment) {
  const { stdout } = await execFileAsync(
    'pnpm',
    [
      '--filter',
      `@saas/${worker}`,
      'exec',
      'wrangler',
      'secret',
      'list',
      '--env',
      environment,
      '--format',
      'json',
    ],
    {
      cwd: repoRoot,
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
      timeout: 60_000,
    },
  )
  return JSON.parse(stdout)
}

/**
 * 要核对的环境：显式 --env 优先；否则带预发的仓库默认 staging，不带预发的默认 production
 * （带预发与否用发布门禁同一个判断 stagingPresence）。
 */
export function resolveEnvironment(argv = [], hasStaging = () => stagingPresence()) {
  const { values } = parseArgs({ args: argv, options: { env: { type: 'string' } } })
  if (values.env !== undefined) {
    if (!/^[a-z][a-z0-9-]*$/.test(values.env)) throw new Error(`--env 无效：${values.env}`)
    return values.env
  }
  return hasStaging() ? 'staging' : 'production'
}

export async function checkSecrets({
  environment = 'staging',
  list = listSecrets,
  write = console.log,
  error = console.error,
} = {}) {
  let exitCode = 0
  for (const [worker, requirements] of Object.entries(secretRequirements)) {
    let names
    try {
      const secrets = await list(worker, environment)
      if (!Array.isArray(secrets) || secrets.some((secret) => typeof secret?.name !== 'string')) {
        throw new Error('Invalid secret list')
      }
      names = new Set(secrets.map((secret) => secret.name))
    } catch {
      // Wrangler 的错误可能携带认证或网络信息，只报告固定的失败提示。
      error(`${worker}: secret list failed`)
      exitCode = 1
      continue
    }
    for (const category of ['required', 'optional']) {
      for (const name of requirements[category]) {
        if (names.has(name)) continue
        write(`${worker} ${category}: ${name}`)
        if (category === 'required') exitCode = 1
      }
    }
  }
  return exitCode
}

if (isMain(import.meta.url)) {
  const environment = resolveEnvironment(process.argv.slice(2))
  console.log(`env: ${environment}`)
  process.exitCode = await checkSecrets({ environment })
}
