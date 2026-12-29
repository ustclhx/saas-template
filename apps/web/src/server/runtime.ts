import { AsyncLocalStorage } from 'node:async_hooks'
import type { MediaProviderEnv, TextModelEnv } from '@saas/ai'
import type { Auth, parseAuthEnv } from '@saas/auth'
import type { PaymentRuntimeEnv } from '@saas/billing'
import type { AiFaultInjectionEnv } from '@saas/config'
import type { Database } from '@saas/db'
import type { EmailQueueMessage } from '@saas/email/queue'
import type {
  BackgroundTasks,
  Capability,
  KeyValueStore,
  QueueProducer,
  RateLimiter,
  RequestMetadata,
  TaskHealth,
  Workflow,
} from '@saas/platform'
import { AppError } from '@saas/shared'
import type { Storage } from '@saas/storage'
import type { AuthUiEnv } from '../features/auth/options.ts'
import type { PrerenderRules } from '../features/marketing/prerender.ts'
import type { ShareCardRenderer } from '../features/share-cards/renderer.ts'
import type { FrontVersion } from './front-version.ts'

/** 分享卡片边缘缓存（Cloudflare Cache API）；自托管不装配，由对象存储加 HTTP 缓存头承担。 */
export interface ShareCardEdgeCache {
  match(url: string): Promise<Response | undefined>
  put(url: string, response: Response): Promise<void>
}

/** AI 模块按目标注入；文件签名留在目标入口，不让公开 API 依赖 R2 类型。 */
export interface WebAiRuntime {
  readonly config: TextModelEnv & Omit<MediaProviderEnv, 'AI'> & AiFaultInjectionEnv
  readonly workersAi: Capability<NonNullable<MediaProviderEnv['AI']>>
  readonly background: BackgroundTasks
  readonly workflow: Capability<Workflow<{ taskId: string }>>
  readonly downloadFile: Capability<
    (input: { workspaceId: string; fileId: string }) => Promise<string>
  >
}

/** 请求资源由目标入口装配；业务只读取标量与中立能力，不访问原始 bindings。 */
export interface WebRuntime {
  readonly config: ReturnType<typeof parseAuthEnv> &
    AuthUiEnv &
    PaymentRuntimeEnv & {
      readonly PLAUSIBLE_DOMAIN?: string | undefined
      readonly PLAUSIBLE_HOST?: string | undefined
      readonly PLAUSIBLE_SITES?: string | undefined
      /** 可选的 pvuv.ai 页面统计（features/analytics/pvuv.ts）；未设置即不统计 */
      readonly PVUV_SITE?: string | undefined
      readonly PVUV_SITES?: string | undefined
      readonly INDEXNOW_KEY?: string | undefined
      /** 组件预览页 /dev/ui 开关，仅 `true` 时开放（features/ui-preview） */
      readonly UI_PREVIEW?: string | undefined
    } & AiFaultInjectionEnv
  readonly db: Database
  /** 公开读取保留目标自身的缓存策略，不拥有连接池。 */
  readonly publicDb: Database
  /** 预渲染没有请求生命周期，不发起后台刷新。 */
  readonly background?: BackgroundTasks
  readonly auth: Auth
  readonly cache: KeyValueStore
  readonly rateLimiter: RateLimiter
  readonly requestMeta: RequestMetadata
  /** 环境校验失败、只渲染定价页（server/cloudflare/pricing-runtime.ts）：应用打不开，购买入口一律关闭 */
  readonly purchaseClosed?: true
  readonly health?: { cache(): Promise<void>; tasks: TaskHealth }
  /** Cloudflare 当前 Worker 版本 ID（version_metadata），由健康接口回报给发布后核对；Node 不装配 */
  readonly workerVersionId?: string
  /** 转来本次请求的前置 Worker 版本，null 表示没有经过前置；Node 没有前置，不装配 */
  readonly front?: FrontVersion | null
  /** 本目标构建期生成登录类页面所用的预渲染规则；Node 不装配，登录类页面一律按运行时环境渲染 */
  readonly authPageRules?: PrerenderRules
  /** 目标入口注入观测；C 尚未接入时使用共享日志。 */
  readonly observability?: {
    readonly enabled: boolean
    captureError(error: unknown): void
  }
  readonly emailQueue: Capability<QueueProducer<EmailQueueMessage>>
  readonly eventsQueue: Capability<QueueProducer<unknown>>
  /** C 接入前 Node 不装配文件能力；在任何文件副作用之前拒绝。 */
  readonly files?: Capability<Storage>
  /** 未装配的目标明确报告 unavailable；认证等独立模块不要求 AI 能力。 */
  readonly ai?: Capability<WebAiRuntime>
  /** 分享卡片渲染器加载函数：目标入口用动态 import() 提供，首页与其他路由不加载 satori / resvg。 */
  readonly shareCardRenderer?: Capability<() => Promise<ShareCardRenderer>>
  readonly shareCardCache?: Capability<ShareCardEdgeCache>
  /**
   * 声明了 Cloudflare 绑定的启用插件的可用状态（server/cloudflare/env.ts 的 pluginBindingStatus）。
   * `unavailable` 时该插件入口返回 503，公开页面不受影响；Node 不装配，视为全部可用。
   */
  readonly pluginStatus?: Readonly<Record<string, 'up' | 'unavailable'>>
  /** 后台认证写入需借用事务 facade 与延后提交的缓存。 */
  createAuth(db: Database, cache?: KeyValueStore): Auth
  handleAuthRequest(request: Request): Promise<Response>
}

const storage = new AsyncLocalStorage<WebRuntime>()

export function withWebRuntime<T>(runtime: WebRuntime, handle: () => T): T {
  return storage.run(runtime, handle)
}

export function getWebRuntime(): WebRuntime {
  const runtime = storage.getStore()
  if (!runtime)
    throw new AppError('RUNTIME_UNAVAILABLE', 'Request runtime is unavailable', { status: 503 })
  return runtime
}

/** 插件入口的可用性检查：只有目标入口明确报告 unavailable 时才拒绝。 */
export function pluginUnavailable(runtime: Pick<WebRuntime, 'pluginStatus'>, id: string): boolean {
  return runtime.pluginStatus?.[id] === 'unavailable'
}
