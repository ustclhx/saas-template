// @vitest-environment happy-dom
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ImpersonationBanner } from './impersonation-banner.tsx'

const api = vi.hoisted(() => ({ getImpersonation: vi.fn(), stopAdminImpersonation: vi.fn() }))
vi.mock('../admin/impersonation.functions.ts', () => api)

const viewer = { userEmail: 'user@example.test', adminEmail: 'admin@example.test' }

beforeEach(() => {
  api.getImpersonation.mockReset()
})
afterEach(cleanup)

describe('ImpersonationBanner', () => {
  it('根加载已有结果时直接显示，不再补查', () => {
    render(<ImpersonationBanner viewer={viewer} />)
    expect(screen.getByRole('status')).toBeTruthy()
    expect(api.getImpersonation).not.toHaveBeenCalled()
  })

  it('服务端冷库超时（unknown）时水合后补查，读到模拟登录才显示', async () => {
    api.getImpersonation.mockResolvedValue(viewer)
    render(<ImpersonationBanner viewer="unknown" />)
    expect(screen.queryByRole('status')).toBeNull()
    await act(async () => {})
    expect(api.getImpersonation).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('status').textContent).toContain(viewer.adminEmail)
  })

  it('补查失败或没有模拟登录时不显示', async () => {
    api.getImpersonation.mockRejectedValueOnce(new Error('db down'))
    render(<ImpersonationBanner viewer="unknown" />)
    await act(async () => {})
    expect(screen.queryByRole('status')).toBeNull()
  })
})
