import {
  DUMMY_TURNSTILE_TOKEN,
  SITEVERIFY_BRANCH_TOKENS,
  type SiteverifyBranch,
} from './turnstile.ts'

/**
 * 只由 siteverify-fixture.ts 注入到本地 e2e 的 Worker 中执行：拦截对 Turnstile siteverify 的请求，
 * 在 Worker 内按 Cloudflare 测试 secret 的语义作答——测试 site key 产生的假令牌通过，其他令牌被拒。
 * 服务端仍然读取请求头里的令牌、真实调用 checkTurnstile 并走 403 / 503 分支，只是结果不再取决于外网。
 * 其他请求原样放行。
 *
 * 约定的分支令牌（turnstile.ts 的 SITEVERIFY_BRANCH_TOKENS，update-turnstile-unavailable design D7）
 * 模拟校验服务的各种故障：
 * - hang：不作答，等调用方的 `init.signal` 触发后按它的原因拒绝（与真实 fetch 相同），走真实的 8 s 超时；
 * - network：抛 TypeError，相当于连接失败；
 * - http500：返回 HTTP 500；
 * - reject：`success: false` 加 `invalid-input-response`，与其他非假令牌相同，只是日志里写明分支。
 *
 * 每次作答在 dev 服务器日志里留一行 `[e2e] siteverify fixture {...}`（普通令牌记 `success`，分支令牌记
 * `branch`），auth.spec.ts 据此确认拦截生效。
 */
const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
const installed = Symbol.for('saas.e2e.siteverify-fixture')
const scope = globalThis as typeof globalThis & { [installed]?: true }
const branches = new Map(
  Object.entries(SITEVERIFY_BRANCH_TOKENS).map(([branch, token]) => [
    token as string,
    branch as SiteverifyBranch,
  ]),
)

function hang(signal: AbortSignal | null | undefined) {
  // 没有 signal 时一直挂起：正是产品代码漏掉超时时会出现的现象，用例会因等不到响应而失败
  return new Promise<Response>((_resolve, reject) => {
    if (!signal) return
    const abort = () => reject(signal.reason ?? new DOMException('aborted', 'AbortError'))
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  })
}

if (!scope[installed]) {
  scope[installed] = true
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    // 先只看地址：其他请求的 body 可能是流，不能为判断地址而构造 Request 消费它
    const url = input instanceof Request ? input.url : String(input)
    if (url !== SITEVERIFY_URL) return originalFetch(input, init)
    const request = new Request(input, init)
    const form = await request.formData()
    const secret = form.get('secret')
    const response = form.get('response')
    const branch = typeof response === 'string' ? branches.get(response) : undefined
    if (branch) {
      console.log(`[e2e] siteverify fixture ${JSON.stringify({ branch })}`)
      switch (branch) {
        case 'hang':
          return hang(init?.signal ?? (input instanceof Request ? input.signal : undefined))
        case 'network':
          throw new TypeError('fetch failed')
        case 'http500':
          return new Response('internal error', { status: 500 })
        case 'reject':
          return Response.json({ success: false, 'error-codes': ['invalid-input-response'] })
      }
    }
    const success =
      typeof secret === 'string' && secret !== '' && response === DUMMY_TURNSTILE_TOKEN
    console.log(`[e2e] siteverify fixture ${JSON.stringify({ success })}`)
    return Response.json(
      success
        ? { success, hostname: 'localhost' }
        : { success, 'error-codes': ['invalid-input-response'] },
    )
  }
}
