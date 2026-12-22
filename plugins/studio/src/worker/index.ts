import { env as workerEnv } from 'cloudflare:workers'
import type { WorkerPluginModule } from '@web/server/cloudflare/plugins.ts'
import { studioMediaOptions, studioOriginForSite } from '../web/public-media.server.ts'
import { handleStudioMedia } from '../web/public-media.ts'
import { createStudioWorkInvalidator, setStudioMediaInvalidator } from '../web/work-invalidation.ts'
import { registerStudioDeletionSteps } from '../web/works-delete-cleanup.ts'
import { deleteStudioWorkPageCache, studioPublicPagesFetch } from './page-cache.ts'

const edgeCache = () => (caches as unknown as { default: Cache }).default
const { CF_PURGE_TOKEN, CF_ZONE_ID } = workerEnv as {
  CF_PURGE_TOKEN?: string
  CF_ZONE_ID?: string
}

const invalidateMedia = createStudioWorkInvalidator({
  originForSite: studioOriginForSite,
  cache: { delete: (url) => edgeCache().delete(url) },
  purge: { token: CF_PURGE_TOKEN, zoneId: CF_ZONE_ID },
})
// 媒体地址之外同时删除本机房的作品页副本（画廊页面缓存，page-cache.ts）；批量审核走 many
const invalidateMany: typeof invalidateMedia.many = async (works) => {
  await Promise.all([
    invalidateMedia.many(works),
    ...works.map((work) => deleteStudioWorkPageCache(edgeCache(), work)),
  ])
}
const invalidate = Object.assign(
  (work: Parameters<typeof invalidateMedia>[0]) => invalidateMany([work]),
  { many: invalidateMany },
) satisfies typeof invalidateMedia

export default {
  // 登记副作用不放模块顶层（WorkerPluginModule.setup）：由 setupWorkerPlugins 在本隔离环境成功调用一次
  setup() {
    setStudioMediaInvalidator(invalidate)
    registerStudioDeletionSteps(invalidate)
  },
  async fetch(request, env, ctx) {
    const page = await studioPublicPagesFetch(request, edgeCache(), ctx)
    if (page) return page
    return handleStudioMedia(request, (url) => ({
      ...studioMediaOptions(url, typeof env.FILES?.get === 'function'),
      edge: {
        cache: edgeCache(),
        waitUntil: (promise) => ctx.waitUntil(promise),
        fixedLength(body, size) {
          // Workers 忽略普通流的 Content-Length；定长流让 Cache API 命中时可切出 Range。
          const { readable, writable } = new FixedLengthStream(size)
          ctx.waitUntil(body.pipeTo(writable).catch(() => {}))
          return readable
        },
      },
    }))
  },
} satisfies WorkerPluginModule
