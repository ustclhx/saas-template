import { expect, it } from 'vitest'
import { KEY_NAME_PATTERN } from './name.ts'

it('名称校验与服务端去掉首尾空白后的判断一致', () => {
  // 浏览器按整串匹配 pattern，并使用 v 标志
  const accepts = new RegExp(`^(?:${KEY_NAME_PATTERN})$`, 'v')
  for (const name of [
    'key',
    ' key ',
    'a\u2028b',
    'a\nb',
    '\u2029x',
    '',
    ' ',
    '\t\n',
    '\u3000',
    '\u2028',
  ])
    expect(accepts.test(name), JSON.stringify(name)).toBe(name.trim().length > 0)
})
