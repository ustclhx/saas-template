import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { FileText } from 'lucide-react'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Button, EmptyState, ErrorState, Skeleton, SkeletonGroup, UiRoot } from '../src/index.ts'

afterEach(() => cleanup())

describe('EmptyState', () => {
  it('图标容器对读屏隐藏：可读内容只有标题与说明', () => {
    const { container } = render(
      <EmptyState icon={FileText} title="还没有报告" description="新建后会出现在这里。" />,
    )
    const icon = container.querySelector('[data-slot="empty-state"] > span')
    expect(icon?.getAttribute('aria-hidden')).toBe('true')
    expect(icon?.querySelector('svg')).toBeTruthy()
    expect(screen.queryByRole('img')).toBeNull()
  })

  it('headingLevel 指定标题层级，默认 page 为 h2、inline 为 h3', () => {
    render(
      <>
        <EmptyState title="默认整页" />
        <EmptyState size="inline" title="默认卡片内" />
        <EmptyState size="inline" headingLevel={4} title="四级" />
        <ErrorState headingLevel={3} title="三级错误" />
      </>,
    )
    expect(screen.getByRole('heading', { level: 2, name: '默认整页' })).toBeTruthy()
    expect(screen.getByRole('heading', { level: 3, name: '默认卡片内' })).toBeTruthy()
    const level4 = screen.getByRole('heading', { level: 4, name: '四级' })
    // 字号仍随 size，不随层级
    expect(level4.className).toContain('text-subtitle')
    expect(screen.getByRole('heading', { level: 3, name: '三级错误' }).className).toContain(
      'text-title',
    )
  })

  it('显示图标、一句话与唯一的主操作，没有英文默认文字', () => {
    const { container } = render(
      <UiRoot>
        <EmptyState
          icon={FileText}
          title="还没有报告"
          description="新建第一份报告后，它会出现在这里。"
          action={<Button>新建报告</Button>}
        />
      </UiRoot>,
    )
    expect(screen.getByRole('heading', { level: 2, name: '还没有报告' })).toBeTruthy()
    expect(screen.getAllByRole('button')).toHaveLength(1)
    expect(screen.getByRole('button', { name: '新建报告' })).toBeTruthy()
    // 图标容器对读屏隐藏，且由组件内置
    const icon = container.querySelector('[data-slot="empty-state"] > span[aria-hidden="true"]')
    expect(icon?.className).toContain('bg-chat-fill')
    expect(icon?.querySelector('svg')?.getAttribute('width')).toBe('24')
    expect(container.textContent).toBe('还没有报告新建第一份报告后，它会出现在这里。新建报告')
  })

  it('操作只接受一个元素；inline 使用小号图标与三级标题', () => {
    const { container } = render(
      <EmptyState
        size="inline"
        icon={FileText}
        title="没有符合条件的成员"
        action={
          <Button variant="outline" size="sm">
            清除筛选
          </Button>
        }
      />,
    )
    expect(screen.getByRole('heading', { level: 3, name: '没有符合条件的成员' })).toBeTruthy()
    expect(container.querySelector('svg')?.getAttribute('width')).toBe('18')
    expect(screen.getAllByRole('button')).toHaveLength(1)
    render(
      <EmptyState
        title="空"
        // @ts-expect-error 最多一个操作：不接受按钮数组
        action={[<Button key="a">A</Button>, <Button key="b">B</Button>]}
      />,
    )
    // @ts-expect-error 标题为必填文案，没有默认值
    render(<EmptyState />)
  })
})

