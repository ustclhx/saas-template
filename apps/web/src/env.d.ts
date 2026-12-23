/** wrangler.jsonc 中声明的绑定（`import { env } from 'cloudflare:workers'` 的类型） */
declare namespace Cloudflare {
  type PaymentEnv = import('@saas/billing').PaymentRuntimeEnv
  type StorageEnv = import('@saas/storage/cloudflare').StorageEnv
  type MediaEnv = import('@saas/ai').MediaRuntimeEnv
  type TextEnv = import('@saas/ai').TextModelEnv
  interface Env extends PaymentEnv, StorageEnv, MediaEnv, TextEnv {
    ASSETS: Fetcher
    /** 当前 Worker 版本（version_metadata）；健康接口只回报其 id，供发布后核对 */
    CF_VERSION_METADATA?: WorkerVersionMetadata
    AI_FAULT_INJECTION?: string
    /** 组件预览页 /dev/ui 开关（vars，非密钥）：仅 `true` 时可访问；production 不设 */
    UI_PREVIEW?: string
    SENTRY_DSN?: string
    SENTRY_ENVIRONMENT?: 'development' | 'staging' | 'production' | 'smoke'
    /** 不带查询缓存（app-db）：健康检查与写操作 */
    HYPERDRIVE: Hyperdrive
    /** 带查询缓存（app-db-cached）：可容忍短暂旧数据的读 */
    HYPERDRIVE_CACHED: Hyperdrive
    /** 邮件队列 producer，apps/jobs 消费（消息格式见 @saas/email/queue） */
    EVENTS_QUEUE: Queue<
      | import('@saas/billing').BillingQueueMessage
      | import('./features/notifications/operations.ts').OperationsQueueMessage
    >
    EMAIL_QUEUE: Queue<import('@saas/email/queue').EmailQueueMessage>
    /** KV：Better Auth 会话的 secondaryStorage（packages/auth/src/session.ts） */
    CACHE: KVNamespace
    /** Rate Limiting：认证入口按 IP + 邮箱限流（packages/auth/src/protection.ts） */
    RL_AUTH: RateLimit
    /** Rate Limiting：AI 接口按空间 + 用户限流（features/ai/chat.ts），只用于防刷 */
    RL_AI: RateLimit
    /** 公开 API 按 Key 和空间限流 */
    RL_API: RateLimit
    /** 分享卡片缓存未命中与分享页按 IP 限流（features/share-cards） */
    RL_SHARE_CARD: RateLimit
    /** 管理员 MCP 按令牌限流；插件清单负责校验启用时的绑定。 */
    RL_ADMIN_MCP?: RateLimit
    /** 站点地址（vars；`vite dev` 时由 vite.config.ts 按端口覆盖） */
    APP_URL: string
    /** Turnstile site key（vars，前端公开）；模板配置启用 Turnstile 时必填 */
    TURNSTILE_SITE_KEY?: string
    /** 本环境的 Plausible site_id（vars，公开）；staging 与生产不得相同 */
    PLAUSIBLE_DOMAIN?: string
    /** 自建 Plausible 实例地址（vars，公开） */
    PLAUSIBLE_HOST?: string
    /** 可选：一个部署服务多个域名时的 `host=site,host=site` 映射（vars，公开）；未设置即单站 */
    PLAUSIBLE_SITES?: string
    /** 可选：pvuv.ai 单站 site id，多站时兜底未登记的访问域名（vars，公开）；留空即不统计，staging 与生产不得相同 */
    PVUV_SITE?: string
    /** 可选：一个部署服务多个域名时的 `host=siteId,host=siteId` 映射（vars，公开），规则与 PLAUSIBLE_SITES 相同 */
    PVUV_SITES?: string
    /** IndexNow 密钥（secret；协议要求可公开访问，但不进仓库） */
    INDEXNOW_KEY?: string
    /** 可选：一个部署服务多个域名时各站的 IndexNow 密钥，`host=key,host=key`（secret），INDEXNOW_KEY 兜底未登记的域名 */
    INDEXNOW_KEYS?: string
    // 以下为 secrets（wrangler secret / .dev.vars），按模板配置在 checkEnv 中校验
    BETTER_AUTH_SECRET?: string
    /** 可选首次管理员邮箱名单；仅已验证且未封禁账号会被提升 */
    BOOTSTRAP_ADMIN_EMAILS?: string
    /** 后台重新验证的救援开关：`1` 时引导名单内的管理员可用邮箱验证码（docs/runbooks/admin-step-up-rescue.md） */
    ADMIN_STEP_UP_RESCUE?: string
    TURNSTILE_SECRET_KEY?: string
    GOOGLE_CLIENT_ID?: string
    GOOGLE_CLIENT_SECRET?: string
    GITHUB_CLIENT_ID?: string
    GITHUB_CLIENT_SECRET?: string
  }
}
