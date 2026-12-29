import { LOCAL_DEMO_HINT } from '@saas/config'
import { dbSettingStore, getSetting } from '@saas/db'
import { log } from '@saas/shared/log'
import { createServerFn } from '@tanstack/react-start'
import { LOCAL_DEMO } from '../../server/local-demo.ts'
import { OPTIONAL_READ_DEADLINE_MS, readWithin } from '../../server/optional-read.ts'
import { publicRead } from '../../server/public-read.ts'
import { getWebRuntime } from '../../server/runtime.ts'

// 公开入口只返回公告，不暴露后台其余设置。
// 公告不是关键内容：读取出错不能让根布局的 loader 失败而导致所有页面 500（营销页须在数据库停止时仍可访问）。
// 返回值：字符串是确认读到的公告（'' 为确认没有公告，或存储值不合规时的默认值）；null 是「这次没读到」——
// 读取失败（数据库不可达、缓存出错）或共享设置缓存未命中且数据库在截止时间内没有返回（冷库、连接挂起），
// 横幅据此保留当前显示并在之后补读（announcement-banner.tsx），不把失败当成管理员清空了公告。
// 截止后读取交给后台继续并写入共享设置缓存；缓存回填本身也交给后台，写入慢或被限流（429）不拖过截止时间、
// 不丢已查到的公告。构建期预渲染没有请求 runtime，按无公告写进静态 HTML。
// 共享缓存里只有这一条全站公告，不放任何登录用户的状态。
export const getAnnouncement = createServerFn({ method: 'GET' })
  .middleware([publicRead])
  .handler(async (): Promise<string | null> => {
    // 演示没有数据库：确认没有公告，横幅不再补读
    if (LOCAL_DEMO) return ''
    let runtime: ReturnType<typeof getWebRuntime>
    try {
      runtime = getWebRuntime()
    } catch (error) {
      log.warn('site.announcement_read_failed', { error })
      return ''
    }
    try {
      const read = getSetting(
        { store: dbSettingStore(runtime.db), cache: runtime.cache, background: runtime.background },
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
      log.warn('site.announcement_read_failed', {
        error,
        ...(import.meta.env.DEV && { hint: LOCAL_DEMO_HINT }),
      })
      return null
    }
  })