describe('ErrorState', () => {
  it('不传重试时不渲染任何按钮，也不播报', () => {
    const { container } = render(
      <ErrorState title="无法查看这份报告" description="它可能已被删除。" />,
    )
    expect(container.querySelector('button')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    // 只有图标带危险色
    const icon = container.querySelector('[data-slot="error-state"] > span[aria-hidden="true"]')
    expect(icon?.className).toContain('text-destructive')
    expect(container.querySelector('h2')?.className).not.toContain('destructive')
  })

  it('传入重试时点击调用一次；busy 时按钮忙碌且禁用', () => {
    const onRetry = vi.fn()
    const { rerender } = render(
      <ErrorState title="报告加载失败" retry={{ label: '重试', onRetry }} />,
    )
    const button = screen.getByRole('button', { name: '重试' })
    fireEvent.click(button)
    expect(onRetry).toHaveBeenCalledTimes(1)

    rerender(<ErrorState title="报告加载失败" retry={{ label: '重试', onRetry, busy: true }} />)
    const busy = screen.getByRole('button', { name: '重试' }) as HTMLButtonElement
    expect(busy.disabled).toBe(true)
    expect(busy.getAttribute('aria-busy')).toBe('true')
    fireEvent.click(busy)
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('busy 时重试按钮带 aria-busy，图标取自图标表', () => {
    render(
      <ErrorState
        size="inline"
        title="活动记录加载失败"
        retry={{ label: '重试', onRetry: () => {}, busy: true }}
      />,
    )
    const button = screen.getByRole('button', { name: '重试' })
    expect(button.getAttribute('aria-busy')).toBe('true')
    expect(button.hasAttribute('disabled')).toBe(true)
  })

  it('announce 为 true 时以 role="alert" 播报', () => {
    render(<ErrorState size="inline" title="活动记录加载失败" announce />)
    expect(screen.getByRole('alert').textContent).toContain('活动记录加载失败')
  })

  it('重试文案必填', () => {
    // @ts-expect-error 传入重试时必须给按钮文字
    render(<ErrorState title="失败" retry={{ onRetry: () => {} }} />)
  })
})

describe('Skeleton / SkeletonGroup', () => {
  it('骨架对读屏隐藏，容器带 role="status" 与可读名称，不带 aria-busy 与重复的 sr-only 文字', () => {
    const { container } = render(
      <SkeletonGroup label="正在加载报告">
        <Skeleton className="h-4 w-1/2" />
        <Skeleton shape="block" className="h-24" />
        <Skeleton shape="circle" className="size-9" />
      </SkeletonGroup>,
    )
    const group = screen.getByRole('status', { name: '正在加载报告' })
    // 组件加载完成即卸载：一直为 true 的 aria-busy 会让部分读屏不播报；label 只作可读名称，不再重复成文字
    expect(group.hasAttribute('aria-busy')).toBe(false)
    expect(group.querySelector('.sr-only')).toBeNull()
    expect(group.textContent).toBe('')
    const blocks = container.querySelectorAll('[data-slot="skeleton"]')
    expect(blocks).toHaveLength(3)
    for (const block of blocks) expect(block.getAttribute('aria-hidden')).toBe('true')
    expect([...blocks].map((block) => block.className.match(/rounded-\w+/)?.[0])).toEqual([
      'rounded-md',
      'rounded-lg',
      'rounded-full',
    ])
    // @ts-expect-error 加载说明必填
    render(<SkeletonGroup>x</SkeletonGroup>)
  })

  it('减少动态效果时没有动画类生效：脉冲只挂在 motion-safe 下', () => {
    const { container } = render(<Skeleton className="h-4" />)
    const classes = (container.firstElementChild as HTMLElement).className.split(/\s+/)
    // motion-safe: 编译为 @media (prefers-reduced-motion: no-preference)，系统开启减少动态效果时整条规则不生效
    expect(classes).toContain('motion-safe:animate-pulse')
    expect(classes.filter((name) => /(^|:)animate-/.test(name))).toEqual([
      'motion-safe:animate-pulse',
    ])
    expect(classes).toContain('bg-active')
  })
})

describe('SSR', () => {
  it('三个组件在服务端渲染不报错', () => {
    const html = renderToString(
      <UiRoot>
        <EmptyState title="还没有报告" action={<Button>新建报告</Button>} />
        <SkeletonGroup label="正在加载">
          <Skeleton className="h-4" />
        </SkeletonGroup>
        <ErrorState title="加载失败" retry={{ label: '重试', onRetry: () => {}, busy: true }} />
      </UiRoot>,
    )
    expect(html).toContain('data-slot="empty-state"')
    expect(html).toContain('role="status"')
    expect(html).toContain('motion-safe:animate-pulse')
    expect(html).toContain('aria-busy="true"')
  })
})
