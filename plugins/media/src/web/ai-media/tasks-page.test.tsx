import { m } from '@web/paraglide/messages.js'
import { baseLocale, locales, overwriteGetLocale } from '@web/paraglide/runtime.js'
import { renderToString } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import type { MediaCancelPreview } from './tasks-client.ts'
import { CancelConfirmation, cancelPreviewText, FailedTaskNotice } from './tasks-page.tsx'

const base: MediaCancelPreview = {
  taskId: '00000000-0000-4000-8000-000000000001',
  cancelable: true,
  started: false,
  charged: false,
  credits: 0,
  freeStartedRemaining: 1,
}
const render = (preview: MediaCancelPreview) =>
  renderToString(
    <CancelConfirmation preview={preview} busy={false} onConfirm={() => {}} onDismiss={() => {}} />,
  )
// renderToString 会转义引号等字符，与组件输出保持同一转义口径。
const escaped = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll("'", '&#x27;')

describe('媒体取消确认说明', () => {
  it('排队中的任务说明免费取消且不占用免费次数', () => {
    const html = render(base)
    expect(cancelPreviewText(base)).toBe(m.media_tasks_cancel_unstarted())
    expect(html).toContain(escaped(m.media_tasks_cancel_unstarted()))
    expect(html).toContain('role="alertdialog"')
    expect(html).toContain(escaped(m.media_tasks_cancel_confirm()))
    expect(html).toContain(escaped(m.media_tasks_cancel_keep()))
  })

  it('已开始且仍有免费次数时说明这是唯一一次免费机会', () => {
    const preview = { ...base, started: true }
    expect(cancelPreviewText(preview)).toBe(m.media_tasks_cancel_free_started())
    expect(render(preview)).toContain(escaped(m.media_tasks_cancel_free_started()))
  })

  it('免费次数用完时说明将按全价扣除的积分', () => {
    const preview = { ...base, started: true, charged: true, credits: 12, freeStartedRemaining: 0 }
    const text = cancelPreviewText(preview)
    expect(text).toBe(m.media_tasks_cancel_charged({ credits: 12 }))
    expect(text).toContain('12')
    expect(render(preview)).toContain(escaped(text))
    expect(
      new Set([text, m.media_tasks_cancel_unstarted(), m.media_tasks_cancel_free_started()]).size,
    ).toBe(3)
  })
})

describe.each(locales)('失败任务说明（%s）', (locale) => {
  afterEach(() => overwriteGetLocale(() => baseLocale))
  it('提交结果无法确认：只显示本地化说明，不显示库里存的英文原因（含历史任务的 credits were returned）和错误码', () => {
    overwriteGetLocale(() => locale)
    for (const errorMessage of [
      'Submission outcome is uncertain; credits were returned',
      'Submission response was lost.',
      null,
    ]) {
      const html = renderToString(
        <FailedTaskNotice task={{ errorCode: 'MEDIA_SUBMISSION_UNCERTAIN', errorMessage }} />,
      )
      expect(html).toContain(escaped(m.media_tasks_refunded()))
      expect(html).toContain(escaped(m.media_tasks_uncertain()))
      if (errorMessage) expect(html).not.toContain(escaped(errorMessage))
      expect(html).not.toMatch(/returned|refunded/i)
      expect(html).not.toContain('MEDIA_SUBMISSION_UNCERTAIN')
    }
  })

  it('其他失败照常显示失败原因，但不显示内部错误码', () => {
    overwriteGetLocale(() => locale)
    const html = renderToString(
      <FailedTaskNotice
        task={{ errorCode: 'MEDIA_PROVIDER_FAILED', errorMessage: 'NSFW content' }}
      />,
    )
    expect(html).toContain('NSFW content')
    expect(html).not.toContain('MEDIA_PROVIDER_FAILED')
    expect(html).not.toContain(escaped(m.media_tasks_uncertain()))
  })
})
