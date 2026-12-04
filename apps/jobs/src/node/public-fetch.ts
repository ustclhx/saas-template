// 自托管出站请求只连公网地址：运营通知的通用 webhook 地址由管理员填写，设置校验只能看域名外观，
// 域名仍可能解析到本机、内网或云厂商元数据地址。这里在建立连接时自己解析域名，只用通过校验的地址连接
// （连接用的就是校验过的地址，不会二次解析），任何一个地址不是公网时拒绝整个请求。
// Cloudflare 上的 Worker 出站请求经 Cloudflare 网络发出，不在部署主机的内网，不走这里。
import { lookup as dnsLookup, type LookupAddress } from 'node:dns'
import { request } from 'node:https'
import { BlockList, isIP } from 'node:net'

/** 非公网地址段：本机、私网、链路本地、运营商级 NAT、保留与文档地址、组播，以及映射到这些地址的 IPv6 */
const blocked = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  blocked.addSubnet(network, prefix, 'ipv4')
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const)
  blocked.addSubnet(network, prefix, 'ipv6')

/** 地址是否为公网地址；IPv4 映射地址按内嵌的 IPv4 判断，NAT64 等内嵌 IPv4 的 IPv6 地址段整段拒绝 */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 0) return false
  // IPv4 映射地址（::ffff:a.b.c.d）按内嵌的 IPv4 判断；BlockList 不能直接登记这一段，
  // 否则检查任何 IPv4 地址都会命中
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1]
  if (mapped) return isPublicAddress(mapped)
  if (family === 6 && /^::ffff:/i.test(address)) return false
  return !blocked.check(address, family === 4 ? 'ipv4' : 'ipv6')
}

export class NonPublicAddressError extends Error {
  override name = 'NonPublicAddressError'
}

type Lookup = (
  hostname: string,
  options: { all: true },
  callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void

/** 解析全部地址，任何一个不是公网就拒绝；只把校验过的地址交给连接 */
export function publicLookup(resolve: Lookup = dnsLookup as unknown as Lookup) {
  return (
    hostname: string,
    options: { all?: boolean },
    callback: (
      error: NodeJS.ErrnoException | null,
      address: string | LookupAddress[],
      family?: number,
    ) => void,
  ) => {
    resolve(hostname, { all: true }, (error, addresses) => {
      if (error) return callback(error, '')
      const rejected =
        !addresses.length || addresses.some(({ address }) => !isPublicAddress(address))
      if (rejected)
        return callback(new NonPublicAddressError('Host does not resolve to a public address'), '')
      if (options.all) return callback(null, addresses)
      const [first] = addresses
      callback(null, first?.address ?? '', first?.family)
    })
  }
}

/**
 * 只连公网地址的 HTTPS POST，返回标准 Response。不跟随跳转（与 fetch 的 redirect: 'manual' 一致，3xx 由调用方按失败处理）。
 * 只实现运营通知需要的部分：method、headers、字符串 body 与 signal。
 */
export function publicFetch(
  input: string | URL,
  init: {
    method?: string
    headers?: Record<string, string>
    body?: string
    signal?: AbortSignal
  } = {},
  resolve?: Lookup,
): Promise<Response> {
  const url = new URL(input)
  if (url.protocol !== 'https:') return Promise.reject(new Error('Only HTTPS is allowed'))
  // 主机是 IP 字面量时不经过 lookup，直接按地址校验
  const literal = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(literal) && !isPublicAddress(literal))
    return Promise.reject(new NonPublicAddressError('Host is not a public address'))
  return new Promise((done, fail) => {
    const req = request(
      url,
      {
        method: init.method ?? 'GET',
        headers: init.headers,
        lookup: publicLookup(resolve) as never,
        signal: init.signal,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('error', fail)
        res.on('end', () => {
          const headers = new Headers()
          for (const [key, value] of Object.entries(res.headers))
            if (value !== undefined)
              headers.set(key, Array.isArray(value) ? value.join(', ') : value)
          const status = res.statusCode ?? 0
          if (status < 200 || status > 599)
            return fail(new Error(`Unexpected HTTP status ${status}`))
          // Response 不允许给 1xx/204/304 这类状态附带正文
          const body = [101, 204, 205, 304].includes(status) ? null : Buffer.concat(chunks)
          done(new Response(body, { status, headers }))
        })
      },
    )
    req.on('error', fail)
    req.end(init.body)
  })
}
