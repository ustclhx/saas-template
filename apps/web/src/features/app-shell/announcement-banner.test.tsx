// @vitest-environment happy-dom
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AnnouncementBanner } from './announcement-banner.tsx'
import { publishAnnouncement } from './announcement-events.ts'

const api = vi.hoisted(() => ({ getAnnouncement: vi.fn() }))
vi.mock('../admin/settings-announcement.functions.ts', () => api)

beforeEach(() => {
  vi.useFakeTimers()
  api.getAnnouncement.mockReset()
  api.getAnnouncement.mockResolvedValue('维护通知')
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('AnnouncementBanner', () => {
  it("读取失败（null）保留当前公告，确认的空值（''）才清除", async () => {
    render(<AnnouncementBanner initial="维护通知" />)
    api.getAnnouncement.mockResolvedValueOnce(null)
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(api.getAnnouncement).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('status').textContent).toBe('维护通知')
    api.getAnnouncement.mockResolvedValueOnce('')
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(api.getAnnouncement).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('前台每分钟刷新；标签页隐藏时不访问服务端，回到前台立即读取一次', async () => {
    render(<AnnouncementBanner initial="" />)
    expect(api.getAnnouncement).not.toHaveBeenCalled()

    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(api.getAnnouncement).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('status').textContent).toBe('维护通知')

    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(10 * 60_000)
    })
    expect(api.getAnnouncement).toHaveBeenCalledTimes(1)

    hidden.mockReturnValue(false)
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(api.getAnnouncement).toHaveBeenCalledTimes(2)
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(api.getAnnouncement).toHaveBeenCalledTimes(3)
    hidden.mockRestore()
  })

  it('后台页面不定时读取；进入后台、回到前台、保存成功时更新，且不被重置回打开时的值', async () => {
    const { rerender } = render(<AnnouncementBanner initial="旧公告" />)
    // 从前台页面进入后台：读一次
    api.getAnnouncement.mockResolvedValue('新公告')
    rerender(<AnnouncementBanner initial="旧公告" poll={false} />)
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(api.getAnnouncement).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('status').textContent).toBe('新公告')
    // 静置不读取
    await act(() => vi.advanceTimersByTimeAsync(5 * 60_000))
    expect(api.getAnnouncement).toHaveBeenCalledTimes(1)
    // 回到前台读一次
    api.getAnnouncement.mockResolvedValue('第三版')
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(api.getAnnouncement).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('status').textContent).toBe('第三版')
    // 后台保存成功：直接换成保存的内容，不等缓存
    act(() => publishAnnouncement('刚保存的'))
    expect(screen.getByRole('status').textContent).toBe('刚保存的')
    expect(api.getAnnouncement).toHaveBeenCalledTimes(2)
  })

  it('保存时作废已发出的读取：旧公告晚到不覆盖刚保存的内容', async () => {
    let resolveOld: (value: string) => void = () => {}
    api.getAnnouncement.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolveOld = resolve
      }),
    )
    render(<AnnouncementBanner initial="旧公告" poll={false} />)
    // 回到前台发出读取，尚未返回
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(api.getAnnouncement).toHaveBeenCalledTimes(1)
    act(() => publishAnnouncement('刚保存的'))
    await act(async () => resolveOld('旧公告'))
    expect(screen.getByRole('status').textContent).toBe('刚保存的')
  })

  it('先发出的读取晚于后发出的读取返回时只认后一个', async () => {
    const pending: ((value: string) => void)[] = []
    api.getAnnouncement.mockImplementation(
      () => new Promise<string>((resolve) => pending.push(resolve)),
    )
    render(<AnnouncementBanner initial="" poll={false} />)
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await act(async () => pending[1]?.('新'))
    await act(async () => pending[0]?.('旧'))
    expect(screen.getByRole('status').textContent).toBe('新')
  })

  it('全空格公告视为没有公告，不渲染横幅', () => {
    render(<AnnouncementBanner initial="   " poll={false} />)
    expect(screen.queryByRole('status')).toBeNull()
    act(() => publishAnnouncement('有内容'))
    expect(screen.getByRole('status').textContent).toBe('有内容')
    act(() => publishAnnouncement(''))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('直接打开后台页面时用根加载的公告，不额外读取', async () => {
    render(<AnnouncementBanner initial="已有公告" poll={false} />)
    await act(() => vi.advanceTimersByTimeAsync(5 * 60_000))
    expect(api.getAnnouncement).not.toHaveBeenCalled()
    expect(screen.getByRole('status').textContent).toBe('已有公告')
  })

  it('在后台打开的标签页挂载后不启动轮询', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
    render(<AnnouncementBanner initial="已有公告" />)
    await act(() => vi.advanceTimersByTimeAsync(5 * 60_000))
    expect(api.getAnnouncement).not.toHaveBeenCalled()
    expect(screen.getByRole('status').textContent).toBe('已有公告')
    hidden.mockRestore()
  })

  it('服务端冷库超时（initial 为 null）时水合后补读一次；轮询读到 null 时保留当前内容', async () => {
    render(<AnnouncementBanner initial={null} poll />)
    expect(screen.queryByRole('status')).toBeNull()
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(api.getAnnouncement).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('status').textContent).toBe('维护通知')

    api.getAnnouncement.mockResolvedValue(null)
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(api.getAnnouncement).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('status').textContent).toBe('维护通知')
  })
})
