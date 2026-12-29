/**
 * 同网络限领用的网段摘要：IPv4 取 /24，IPv6 取 /64，再做带密钥的摘要，不保存也不返回访客 IP 或网段。
 * 无法识别的地址（空、多个地址、带端口或区域标识）返回 null，由调用方按「取不到网络」处理。
 */

function ipv4Octets(value: string): number[] | null {
  const parts = value.split('.')
  if (parts.length !== 4 || !parts.every((part) => /^(?:0|[1-9]\d{0,2})$/.test(part))) return null
  const octets = parts.map(Number)
  return octets.every((octet) => octet <= 255) ? octets : null
}

function ipv6Groups(value: string): number[] | null {
  let text = value.toLowerCase()
  // 末尾的点分 IPv4（::ffff:192.0.2.1）换成两组十六进制
  const tail = text.slice(text.lastIndexOf(':') + 1)
  if (tail.includes('.')) {
    const octets = ipv4Octets(tail)
    if (!octets) return null
    const [a = 0, b = 0, c = 0, d = 0] = octets
    text = `${text.slice(0, -tail.length)}${(a * 256 + b).toString(16)}:${(c * 256 + d).toString(16)}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  const [head = [], rest = []] = halves.map((half) => (half === '' ? [] : half.split(':')))
  const missing = 8 - head.length - rest.length
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null
  const groups = [...head, ...Array<string>(missing).fill('0'), ...rest]
  if (!groups.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return null
  return groups.map((group) => Number.parseInt(group, 16))
}

/** 归并后的网段；仅供摘要与测试使用，不要写进日志或数据库 */
export function networkPrefix(ip: string | null | undefined): string | null {
  const value = ip?.trim()
  if (!value) return null
  const v4 = ipv4Octets(value)
  if (v4) return `v4:${v4.slice(0, 3).join('.')}`
  const groups = value.includes(':') ? ipv6Groups(value) : null
  if (!groups) return null
  // IPv4 映射的 IPv6 与对应的 IPv4 是同一个访客网络
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    const [high = 0, low = 0] = groups.slice(6)
    return `v4:${high >> 8}.${high & 255}.${low >> 8}`
  }
  return `v6:${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(':')}`
}

// 固定用途前缀：同一个站点密钥派生出的其他摘要与此互不相同。改动它等于同网络计数重新开始。
const SIGNUP_NETWORK_KEY = 'signup-bonus-network:v1:'

/** 网段的 HMAC-SHA256（64 位小写十六进制），密钥由站点已有密钥派生 */
export async function signupNetworkHash(
  secret: string,
  ip: string | null | undefined,
): Promise<string | null> {
  const prefix = networkPrefix(ip)
  if (!prefix || !secret) return null
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(`${SIGNUP_NETWORK_KEY}${secret}`),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const digest = await crypto.subtle.sign('HMAC', key, encoder.encode(prefix))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}
