import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { InputMessage, ThinkingSteps, ThinkingStepsHeader } from '../src/chat.ts'
import {
  Combobox,
  ComboboxContent,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from '../src/components/combobox.tsx'
import { CommandMenu, CommandMenuInput, CommandMenuList } from '../src/components/command-menu.tsx'
import { RadioGroup, RadioItem } from '../src/components/radio-group.tsx'
import { Tabs, TabsItem } from '../src/components/tabs.tsx'
import {
  Breadcrumb,
  Button,
  DropdownContent,
  DropdownMenu,
  DropdownTrigger,
  Input,
  MenuItem,
  touchHitClass as publicTouchHitClass,
  touchHitYClass as publicTouchHitYClass,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SuggestionChips,
} from '../src/index.ts'
import {
  SizeProvider,
  sizeMap,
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

  describe('紧凑密度的列表行在触屏上同样 44（决策 6，选 A）', () => {
    const coarseRow = 'pointer-coarse:h-11'

    it('sizeMap.row：default 同 control，compact 为 h-7 加触屏 44；control 的 compact 档不变', () => {
      expect(sizeMap.default.row).toBe(sizeMap.default.control)
      expect(sizeMap.compact.row).toBe('h-7 pointer-coarse:h-11')
      expect(sizeMap.compact.control).toBe('h-7')
    })

    it('紧凑 Select（对话页模型选择器）：触发器不变，展开后的选项行触屏 44', async () => {
      render(
        <Select size="compact">
          <SelectTrigger placeholder="Model" aria-label="Model" />
          <SelectContent>
            <SelectItem index={0} value="a">
              Model A
            </SelectItem>
          </SelectContent>
        </Select>,
      )
      const trigger = screen.getByRole('combobox', { name: 'Model' })
      expect(classes(trigger)).not.toContain(coarseRow)
      trigger.focus()
      fireEvent.keyDown(trigger, { key: 'Enter' })
      const option = await screen.findByRole('option', { name: 'Model A' })
      expect(classes(option)).toEqual(expect.arrayContaining(['h-7', coarseRow]))
    })

    it('紧凑 MenuItem、Combobox 选项、命令面板行、RadioGroup 行触屏 44', async () => {
      render(
        <SizeProvider size="compact">
          <DropdownMenu defaultOpen>
            <DropdownTrigger>Account</DropdownTrigger>
            <DropdownContent>
              <MenuItem index={0} label="Profile" />
            </DropdownContent>
          </DropdownMenu>
        </SizeProvider>,
      )
      await screen.findByRole('menu')
      expect(classes(screen.getByRole('menuitem', { name: 'Profile' }))).toEqual(
        expect.arrayContaining(['h-7', coarseRow]),
      )
      cleanup()

      const fruits = [{ value: 'apple', label: 'Apple' }]
      render(
        <SizeProvider size="compact">
          <Combobox items={fruits}>
            <ComboboxInput placeholder="Fruit" aria-label="Fruit" />
            <ComboboxContent>
              <ComboboxList>
                {(item) =>
                  typeof item === 'string' ? null : (
                    <ComboboxItem value={item.value}>{item.label}</ComboboxItem>
                  )
                }
              </ComboboxList>
            </ComboboxContent>
          </Combobox>
        </SizeProvider>,
      )
      const input = screen.getByRole('combobox', { name: 'Fruit' })
      expect(classes(input)).not.toContain(coarseRow)
      fireEvent.change(input, { target: { value: 'a' } })
      expect(classes(await screen.findByRole('option', { name: 'Apple' }))).toEqual(
        expect.arrayContaining(['h-7', coarseRow]),
      )
      cleanup()

      render(
        <CommandMenu
          size="compact"
          items={[{ value: 'settings', label: 'Settings' }]}
          labels={{
            placeholder: 'Search',
            suggestions: 'Suggestions',
            tabs: 'Filter',
            selectHint: 'Select',
            tabsHint: 'Switch',
            closeHint: 'Close',
          }}
        >
          <CommandMenuInput />
          <CommandMenuList />
        </CommandMenu>,
      )
      expect(classes(screen.getByRole('option', { name: /Settings/ }))).toEqual(
        expect.arrayContaining(['h-7', coarseRow]),
      )
      cleanup()

      render(
        <RadioGroup aria-label="Sort" selectedIndex={0} size="compact">
          <RadioItem index={0} label="Newest" />
        </RadioGroup>,
      )
      expect(classes(screen.getByRole('radio', { name: 'Newest' }))).toContain(touchRowClass)
    })
  })

  it('非按钮的小目标（5.8）：药丸与「已思考」展开按钮扩到 44，面包屑链接只纵向扩展；定位只在触屏上加', () => {
    const html = renderToString(
      <>
        <SuggestionChips suggestions={['Why?']} onSelect={() => {}} label="Follow-ups" />
        <ThinkingSteps>
          <ThinkingStepsHeader>Thought for 6 seconds</ThinkingStepsHeader>
        </ThinkingSteps>
        <Breadcrumb label="Breadcrumb" items={[{ label: 'Home', href: '/' }]} current="Pricing" />
      </>,
    )
    const doc = new DOMParser().parseFromString(html, 'text/html')
    const [chip, header] = [...doc.querySelectorAll('button')].map(classes)
    for (const cls of [chip, header])
      expect(cls).toEqual(expect.arrayContaining(['pointer-coarse:relative', ...hitClasses]))
    const link = classes(doc.querySelector('nav a'))
    expect(link).toEqual(
      expect.arrayContaining(['pointer-coarse:relative', ...touchHitYClass.split(' ')]),
    )
    expect(link).not.toContain('pointer-coarse:after:min-w-11')
    // 鼠标设备零变化（收尾评审 S2）：三处都不带无条件的 relative
    for (const cls of [chip, header, link]) expect(cls).not.toContain('relative')
  })

  it('面包屑可截断的上级链接自身不裁切，截断放在内层', () => {
    const html = renderToString(
      <Breadcrumb
        label="crumbs"
        items={[
          { label: 'first level', href: '/' },
          { label: 'second level', href: '/guides' },
        ]}
        current="leaf"
      />,
    )
    const links = [...new DOMParser().parseFromString(html, 'text/html').querySelectorAll('a')]
    for (const link of links)
      for (const cls of ['truncate', 'max-md:truncate', 'overflow-hidden'])
        expect(classes(link)).not.toContain(cls)
    expect(classes(links.at(-1)?.firstElementChild ?? null)).toContain('max-md:truncate')
  })

  it('包入口导出 touchHitClass、touchHitYClass，供页面里自写的小目标复用（收尾评审 S3）', () => {
    expect(publicTouchHitClass).toBe(touchHitClass)
    expect(publicTouchHitYClass).toBe(touchHitYClass)
  })
})
