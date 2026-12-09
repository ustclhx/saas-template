// 自托管出站请求只连公网地址：运营通知的通用 webhook 地址由管理员填写，设置校验只能看域名外观，
// 域名仍可能解析到本机、内网或云厂商元数据地址。这里在建立连接时自己解析域名，只用通过校验的地址连接
// （连接用的就是校验过的地址，不会二次解析），任何一个地址不是公网时拒绝整个请求。
// Cloudflare 上不走这里：Workers 的出站代理只放行发往公网服务或本区域源站的请求，不放行本机或内网的内部服务
// （https://developers.cloudflare.com/workers/reference/security-model/ ，2026-12-04 核对；文档未逐一列出网段）。
import { lookup as dnsLookup, type LookupAddress } from 'node:dns'
import { request } from 'node:https'
import { BlockList, isIP } from 'node:net'

/**
 * 判定依据 IANA 特殊用途地址登记表（2026-12-04 核对）：
 * https://www.iana.org/assignments/iana-ipv4-special-registry/iana-ipv4-special-registry.xhtml
 * https://www.iana.org/assignments/iana-ipv6-special-registry/iana-ipv6-special-registry.xhtml
 * IPv4 拒绝登记表里全部段（含少数标为全球可达的协议专用段，webhook 不会用到）以及组播 224.0.0.0/4。
 * IPv6 只接受全球单播 2000::/3，再拒绝其中的特殊用途段；2000::/3 之外（本机、映射、NAT64、唯一本地、
 * 链路本地、组播、SRv6 等）一律拒绝，以后新登记的段也默认在外。
 */
const blockedV4 = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.31.196.0', 24],
  ['192.52.193.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['192.175.48.0', 24],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  blockedV4.addSubnet(network, prefix, 'ipv4')

const globalUnicastV6 = new BlockList()
globalUnicastV6.addSubnet('2000::', 3, 'ipv6')
const blockedV6 = new BlockList()
for (const [network, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['2620:4f:8000::', 48],
  ['3fff::', 20],
] as const)
  blockedV6.addSubnet(network, prefix, 'ipv6')

/** 地址是否为全球可达的公网地址；IPv4 映射地址按内嵌的 IPv4 判断 */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 0) return false
  if (family === 4) return !blockedV4.check(address, 'ipv4')
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1]
  if (mapped) return isPublicAddress(mapped)
  return globalUnicastV6.check(address, 'ipv6') && !blockedV6.check(address, 'ipv6')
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
 * 只连公网地址的 HTTPS POST，返回标准 Response（只有状态码和响应头，不读响应体）。不跟随跳转（与 fetch 的
 * redirect: 'manual' 一致，3xx 由调用方按失败处理）。只实现通用 webhook 需要的部分：method、headers、字符串 body 与 signal。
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
        // 收到响应头就按状态码定结果并释放响应流：通用 webhook 只看状态码，
        // 不能因为对方迟迟不结束响应体（如 401 后挂着）而把配置错误拖成超时重试
        const headers = new Headers()
        for (const [key, value] of Object.entries(res.headers))
          if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value)
        const status = res.statusCode ?? 0
        res.destroy()
        if (status < 200 || status > 599) return fail(new Error(`Unexpected HTTP status ${status}`))
        done(new Response(null, { status, headers }))
      },
    )
    req.on('error', fail)
    req.end(init.body)
  })
}
