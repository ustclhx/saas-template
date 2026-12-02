import { cleanup, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { InputMessage } from '../src/chat.ts'
import { Tabs, TabsItem } from '../src/components/tabs.tsx'
import {
  Button,
  DropdownContent,
  DropdownMenu,
  DropdownTrigger,
  Input,
  MenuItem,
  Select,
  SelectTrigger,
} from '../src/index.ts'
import {
  SizeProvider,
  touchHitClass,
  touchHitYClass,
  touchRowClass,
} from '../src/lib/size-context.tsx'
import { cn } from '../src/lib/utils.ts'

// 触屏触控目标（openspec add-ui-touch-targets 决策 7）：jsdom 不计算媒体查询，
// 这里只断言类名；真实浏览器中的像素高度由 apps/web/e2e/touch-targets.spec.ts 断言。

Element.prototype.scrollIntoView ??= () => {}
Element.prototype.hasPointerCapture ??= () => false
Element.prototype.setPointerCapture ??= () => {}
Element.prototype.releasePointerCapture ??= () => {}
Reflect.deleteProperty(Element.prototype, 'animate')

afterEach(cleanup)

const classes = (el: Element | null) => (el?.getAttribute('class') ?? '').split(/\s+/)
const firstTag = (html: string, tag: string) =>
  new DOMParser().parseFromString(html, 'text/html').body.querySelector(tag)
const hitClasses = touchHitClass.split(' ')

describe('触屏触控目标', () => {
  it('touchHitClass 以控件为中心扩到不小于 44×44，只在粗指针下生效', () => {
    expect(hitClasses).toEqual(
      expect.arrayContaining([
        'pointer-coarse:after:absolute',
        'pointer-coarse:after:min-h-11',
        'pointer-coarse:after:min-w-11',
      ]),
    )
    expect(hitClasses.every((c) => c.startsWith('pointer-coarse:'))).toBe(true)
    expect(touchRowClass).toBe('pointer-coarse:min-h-11')
  })

  it('default 档的 Input、SelectTrigger 含触屏高度，compact 档不含', () => {
    const field = (size?: 'compact') =>
      renderToString(
        <SizeProvider size={size ?? 'default'}>
          <Input aria-label="Email" />
          <Select>
            <SelectTrigger aria-label="Plan" placeholder="Plan" />
          </Select>
        </SizeProvider>,
      )
    const normal = field()
    expect(classes(firstTag(normal, 'input'))).toContain('pointer-coarse:h-11')
    expect(classes(firstTag(normal, 'button'))).toContain('pointer-coarse:h-11')
    const compact = field('compact')
    expect(classes(firstTag(compact, 'input'))).not.toContain('pointer-coarse:h-11')
    expect(classes(firstTag(compact, 'button'))).not.toContain('pointer-coarse:h-11')
  })

  it('default 档的 Tabs 标签含触屏高度，compact 档不含', () => {
    const tab = (size: 'default' | 'compact' = 'default') => {
      const { unmount } = render(
        <Tabs selectedIndex={0} onSelect={() => {}} size={size}>
          <TabsItem index={0} label="Overview" />
          <TabsItem index={1} label="Usage" />
        </Tabs>,
      )
      const cls = classes(screen.getByRole('tab', { name: 'Overview' }))
      unmount()
      return cls
    }
    expect(tab()).toContain('pointer-coarse:h-11')
    expect(tab('compact')).not.toContain('pointer-coarse:h-11')
  })

  it('default 档的 MenuItem 含触屏高度', async () => {
    render(
      <DropdownMenu defaultOpen>
        <DropdownTrigger>Account</DropdownTrigger>
        <DropdownContent>
          <MenuItem index={0} label="Profile" />
        </DropdownContent>
      </DropdownMenu>,
    )
    await screen.findByRole('menu')
    expect(classes(screen.getByRole('menuitem', { name: 'Profile' }))).toContain(
      'pointer-coarse:h-11',
    )
  })

  it('Button default / lg / icon 外观长到 44；sm / icon-sm / compact 外观不变、带 touchHitClass', () => {
    const button = (size: 'default' | 'lg' | 'icon' | 'sm' | 'icon-sm' | 'compact') =>
      classes(firstTag(renderToString(<Button size={size}>Go</Button>), 'button'))
    expect(button('default')).toEqual(expect.arrayContaining(['h-9', 'pointer-coarse:h-11']))
    expect(button('lg')).toEqual(expect.arrayContaining(['h-10', 'pointer-coarse:h-11']))
    expect(button('icon')).toEqual(expect.arrayContaining(['size-9', 'pointer-coarse:size-11']))
    for (const size of ['sm', 'icon-sm', 'compact'] as const) {
      const cls = button(size)
      expect(cls).toEqual(expect.arrayContaining(hitClasses))
      expect(cls.some((c) => /^pointer-coarse:(h|size)-/.test(c))).toBe(false)
    }
    // 紧凑密度下未传 size 的按钮选用 compact，外观同样不变
    const dense = classes(
      firstTag(
        renderToString(
          <SizeProvider size="compact">
            <Button>Go</Button>
          </SizeProvider>,
        ),
        'button',
      ),
    )
    expect(dense).toContain('h-7')
    expect(dense).not.toContain('pointer-coarse:h-11')
    expect(dense).toEqual(expect.arrayContaining(hitClasses))
  })

  it('cn() 不会用调用方的 h-8 去掉触屏变体（调用方须显式加 pointer-coarse: 才能保持原样）', () => {
    expect(cn('h-9 pointer-coarse:h-11', 'h-8').split(' ')).toEqual(['pointer-coarse:h-11', 'h-8'])
    expect(cn('size-9 pointer-coarse:size-11', 'size-8 pointer-coarse:size-8').split(' ')).toEqual([
      'size-8',
      'pointer-coarse:size-8',
    ])
  })

  it('touchHitYClass 叠在 Button 上只做纵向扩展：去掉横向 44 下限', () => {
    const cls = classes(
      firstTag(
        renderToString(
          <Button size="icon-sm" className={touchHitYClass}>
            Go
          </Button>,
        ),
        'button',
      ),
    )
    expect(cls).toEqual(
      expect.arrayContaining(['pointer-coarse:after:min-w-0', 'pointer-coarse:after:min-h-11']),
    )
    expect(cls).not.toContain('pointer-coarse:after:min-w-11')
  })

  it('Button 被调用方设为 static 时触屏上不生成扩展区（::after 需要按钮是定位元素）', () => {
    const cls = classes(firstTag(renderToString(<Button size="sm">Go</Button>), 'button'))
    expect(cls).toEqual(
      expect.arrayContaining(['relative', 'pointer-coarse:[&.static]:after:hidden']),
    )
  })

  it('对话输入区的发送按钮在触屏上保持 32，点击区域仍扩到 44', () => {
    function Composer() {
      const [value, setValue] = useState('hi')
      return (
        <InputMessage
          value={value}
          onValueChange={setValue}
          onSend={() => {}}
          placeholder="Ask"
          labels={{ message: 'Message', send: 'Send', stop: 'Stop' }}
        />
      )
    }
    render(<Composer />)
    const send = classes(screen.getByRole('button', { name: 'Send' }))
    expect(send).toEqual(expect.arrayContaining(['size-8', 'pointer-coarse:size-8', ...hitClasses]))
    expect(send).not.toContain('pointer-coarse:size-11')
  })
})
