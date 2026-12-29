import { expect, it } from 'vitest'
import { INDEXNOW_KEY_RULE, indexNowKey, isReservedTextName } from './indexnow.ts'

it('合格的密钥去掉首尾空白后可用；未配置或不合协议格式时没有可用密钥', () => {
  expect(indexNowKey({ INDEXNOW_KEY: ' site-a-key-0001\n' })).toBe('site-a-key-0001')
  for (const key of [undefined, '', '  ', 'short', 'has/slash/inside', 'a'.repeat(129)])
    expect(indexNowKey({ INDEXNOW_KEY: key })).toBeUndefined()
})

it('公开的固定文件名是保留名，任何大小写都不能当密钥；只是包含它们的可以', () => {
  for (const key of ['indexnow', 'llms-full', 'security', ' LLMs-Full\n', 'SECURITY']) {
    expect(isReservedTextName(key.trim()), key).toBe(true)
    expect(indexNowKey({ INDEXNOW_KEY: key }), key).toBeUndefined()
    for (const rule of Object.values(INDEXNOW_KEY_RULE))
      expect(rule).toContain(key.trim().toLowerCase())
  }
  expect(indexNowKey({ INDEXNOW_KEY: 'llms-full-01' })).toBe('llms-full-01')
})
