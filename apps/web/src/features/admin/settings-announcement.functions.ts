import { dbSettingStore, getSetting } from '@saas/db'
import { log } from '@saas/shared/log'
import { createServerFn } from '@tanstack/react-start'
import { OPTIONAL_READ_DEADLINE_MS, readWithin } from '../../server/optional-read.ts'
import { getWebRuntime } from '../../server/runtime.ts'

// 公开入口只返回公告，不暴露后台其余设置。
// 公告不是关键内容：读取失败（数据库不可达、构建期预渲染没有数据库）时按「无公告」处理，
// 不能让根布局的 loader 失败而导致所有页面 500（营销页须在数据库停止时仍可访问）。
// 共享设置缓存未命中且数据库在截止时间内没有返回（冷库、连接挂起）时返回 null 表示「暂未读到」：
// 页面不等它，读取交给后台继续并写入共享设置缓存，横幅水合后补读一次（announcement-banner.tsx）。
// 共享缓存里只有这一条全站公告，不放任何登录用户的状态。
export const getAnnouncement = createServerFn({ method: 'GET' }).handler(
  async (): Promise<string | null> => {
    try {
      const runtime = getWebRuntime()
      const read = getSetting(
        { store: dbSettingStore(runtime.db), cache: runtime.cache },
        'site.announcement',
      )
      const result = await readWithin(read, OPTIONAL_READ_DEADLINE_MS)
      if (result.done) return result.value
      runtime.background?.waitUntil(
        read.then(
          () => undefined,
          (error) => log.warn('site.announcement_read_failed', { error }),
        ),
      )
      log.warn('site.announcement_read_slow', { deadlineMs: OPTIONAL_READ_DEADLINE_MS })
      return null
    } catch (error) {
      log.warn('site.announcement_read_failed', { error })
      return ''
    }
  },
)
