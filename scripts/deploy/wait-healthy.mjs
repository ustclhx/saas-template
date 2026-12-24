import { setTimeout as sleep } from 'node:timers/promises'
import { isMain } from '../lib/is-main.mjs'

/** 日志只写完整提交：接口正文里的其他内容一律不回显，格式不对写 invalid。 */
const shown = (version) =>
  version === null || /^[0-9a-f]{40}$/.test(version) ? version : 'invalid'

/**
 * 等健康接口返回 200、数据库可用且版本等于本次提交。`front` 为 true 时还要求前置 Worker 的版本（body.front.version）相同；
 * 前置总在主 Worker 之后更新的那一步才传它，旧结构与「只部署了主 Worker」时不传。
 */
export async function waitHealthy(
  url,
  expectedVersion,
  {
    intervalMs = 5_000,
    timeoutMs = 180_000,
    // 单次请求时限默认等于轮询间隔；与间隔分开，便于测试用短间隔而不让冷启动的首个请求被提前中止（#212）
    requestTimeoutMs = intervalMs,
    front = false,
    fetch = globalThis.fetch,
    write = console.error,
  } = {},
) {
  const deadline = performance.now() + timeoutMs
  let mainReady = false
  while (performance.now() < deadline) {
    const started = performance.now()
    let status = null
    let version = null
    let frontVersion = null
    let healthy = false
    try {
      // 单次请求也受总时限约束，避免无响应的端点使发布无限等待。
      const response = await fetch(url, {
        signal: AbortSignal.timeout(
          Math.max(1, Math.ceil(Math.min(requestTimeoutMs, deadline - started))),
        ),
        redirect: 'error',
      })
      status = response.status
      const body = await response.json()
      version = typeof body?.version === 'string' ? body.version : null
      frontVersion = typeof body?.front?.version === 'string' ? body.front.version : null
      mainReady = status === 200 && body?.db?.status === 'up' && version === expectedVersion
      healthy = mainReady && (!front || frontVersion === expectedVersion)
    } catch {
      mainReady = false
      // 不输出网络异常、URL 或响应正文，避免泄漏数据库与认证信息。
    }
    if (healthy) return 0
    write(
      JSON.stringify({
        status,
        version: shown(version),
        ...(front && { front: shown(frontVersion) }),
      }),
    )
    const delay = Math.min(intervalMs - (performance.now() - started), deadline - performance.now())
    if (delay > 0) await sleep(delay)
  }
  if (front && mainReady)
    write(
      '::error::主 Worker 已是本次提交，但健康接口回报的前置 Worker 版本不是：检查前置是否部署成功、公开地址是否归前置',
    )
  return 1
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2)
  const [url, expectedVersion] = args.filter((arg) => arg !== '--front')
  if (!url || !expectedVersion) {
    console.error(
      'Usage: node scripts/deploy/wait-healthy.mjs <health URL> <expected version> [--front]',
    )
    process.exitCode = 1
  } else {
    process.exitCode = await waitHealthy(url, expectedVersion, { front: args.includes('--front') })
  }
}
