import { expect, it } from 'vitest'
import { indexNowKey } from './indexnow.ts'

const A = 'site-a-key-0001'
const B = 'site-b-key-0002'

it('单站用 INDEXNOW_KEY（去首尾空白）；登记的域名只用自己的密钥，未登记的用 INDEXNOW_KEY', () => {
  expect(indexNowKey({ INDEXNOW_KEY: ` ${A}\n` }, 'a.example')).toBe(A)
  const env = { INDEXNOW_KEY: A, INDEXNOW_KEYS: `www.B.example=${B}` }
  expect(indexNowKey(env, 'b.example:443')).toBe(B)
  expect(indexNowKey(env, 'a.example')).toBe(A)
  expect(indexNowKey({ INDEXNOW_KEYS: `b.example=${B}` }, 'a.example')).toBeUndefined()
})

it('未配置、映射写错或密钥不合协议格式时没有可用密钥', () => {
  for (const env of [
    {},
    { INDEXNOW_KEY: '', INDEXNOW_KEYS: '' },
    { INDEXNOW_KEY: '  ' },
    { INDEXNOW_KEY: 'short' },
    { INDEXNOW_KEY: 'has/slash/inside' },
    { INDEXNOW_KEY: 'a'.repeat(129) },
    { INDEXNOW_KEY: A, INDEXNOW_KEYS: 'bad' },
    { INDEXNOW_KEY: A, INDEXNOW_KEYS: 'a.example=short' },
  ])
    expect(indexNowKey(env, 'a.example')).toBeUndefined()
})
