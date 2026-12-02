import { DUMMY_TURNSTILE_TOKEN } from './turnstile.ts'

/**
 * 只由 siteverify-fixture.ts 注入到本地 e2e 的 Worker 中执行：拦截对 Turnstile siteverify 的请求，
 * 在 Worker 内按 Cloudflare 测试 secret 的语义作答——测试 site key 产生的假令牌通过，其他令牌被拒。
 * 服务端仍然读取请求头里的令牌、真实调用 verifyTurnstile 并走 403 分支，只是结果不再取决于外网。
 * 其他请求原样放行。
 *
 * 每次作答在 dev 服务器日志里留一行 `[e2e] siteverify fixture {...}`，auth.spec.ts 据此确认拦截生效。
 */
const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
const installed = Symbol.for('saas.e2e.siteverify-fixture')
const scope = globalThis as typeof globalThis & { [installed]?: true }

if (!scope[installed]) {
  scope[installed] = true
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    // 先只看地址：其他请求的 body 可能是流，不能为判断地址而构造 Request 消费它
    const url = input instanceof Request ? input.url : String(input)
    if (url !== SITEVERIFY_URL) return originalFetch(input, init)
    const form = await new Request(input, init).formData()
    const secret = form.get('secret')
    const success =
      typeof secret === 'string' && secret !== '' && form.get('response') === DUMMY_TURNSTILE_TOKEN
    console.log(`[e2e] siteverify fixture ${JSON.stringify({ success })}`)
    return Response.json(
      success
        ? { success, hostname: 'localhost' }
        : { success, 'error-codes': ['invalid-input-response'] },
    )
  }
}
