import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { hydrateRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Select, SelectContent, SelectItem, SelectTrigger, UiRoot } from '../src/index.ts'

// happy-dom 的原生动画取消会抛 AbortError：与 fluid.test.tsx 一样去掉 animate，让 motion 走非原生路径
Reflect.deleteProperty(Element.prototype, 'animate')
Element.prototype.scrollIntoView ??= () => {}
Element.prototype.hasPointerCapture ??= () => false
Element.prototype.setPointerCapture ??= () => {}

const frame = () => act(() => new Promise((resolve) => requestAnimationFrame(() => resolve(null))))

const onValueChange = vi.fn()
const field = (
  <UiRoot>
    <Select name="pick" defaultValue="a" onValueChange={onValueChange}>
      <SelectTrigger placeholder="pick" valueLabel="Alpha" aria-label="pick" />
      <SelectContent>
        <SelectItem index={0} value="a">
          Alpha
        </SelectItem>
        <SelectItem index={1} value="b">
          Beta
        </SelectItem>
      </SelectContent>
    </Select>
  </UiRoot>
)

afterEach(() => {
  cleanup()
  onValueChange.mockClear()
  document.body.innerHTML = ''
})

// 水合前点击触发器没有任何效果：服务端输出里触发器必须是禁用的，水合后才可用
describe('Select 水合', () => {
  it('服务端输出的触发器禁用；水合后可用，能选中并得到正确的值', async () => {
    const container = document.createElement('div')
    document.body.append(container)
    container.innerHTML = renderToString(field)
    expect(screen.getByRole('combobox', { name: 'pick' }).hasAttribute('disabled')).toBe(true)

    let root: ReturnType<typeof hydrateRoot> | undefined
    await act(async () => {
      root = hydrateRoot(container, field)
    })
    const trigger = screen.getByRole('combobox', { name: 'pick' })
    await waitFor(() => expect(trigger.hasAttribute('disabled')).toBe(false))

    trigger.focus()
    fireEvent.keyDown(trigger, { key: 'Enter' })
    const option = await screen.findByRole('option', { name: 'Beta' })
    fireEvent.click(option)
    await waitFor(() => expect(onValueChange).toHaveBeenCalledWith('b'))
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    await frame()
    await act(async () => root?.unmount())
  })
})
