import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { m } from '../../paraglide/messages.js'
import { templateConfig } from '../../server/template-config.ts'
import { RefundSection } from './refund-section.tsx'

vi.mock('@tanstack/react-router', () => ({ useRouter: () => ({ invalidate: async () => {} }) }))
vi.mock('./refund.functions.ts', () => ({ requestCustomerRefund: vi.fn() }))

const payment = {
  id: 'pay_1',
  provider: 'stripe' as const,
  amount: 499,
  currency: 'USD',
  paidAt: new Date('2026-12-01T00:00:00Z'),
  remainingRefundable: 499,
}
const render = (canSubmit: boolean, payments = [payment]) =>
  renderToStaticMarkup(
    <RefundSection
      slug="u-test"
      page={{ contactEmail: 'buyer@example.com', windowDays: 14, canSubmit, payments }}
      readOnly={false}
      pendingPayments={[]}
    />,
  )
// 静态渲染会转义撇号；提示里的客服邮箱是链接，按邮箱前后两段核对
const text = (value: string) => value.replaceAll("'", '&#x27;')
const email = templateConfig.app.supportEmail
const unavailable = m.refund_section_unavailable({ email }).split(email).map(text)

// 收款关闭（支付未配置或配置无效）时服务端退款提交一律 503：入口先关掉并说明原因，退款规则照常显示
describe('退款申请入口按收款是否可用开放', () => {
  it('收款关闭：规则仍在，提示暂不可在线申请并给可点击的客服邮箱，没有表单', () => {
    const html = render(false)
    expect(html).toContain(text(m.refund_section_window({ days: 14 })))
    for (const part of unavailable.filter(Boolean)) expect(html).toContain(part)
    expect(html).toContain(`href="mailto:${email}"`)
    expect(html).not.toContain('<form')
    // 不按提交按钮文字判断：中文提示「暂时无法在线提交退款申请」本身含有按钮文字，生成的中文项目会误判
    expect(html).not.toContain('<button')
    expect(html).not.toContain(text(m.refund_section_none()))
    expect(html).not.toContain(text(m.refund_section_contact_note()))
  })

  it('收款关闭且没有可退款付款：同样提示暂不可在线申请并给客服邮箱，没有表单', () => {
    const html = render(false, [])
    expect(html).toContain(text(m.refund_section_window({ days: 14 })))
    for (const part of unavailable.filter(Boolean)) expect(html).toContain(part)
    expect(html).toContain(`href="mailto:${email}"`)
    expect(html).not.toContain('<form')
    expect(html).not.toContain(text(m.refund_section_none()))
    expect(html).not.toContain(text(m.refund_section_contact_note()))
  })

  it('收款可用：照常显示申请表单和联系邮箱说明', () => {
    const html = render(true)
    expect(html).toContain('<form')
    expect(html).toContain(m.refund_section_submit())
    expect(html).toContain(text(m.refund_section_contact_note()))
    expect(html).not.toContain(`href="mailto:${email}"`)
  })
})
