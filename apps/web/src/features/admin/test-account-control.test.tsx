// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { m } from '../../paraglide-admin/messages.js'
import { TestAccountControl } from './test-account-control.tsx'

Reflect.deleteProperty(Element.prototype, 'animate')

const save = vi.hoisted(() => vi.fn())
vi.mock('./users.functions.ts', () => ({ setAdminUserTestAccount: save }))

const userId = '019b0000-0000-7000-8000-00000000aaaa'
const open = (name: string) => {
  fireEvent.click(screen.getByRole('button', { name }))
  return within(screen.getByRole('alertdialog'))
}

afterEach(() => {
  cleanup()
  save.mockReset()
})

describe('测试账号标记', () => {
  it('未标记的账号确认后标记并刷新', async () => {
    save.mockResolvedValue({ ok: true })
    const onChanged = vi.fn()
    render(<TestAccountControl userId={userId} testAccount={false} onChanged={onChanged} />)
    expect(screen.queryByText(m.admin_test_account_badge())).toBeNull()
    const dialog = open(m.admin_test_account_mark())
    expect(dialog.getByText(m.admin_test_account_mark_confirm())).toBeTruthy()
    expect(save).not.toHaveBeenCalled()
    fireEvent.click(dialog.getByRole('button', { name: m.admin_test_account_mark() }))
    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce())
    expect(save).toHaveBeenCalledWith({ data: { userId, testAccount: true } })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('已标记的账号显示徽标，取消失败时留在确认框里提示', async () => {
    save.mockRejectedValue(new Error('offline'))
    const onChanged = vi.fn()
    render(<TestAccountControl userId={userId} testAccount onChanged={onChanged} />)
    expect(screen.getByText(m.admin_test_account_badge())).toBeTruthy()
    const dialog = open(m.admin_test_account_unmark())
    fireEvent.click(dialog.getByRole('button', { name: m.admin_test_account_unmark() }))
    expect((await dialog.findByRole('alert')).textContent).toBe(
      m.admin_operation_failed_reload_to_check_the_current_state(),
    )
    expect(save).toHaveBeenCalledWith({ data: { userId, testAccount: false } })
    expect(onChanged).not.toHaveBeenCalled()
  })
})
