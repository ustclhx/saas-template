import type { KeyValueStore, RequestMetadata } from '@saas/platform'
import {
  createCloudflareBackgroundTasks,
  createCloudflareDatabase,
  createCloudflareKv,
} from '@saas/platform/cloudflare'
import { AppError } from '@saas/shared'
import { prefixLocale } from '../../features/i18n/locale-url.ts'
import { publicPricing } from '../../features/marketing/public-pricing.ts'
import type { FrontVersion } from '../front-version.ts'
import type { WebRuntime } from '../runtime.ts'
import { templateConfig } from '../template-config.ts'

/**
 * 定价页是每次请求都渲染的公开页面，不能因为别的功能缺绑定就打不开（public-site-availability）。
 * 收费与预告价格两种都算。环境校验失败时只有它继续渲染，其他动态路由与接口照常 500。
 */
export function isPricingPage(request: Request): boolean {
  if (!publicPricing(templateConfig) || !['GET', 'HEAD'].includes(request.method)) return false
  const { enabled, locales } = templateConfig.i18n
  const segments = new URL(request.url).pathname.replace(/\/$/, '').split('/').slice(1)
  if (enabled && prefixLocale(segments[0] ?? '', locales)) segments.shift()
  return segments.join('/') === 'pricing'
}

const unavailable = (): never => {
  throw new AppError('RUNTIME_UNAVAILABLE', 'Request runtime is unavailable', { status: 503 })
}

/**
 * 只装配取目录所需的部分：数据库、共享缓存、后台任务与公开的站点设置，各自缺了也不抛到页面外
 * （目录读取失败即加载态）。支付密钥一律不带，购买入口关闭（`purchaseClosed`，应用此时打不开）；认证、限流、队列等都不可用。
 */
export function createPricingRuntime(
  env: Partial<Cloudflare.Env>,
  request: Request,
  requestMeta: RequestMetadata,
  ctx: ExecutionContext,
  front: FrontVersion | null,
): WebRuntime {
  const databases = createCloudflareDatabase(env as Cloudflare.Env)
  const cache: KeyValueStore = env.CACHE
    ? createCloudflareKv(env.CACHE)
    : {
        get: async () => unavailable(),
        put: async () => unavailable(),
        delete: async () => unavailable(),
      }
  const config = {
    APP_URL: URL.canParse(env.APP_URL ?? '') ? env.APP_URL : new URL(request.url).origin,
    PLAUSIBLE_DOMAIN: env.PLAUSIBLE_DOMAIN,
    PLAUSIBLE_HOST: env.PLAUSIBLE_HOST,
    PLAUSIBLE_SITES: env.PLAUSIBLE_SITES,
    PVUV_SITE: env.PVUV_SITE,
    PVUV_SITES: env.PVUV_SITES,
  }
  return {
    // 认证所需的变量可能正是缺失的那些；定价页只读上面这几项
    config: config as unknown as WebRuntime['config'],
    cache,
    background: createCloudflareBackgroundTasks(ctx),
    requestMeta,
    front,
    purchaseClosed: true,
    rateLimiter: { limit: async () => unavailable() },
    emailQueue: { available: false },
    eventsQueue: { available: false },
    get db() {
      return databases.business()
    },
    get publicDb() {
      return databases.public()
    },
    get auth() {
      return unavailable()
    },
    createAuth: unavailable,
    handleAuthRequest: async () => unavailable(),
  }
}
