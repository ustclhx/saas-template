import { expect, it } from 'vitest'
import { indexNowKey } from './indexnow.ts'

it('合格的密钥去掉首尾空白后可用；未配置或不合协议格式时没有可用密钥', () => {
  expect(indexNowKey({ INDEXNOW_KEY: ' site-a-key-0001\n' })).toBe('site-a-key-0001')
  for (const key of [undefined, '', '  ', 'short', 'has/slash/inside', 'a'.repeat(129)])
    expect(indexNowKey({ INDEXNOW_KEY: key })).toBeUndefined()
})
