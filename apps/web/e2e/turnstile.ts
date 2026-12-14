import type { Page } from '@playwright/test'

/**
 * 默认用本地桩替换 Turnstile 的浏览器脚本，浏览器不访问外部服务：桩立即回调 Cloudflare 测试 site key
 * 产生的假令牌 `XXXX.DUMMY.TOKEN.XXXX`。服务端照常带 .dev.vars 中的测试 secret 校验令牌，本地 e2e 的
 * dev 服务器在 Worker 内拦截 siteverify 并按测试 secret 的语义作答（siteverify-fixture.ts）。
 * 设 `E2E_REAL_TURNSTILE=1` 时加载真实脚本（官方测试 site key，始终通过），服务端也连真实 siteverify。
 */
export const DUMMY_TURNSTILE_TOKEN = 'XXXX.DUMMY.TOKEN.XXXX'

/**
 * 让 Worker 内的拦截（siteverify-worker.ts）模拟校验服务故障的令牌，行为见该文件
 * （update-turnstile-unavailable design D7）。只在本地 e2e 的 dev 服务器中有意义。
 */
export const SITEVERIFY_BRANCH_TOKENS = {
  hang: 'E2E.SITEVERIFY.HANG',
  network: 'E2E.SITEVERIFY.NETWORK',
  http500: 'E2E.SITEVERIFY.HTTP500',
  reject: 'E2E.SITEVERIFY.REJECT',
} as const
export type SiteverifyBranch = keyof typeof SITEVERIFY_BRANCH_TOKENS

// 每次回调（首次渲染与每次 reset）依次取出 tokens 中的一个，取完后回调假令牌。
// 是否回调在定时器里判断：小组件在定时器触发前被移除（如 StrictMode 重新挂载）时不消耗队列。
const stub = (
  tokens: readonly string[],
  failRenders: Readonly<Record<string, readonly number[]>>,
) => `
(() => {
  const widgets = new Map()
  const queue = ${JSON.stringify(tokens)}
  const failRenders = ${JSON.stringify(failRenders)}
  const renders = {}
  let next = 0
  const issue = (id) => {
    setTimeout(() => {
      const w = widgets.get(id)
      if (w && w.fail) w['error-callback']()
      else if (w) w.callback(queue.length > 0 ? queue.shift() : ${JSON.stringify(DUMMY_TURNSTILE_TOKEN)})
    }, 50)
  }
  window.turnstile = {
    render(container, options) {
      const id = String(++next)
      renders[options.action] = (renders[options.action] ?? 0) + 1
      const fail = (failRenders[options.action] ?? []).includes(renders[options.action])
      widgets.set(id, { ...options, fail })
      container.setAttribute('data-turnstile-stub', id)
      issue(id)
      return id
    },
    reset(id) { issue(id) },
    remove(id) { widgets.delete(id) },
  }
})()
`

/**
 * `failRenders`：按动作名列出第几次渲染（从 1 数）的小组件改为回调 error-callback，模拟加载或验证失败。
 * `tokens`：先依次发出这些令牌（例如 SITEVERIFY_BRANCH_TOKENS 中的故障令牌），每次 `reset()` 换下一个，
 * 用完后恢复为假令牌，用来测「失败 → 换新令牌 → 成功」。同一页面再次调用时以后一次为准。
 */
export async function stubTurnstile(
  page: Page,
  options: {
    tokens?: readonly string[]
    failRenders?: Readonly<Record<string, readonly number[]>>
  } = {},
) {
  if (process.env.E2E_REAL_TURNSTILE === '1') return
  const body = stub(options.tokens ?? [], options.failRenders ?? {})
  await page.route('https://challenges.cloudflare.com/turnstile/v0/api.js*', (route) =>
    route.fulfill({ contentType: 'text/javascript', body }),
  )
}
