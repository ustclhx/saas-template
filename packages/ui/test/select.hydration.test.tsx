import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Select, SelectContent, SelectItem, SelectTrigger } from '../src/components/select.tsx'

const field = (
  <Select name="status" defaultValue="a">
    <SelectTrigger placeholder="pick" valueLabel="Alpha" aria-label="pick" />
    <SelectContent>
      <SelectItem index={0} value="a">
        Alpha
      </SelectItem>
    </SelectContent>
  </Select>
)

// 水合前点击触发器没有任何效果：服务端输出里触发器必须是禁用的，隐藏的原生 select 仍随表单提交
describe('Select 水合前', () => {
  it('触发器禁用，表单值不丢', () => {
    const html = renderToString(field)
    expect(html).toMatch(/<button[^>]*role="combobox"[^>]*disabled/)
    expect(html).toContain('name="status"')
    expect(html).not.toMatch(/<select[^>]*disabled/)
  })
})
