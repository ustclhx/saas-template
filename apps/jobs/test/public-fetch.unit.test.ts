import type { LookupAddress } from 'node:dns'
import { expect, it } from 'vitest'
import { isPublicAddress, publicFetch, publicLookup } from '../src/node/public-fetch.ts'

it('只把公网地址当作公网', () => {
  for (const address of ['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111'])
    expect(isPublicAddress(address), address).toBe(true)
  for (const address of [
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    '::',
    'fd00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '64:ff9b::a00:1',
    // IANA 特殊用途网段：文档、基准测试、6to4、Teredo 等都不是全局可路由
    '3fff::1',
    '2001:db8::1',
    '2002:a00:1::1',
    '2001::1',
    '198.51.100.7',
    '192.0.2.1',
    '203.0.113.9',
    '198.18.0.1',
    '240.0.0.1',
    '255.255.255.255',
    'not-an-ip',
  ])
    expect(isPublicAddress(address), address).toBe(false)
})

const resolver =
  (addresses: LookupAddress[]) =>
  (
    _host: string,
    _options: { all: true },
    callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
  ) =>
    callback(null, addresses)

it('解析结果里任一地址不是公网就拒绝，只把校验过的地址交给连接', async () => {
  const lookupOf = (addresses: LookupAddress[], all = false) =>
    new Promise<{ error: Error | null; address: unknown }>((done) =>
      publicLookup(resolver(addresses))('hooks.example.com', { all }, (error, address) =>
        done({ error, address }),
      ),
    )
  expect(await lookupOf([{ address: '93.184.216.34', family: 4 }])).toEqual({
    error: null,
    address: '93.184.216.34',
  })
  const mixed = await lookupOf([
    { address: '93.184.216.34', family: 4 },
    { address: '10.0.0.5', family: 4 },
  ])
  expect(mixed.error?.name).toBe('NonPublicAddressError')
  expect((await lookupOf([])).error?.name).toBe('NonPublicAddressError')
})

it('解析到内网时整个请求被拒，不发出连接', async () => {
  await expect(
    publicFetch(
      'https://hooks.example.com/x',
      { method: 'POST', body: '{}' },
      resolver([{ address: '169.254.169.254', family: 4 }]),
    ),
  ).rejects.toMatchObject({ name: 'NonPublicAddressError' })
  await expect(publicFetch('https://127.0.0.1/x')).rejects.toMatchObject({
    name: 'NonPublicAddressError',
  })
  await expect(publicFetch('http://hooks.example.com/x')).rejects.toThrow('Only HTTPS')
})
