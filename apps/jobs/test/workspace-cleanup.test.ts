import { createScheduledController } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { expect, it, vi } from 'vitest'
import { WORKSPACE_CLEANUP_CRON } from '../src/cron/workspace-cleanup.ts'
import worker from '../src/index.ts'

it('routes the daily cleanup cron to the retention job', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  try {
    // 同一触发会连带跑每日汇总：用固定的历史时刻，避免给其他包的测试留下昨天、前天的汇总行
    const scheduledTime = new Date('1985-01-15T03:00:00Z')
    await worker.scheduled(
      createScheduledController({ cron: WORKSPACE_CLEANUP_CRON, scheduledTime }),
      env,
    )
    expect(log.mock.calls.flat().join(' ')).toContain('cron.workspace-cleanup')
    expect(log.mock.calls.flat().join(' ')).toContain('cron.deleted-user-ai-cleanup')
  } finally {
    log.mockRestore()
  }
})
