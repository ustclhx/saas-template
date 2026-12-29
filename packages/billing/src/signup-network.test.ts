import { describe, expect, it } from 'vitest'
import { networkPrefix, signupNetworkHash } from './signup-network.ts'

describe('网段归并', () => {
  it('IPv4 取 /24，映射到 IPv6 的写法归到同一网段', () => {
    for (const ip of [
      '198.51.100.7',
      ' 198.51.100.250 ',
      '::ffff:198.51.100.9',
      '::FFFF:c633:6401',
      '0:0:0:0:0:ffff:198.51.100.1',
    ])
      expect(networkPrefix(ip)).toBe('v4:198.51.100')
    expect(networkPrefix('198.51.101.7')).toBe('v4:198.51.101')
  })

  it('IPv6 取 /64，压缩与大小写写法一致', () => {
    for (const ip of [
      '2001:db8:1:2::1',
      '2001:0DB8:0001:0002:abcd:ef01:2345:6789',
      '2001:db8:1:2:0:0:0:0',
      '2001:db8:1:2::192.0.2.1',
    ])
      expect(networkPrefix(ip)).toBe('v6:2001:db8:1:2')
    expect(networkPrefix('2001:db8:1:3::1')).toBe('v6:2001:db8:1:3')
    expect(networkPrefix('::1')).toBe('v6:0:0:0:0')
  })

  it.each([
    null,
    undefined,
    '',
    'unknown',
    '198.51.100',
    '198.51.100.256',
    '198.51.100.07',
    '198.51.100.7:443',
    '198.51.100.7, 203.0.113.1',
    '[2001:db8::1]',
    'fe80::1%en0',
    '2001:db8::1::2',
    '2001:db8:1:2:3:4:5',
    '1:2:3:4:5:6:7:8:9',
    '1:2:3:4:5:6:7::8',
    '::ffff:198.51.100.999',
  ])('不能识别的地址返回 null：%s', (ip) => {
    // 「::」至少代表一组，1:2:3:4:5:6:7::8 已满 8 组
    expect(networkPrefix(ip)).toBeNull()
  })
})

describe('网段摘要', () => {
  it('同网段相同、异网段与异密钥不同，不含原地址', async () => {
    const hash = await signupNetworkHash('secret-a', '198.51.100.7')
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    expect(await signupNetworkHash('secret-a', '::ffff:198.51.100.200')).toBe(hash)
    expect(await signupNetworkHash('secret-a', '198.51.101.7')).not.toBe(hash)
    expect(await signupNetworkHash('secret-b', '198.51.100.7')).not.toBe(hash)
  })

  it('取不到网络或没有密钥时为 null', async () => {
    expect(await signupNetworkHash('secret-a', null)).toBeNull()
    expect(await signupNetworkHash('', '198.51.100.7')).toBeNull()
  })
})
