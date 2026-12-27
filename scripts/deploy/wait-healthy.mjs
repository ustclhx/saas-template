import dns from 'node:dns/promises'
import { isIP } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { isMain } from '../lib/is-main.mjs'

/** 证书还没签发时的握手与校验错误码 */
const CERTIFICATE_ERROR = /^(?:ERR_SSL_|ERR_TLS_CERT_|CERT_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_)/

/**
 * 域名在它的权威 DNS 上是否已有记录。直接问权威服务器：Cloudflare 的「没有这个域名」会被公共与系统 DNS
 * 缓存 30 分钟（SOA 的最小 TTL 为 1800 秒），刚绑定的域名先用系统 DNS 问早了，记录建好后还要等缓存过期。
 * 只有权威明确回答不存在才算没有；问不到（本机代理、不通 53 端口）时交给正常请求判断。
 */
export async function hasDnsRecord(
  host,
  { resolveNs = dns.resolveNs, resolve4 = dns.resolve4 } = {},
) {
  if (isIP(host) || !host.includes('.')) return true
  try {
    const labels = host.split('.')
    let servers = []
    for (let i = 1; i < labels.length - 1 && !servers.length; i += 1)
      servers = await resolveNs(labels.slice(i).join('.')).catch(() => [])
    const addresses = (await Promise.all(servers.map((name) => resolve4(name)))).flat()
    if (!addresses.length) return true
    const resolver = new dns.Resolver({ timeout: 2_000, tries: 1 })
    resolver.setServers(addresses)
    await resolver.resolve4(host)
    return true
  } catch (error) {
    return error?.code !== 'ENOTFOUND'
  }
}

/**
 * 等健康接口返回 200、数据库可用且版本等于本次提交。
 * 新绑定的自定义域名要等 DNS 记录和证书生效：这段时间不占 `timeoutMs`，另以 `bindingTimeoutMs` 为上限；
 * 日志的 address 写明卡在哪一步，与「地址已通、版本还是旧的」分开。
 */
export async function waitHealthy(
  url,
  expectedVersion,
  {
    intervalMs = 5_000,
    timeoutMs = 180_000,
    // 单次请求时限默认等于轮询间隔；与间隔分开，便于测试用短间隔而不让冷启动的首个请求被提前中止（#212）
    requestTimeoutMs = intervalMs,
    bindingTimeoutMs = 900_000,
    hasRecord = hasDnsRecord,
    fetch = globalThis.fetch,
    write = console.error,
  } = {},
) {
  const bindingDeadline = performance.now() + bindingTimeoutMs
  let deadline = performance.now() + timeoutMs
  let recorded = false
  while (performance.now() < deadline) {
    const started = performance.now()
    let status = null
    let version = null
    let healthy = false
    let address
    try {
      recorded ||= await hasRecord(new URL(url).hostname)
      if (!recorded) throw Object.assign(new Error('no DNS record'), { code: 'ENOTFOUND' })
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
      healthy = status === 200 && body?.db?.status === 'up' && version === expectedVersion
    } catch (error) {
      // 不输出网络异常、URL 或响应正文，避免泄漏数据库与认证信息。
      const code = error?.cause?.code ?? error?.code ?? ''
      if (code === 'ENOTFOUND') address = 'no-dns'
      else if (CERTIFICATE_ERROR.test(code)) address = 'no-certificate'
      // 每次确认域名还没生效就把期限往后推，生效后仍有完整的 timeoutMs 等新版本
      if (address)
        deadline = Math.max(deadline, Math.min(performance.now() + timeoutMs, bindingDeadline))
    }
    if (healthy) return 0
    write(JSON.stringify({ status, version, address }))
    const delay = Math.min(intervalMs - (performance.now() - started), deadline - performance.now())
    if (delay > 0) await sleep(delay)
  }
  return 1
}

if (isMain(import.meta.url)) {
  const [url, expectedVersion] = process.argv.slice(2)
  if (!url || !expectedVersion) {
    console.error('Usage: node scripts/deploy/wait-healthy.mjs <health URL> <expected version>')
    process.exitCode = 1
  } else {
    process.exitCode = await waitHealthy(url, expectedVersion)
  }
}
