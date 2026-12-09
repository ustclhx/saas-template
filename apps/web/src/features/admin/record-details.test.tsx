// @vitest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { m } from '../../paraglide-admin/messages.js'
import { RecordDetails } from './record-details.tsx'

Reflect.deleteProperty(Element.prototype, 'animate')

afterEach(cleanup)

const rows = [
  { id: '019b0000-0000-7000-8000-00000000aaaa', when: '12-09 20:03' },
  { id: '019b0000-0000-7000-8000-00000000bbbb', when: '12-09 20:03' },
]

describe('详情入口的可读名称', () => {
  it('同一付款人同金额、同一分钟的两行，按钮与手机卡片的名称都不同', () => {
    render(
      <>
        {rows.map((row) => (
          <RecordDetails
            key={row.id}
            title="buyer@example.com · $20.00"
            subtitle={row.when}
            recordId={row.id}
            items={[]}
          />
        ))}
        {rows.map((row) => (
          <RecordDetails
            key={`card-${row.id}`}
            title="buyer@example.com · $20.00"
            subtitle={row.when}
            recordId={row.id}
            items={[]}
            card={{ primary: 'buyer@example.com', trailing: '$20.00' }}
          />
        ))}
      </>,
    )
    const names = screen.getAllByRole('button').map((button) => button.getAttribute('aria-label'))
    expect(names).toHaveLength(4)
    expect(new Set(names.slice(0, 2)).size).toBe(2)
    expect(new Set(names.slice(2)).size).toBe(2)
    expect(names[0]).toBe(
      m.admin_list_details_of({ name: 'buyer@example.com · $20.00 · 12-09 20:03 · 00aaaa' }),
    )
  })
})
