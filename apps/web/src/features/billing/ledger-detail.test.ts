import { describe, expect, it } from 'vitest'
import { creditSource, ledgerDetail, usageLabel } from './ledger-detail.ts'

describe('积分说明只给已知值', () => {
  it.each(['signup', 'daily', 'purchase', 'ai_message', 'agent_turn'])('保留已知值 %s', (value) => {
    expect(ledgerDetail(value)).toBe(value)
  })
  it.each([null, undefined, '', 'constructor', 'toString', '__proto__', 'workspace-private-ref'])(
    '未知、空值与内建属性名 %s 一律为 null',
    (value) => {
      expect(ledgerDetail(value)).toBeNull()
      expect(creditSource(value)).toBeNull()
    },
  )
  it('消耗用途不是批次来源', () => {
    expect(creditSource('ai_message')).toBeNull()
  })
})

describe('usageLabel', () => {
  const labels = { signup: () => 'Signup bonus' }
  it('已知键取文案', () => expect(usageLabel(labels, 'signup')).toBe('Signup bonus'))
  it.each([null, undefined, '', 'constructor', 'hasOwnProperty', 'ai_message'])(
    '%s 显示「—」，不显示内部值',
    (value) => expect(usageLabel(labels, value)).toBe('—'),
  )
})
