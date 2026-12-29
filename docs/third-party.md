# 第三方登记表

本项目用到的每个第三方服务或产品各占一行，记录我们自动查询什么、需要使用者手动做什么、代码与文档位置、官方出处，以及上次核对的日期和方式。规则（见 AGENTS.md「编码与配置」）：

- 能通过 API 或 CLI 查询状态的，文档给出查询方式，而不是教手工步骤。
- 新写或修改第三方操作说明前先查官方文档，并在说明旁注明出处链接与核对日期。
- 真账号里看到的数据（账号 ID、余额、域名配置、部分密钥、截图）不进本仓库，只写入私有证据库，仓库中只引用。

列含义：

- **我们自动查询**：仓库中已有的脚本、CI 步骤、健康检查或技能里的只读命令；`—` 表示没有。
- **教使用者做的事**：文档要求人工在控制台完成的操作。
- **官方出处**列使用 HTTPS 链接或标记为 `待核实`。基础登记的链接于 2026-11-25 打开核对，后续核对日期见各行。
- **上次核对 / 验证方式**：最近一次核对该集成的日期与方式。验证方式只用四个值：
  `真账号`（在该第三方的真实账号、沙箱或测试模式中实际跑通）、`文档`（只按官方文档核对）、
  `模拟`（只有本地模拟、录制夹具或单元测试）、`未核对`（日期写 `—`）。
  仓库中找不到证据时标 `未核对`，不推测。

`pnpm check` 运行 `scripts/check-third-party.mjs` 检查本表格式，并要求每个受监视的第三方 SDK 依赖都在
`scripts/third-party-deps.json` 中映射到本表的一行（见文末「SDK 依赖登记」）。

## 登记表

| 第三方 | 我们自动查询 | 教使用者做的事 | 代码 / 文档位置 | 官方出处 | 上次核对 | 验证方式 |
|---|---|---|---|---|---|---|
| Stripe | `pnpm billing:sync` 读取价格；每日对账 Cron 读取订阅（单次最多 20 秒、到点中止；不按失败重试，但连接被对方关闭时 SDK 仍会在时限内重连一次；只有 `resource_missing` 算订阅不存在；中止与查不到只按文档和模拟验证，其余最近一次真账号跑通 2026-12-07）；`wrangler secret list --env production` 核对密钥名（带预发的项目另有 `pnpm staging:check-secrets`）；`pnpm billing:check-stripe-webhook` 只读核对通知端点（版本、事件、唯一）与受限密钥读权限 | 创建产品价格、Webhook 端点与事件、Customer Portal；切换生产模式清单 | `packages/billing/src/stripe/`、`docs/05-billing.md`、`docs/runbooks/p2-payment-integration.md` | [Webhooks](https://docs.stripe.com/webhooks)、[API keys](https://docs.stripe.com/keys)、[结账元数据](https://docs.stripe.com/metadata#set-metadata-indirectly)、[幂等请求](https://docs.stripe.com/api/idempotent_requests)、[卡账单描述](https://docs.stripe.com/get-started/account/statement-descriptors)、[商品描述参数](https://docs.stripe.com/api/products/create#create_product-statement_descriptor)、[建客户](https://docs.stripe.com/api/customers/create)、[受限密钥](https://docs.stripe.com/keys/restricted-api-keys)、[错误码](https://docs.stripe.com/error-codes)、[错误类型](https://docs.stripe.com/api/errors)、[stripe-node 超时与重试](https://github.com/stripe/stripe-node#configuring-timeout) | 2026-12-28 | 文档 |
| PayPal | 同 Stripe 的同步与对账 Cron（读取订阅、到期取消；单次最多 20 秒、到点中止）；取消接口没有防重复的请求编号，结果不明时不重发（中止、限流与查不到只按文档和模拟验证，其余最近一次真账号跑通 2026-10-18）；Webhook 验签调用 PayPal API | 开发者控制台建 App、沙箱买卖家账号、注册 Webhook 并记录 Webhook ID | `packages/billing/src/paypal/`、`docs/05-billing.md`、`docs/runbooks/p2-payment-integration.md` | [Webhooks](https://developer.paypal.com/api/rest/webhooks/)、[沙箱](https://developer.paypal.com/sandbox-testing/overview)、[读订阅](https://developer.paypal.com/api/subscriptions/v1/subscriptions-get)、[取消订阅](https://developer.paypal.com/api/subscriptions/v1/subscriptions-cancel)、[防重复请求](https://developer.paypal.com/reference/guidelines/idempotency/)、[状态码](https://developer.paypal.com/api/rest/responses/) | 2026-12-28 | 文档 |
| Cloudflare Workers | `wrangler secret list --env <环境>` 核对密钥名（带预发的项目另有 `pnpm staging:check-secrets`）、`scripts/deploy/wait-healthy.mjs`（`/api/health` 与版本）、`scripts/deploy/deploy-web.mjs check`（资源解析后、数据库迁移前核对域名归属、路由占用、数据库地区与运行位置、第三方登录与前置的密钥名称；`check-build` 不联网，核对构建产物；`pnpm deploy:resources --apply` 创建资源前只核对域名归属、路由占用与第三方登录的密钥名称）、`scripts/deploy/verify-activation.mjs`（当前部署单一版本 100%、域名归属、主 Worker 无公开地址、运行位置）、`scripts/production/check-wrangler-envs.mjs`（静态配置）、静态资源缓存头用 `curl -sI https://<域名>/assets/<文件名>` 看 `cache-control`（模板仓库另有专用的 `apps/web/e2e/staging-acceptance/harden-csp.spec.ts`，生成器不带给衍生项目，含 `--staging on` 生成的项目，衍生项目一律用正式域名的 `curl` 查询；本次本地模拟，其他项目上次真账号核对为 2026-11-26） | `wrangler secret put` 写入密钥；首次部署；按实测填写主 Worker 的运行位置 | `apps/web/wrangler.front.jsonc`、`apps/web/wrangler.jsonc`、`apps/jobs/wrangler.jsonc`、`scripts/deploy/placement-regions.json`、`apps/web/public/_headers`、`docs/07-infrastructure.md` | [Limits](https://developers.cloudflare.com/workers/platform/limits/)、[Wrangler 命令](https://developers.cloudflare.com/workers/wrangler/commands/)、[Vite 环境选择](https://developers.cloudflare.com/workers/vite-plugin/reference/cloudflare-environments/)、[静态资源响应头](https://developers.cloudflare.com/workers/static-assets/headers/)、[Deployments API](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/deployments/methods/list/)、[Version metadata](https://developers.cloudflare.com/workers/runtime-apis/bindings/version-metadata/)、[Worker 详情 API](https://developers.cloudflare.com/api/workers/methods/get/)、[运行位置](https://developers.cloudflare.com/workers/configuration/placement/) | 2026-12-24 | 模拟 |
| Cloudflare Cache API 与 URL 清除 | Studio 在作品失效时检查清除 API 的 HTTP 状态和 `success` 字段 | 可选配置 Web 的 Zone ID 与 `Cache Purge` 令牌，用于跨机房清除旧版公开媒体 | `plugins/studio/src/worker/index.ts`、`plugins/studio/src/web/work-invalidation.ts`、[Studio 公开媒体](06-ai.md#studio-公开媒体) | [Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/)、[Purge API](https://developers.cloudflare.com/api/resources/cache/methods/purge/) | 2026-11-26 | 模拟 |
| Cloudflare R2 | `deploy-cloudflare` 技能：`wrangler r2 bucket list` | 部署解析可建应用桶。另需按用途配置 CORS、创建桶级 S3 令牌、备份桶 Bucket Lock | `packages/storage/src/cloudflare/`、`docs/07-infrastructure.md`、`docs/runbooks/restore.md` | [Workers API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)、[CORS](https://developers.cloudflare.com/r2/buckets/cors/) | 2026-11-26 | 真账号 |
| Cloudflare KV | `deploy-cloudflare` 技能：`wrangler kv namespace list` | 部署解析按名称查找或创建，生成两个应用的部署配置 | `packages/platform/src/cloudflare/index.ts`、`packages/auth/src/session.ts`、`docs/04-auth-and-tenancy.md`、`docs/05-billing.md` | [Limits](https://developers.cloudflare.com/kv/platform/limits/)、[同键写入](https://developers.cloudflare.com/kv/api/write-key-value-pairs/)、[一致性](https://developers.cloudflare.com/kv/concepts/how-kv-works/) | 2026-12-13 | 真账号 |
| Cloudflare Queues | `deploy-cloudflare` 技能：`wrangler queues list` | 部署解析按配置名查找或创建 email / events 队列与死信队列 | `apps/jobs/src/queues/`、`packages/platform/src/cloudflare/queue.ts`、`docs/runbooks/production-neon.md` | [配置](https://developers.cloudflare.com/queues/configuration/configure-queues/)、[死信队列](https://developers.cloudflare.com/queues/configuration/dead-letter-queues/) | 2026-11-26 | 真账号 |
| Cloudflare Workflows | `deploy-cloudflare` 技能：`wrangler workflows list` | 无（随 jobs 部署创建） | `apps/jobs/wrangler.jsonc`、`packages/platform/src/cloudflare/workflow.ts`、`docs/06-ai.md` | [Workflows](https://developers.cloudflare.com/workflows/) | 2026-10-15 | 真账号 |
| Cloudflare Cron Triggers | `/api/health` 的 `jobs.lastCronAt`；`check-wrangler-envs.mjs` 静态核对调度档位 | 在控制台观察心跳与数据库用量 | `apps/jobs/src/cron/`、`apps/jobs/wrangler.jsonc`、`docs/runbooks/production-neon.md` | [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/) | 2026-10-13 | 真账号 |
| Cloudflare Hyperdrive | `deploy-cloudflare` 技能：`wrangler hyperdrive list`；健康检查 `db.up` | 按计划准备关缓存与开缓存的配置，部署解析按名称填入 ID | `packages/db/src/client.ts`、`docs/07-infrastructure.md`、`docs/runbooks/production-neon.md` | [Hyperdrive](https://developers.cloudflare.com/hyperdrive/)、[Wrangler 命令](https://developers.cloudflare.com/hyperdrive/reference/wrangler-commands/) | 2026-11-26 | 真账号 |
| Cloudflare AI Gateway | — | 创建 Gateway、在 Provider Keys 存放服务商密钥（BYOK）、开启 Gateway 鉴权 | `packages/ai/src/text/model.ts`、`docs/06-ai.md`、`docs/07-infrastructure.md` | [AI Gateway](https://developers.cloudflare.com/ai-gateway/)、[BYOK](https://developers.cloudflare.com/ai-gateway/configuration/bring-your-own-keys/) | 2026-11-26 | 真账号 |
| Cloudflare Workers AI | — | 无（绑定即可用；模型在后台配置） | `packages/ai/src/media/workers-ai.ts`、`docs/06-ai.md` | [Workers AI](https://developers.cloudflare.com/workers-ai/) | 2026-10-15 | 真账号 |
| Cloudflare Turnstile | `pnpm --filter @saas/web exec wrangler secret list --env production` 核对 web 的密钥名（这些密钥只在 web；带预发的项目另有 `pnpm staging:check-secrets`）；运行时调用 siteverify | 创建站点，填写允许的主机名与站点公开 key | `packages/auth/src/protection.ts`、`docs/04-auth-and-tenancy.md` | [服务端校验](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/)、[测试](https://developers.cloudflare.com/turnstile/troubleshooting/testing/) | 2026-12-03 | 文档 |
| Cloudflare Tunnel 与 Workers VPC | — | 历史链路：建 Tunnel、运行 cloudflared、创建 Workers VPC 服务（现已改用 Neon） | `infra/local/docker-compose.yml`、`docs/07-infrastructure.md`、`docs/runbooks/selfhost-proxy.md` | [Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/)、[Workers VPC](https://developers.cloudflare.com/workers-vpc/) | 2026-10-03 | 真账号 |
| Cloudflare Durable Objects 与 Agents SDK | — | 声明 DO 绑定与迁移标签；限流的计数 Worker 随发布自动部署；升级 SDK 时按升级说明操作 | `plugins/agents/`、`packages/platform/src/cloudflare/rate-limit-counter.ts`、`apps/web/wrangler.limiter.jsonc`、`apps/web/wrangler.jsonc`、`docs/06-ai.md` | [Durable Objects](https://developers.cloudflare.com/durable-objects/)、[生命周期](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/)、[价格](https://developers.cloudflare.com/durable-objects/platform/pricing/)、[Agents](https://developers.cloudflare.com/agents/) | 2026-12-28 | 真账号 |
| Cloudflare Web Analytics | — | 填写 `analytics.cloudflareToken`（默认已改用 Plausible）；脚本自己读取当前地址与来源、不能脱敏，带令牌的地址不加载 | `apps/web/src/features/analytics/head.ts`、`docs/analytics.md` | [Web Analytics](https://developers.cloudflare.com/web-analytics/)、[上报字段](https://developers.cloudflare.com/speed/observatory/rum-beacon/)、[站内导航设置](https://developers.cloudflare.com/web-analytics/get-started/web-analytics-spa/) | 2026-12-23 | 文档 |
| Cloudflare DNS 与自定义域名 | `scripts/deploy/deploy-web.mjs check` 在发布前只读核对域名归哪个 Worker、有没有同名 DNS 记录与路由占用；`pnpm growth:provision` 查询 zone、验证记录和令牌，执行模式只新增落在该 zone 内的 Google 验证 TXT 与指向 `verify.bing.com` 的 CNAME（代码白名单限制，不跟随重定向） | 添加 Zone、在前置 Worker 配置 `routes` 的 `custom_domain`，处理同名 DNS 记录，为增长接入提供 `cloudflare-api-token` | `apps/web/wrangler.front.jsonc`、`docs/runbooks/production-neon.md`、`docs/runbooks/growth-provision.md` | [Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)、[Routes](https://developers.cloudflare.com/workers/configuration/routing/routes/)、[DNS API](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/create/)、[API 令牌权限](https://developers.cloudflare.com/fundamentals/api/reference/permissions/) | 2026-12-28 | 真账号 |
| Cloudflare 爬虫与机器人设置 | `pnpm --filter @saas/web check:geo <站点地址>` 只读核对 `robots.txt` 有没有被加托管内容、AI 爬虫能否直接读到公开页；接口 `GET /zones/{zone_id}/bot_management` 读各开关 | 三类 AI 爬虫策略都选放行，关闭 Bot Preference Sync、AI Labyrinth、Bot Fight Mode | `apps/web/scripts/check-geo.mjs`、`docs/runbooks/production-neon.md`、`docs/runbooks/launch-gate.md` | [AI 爬虫策略](https://developers.cloudflare.com/bots/additional-configurations/block-ai-bots/)、[托管 robots.txt](https://developers.cloudflare.com/bots/additional-configurations/managed-robots-txt/)、[AI Labyrinth](https://developers.cloudflare.com/bots/additional-configurations/ai-labyrinth/)、[Bot Fight Mode](https://developers.cloudflare.com/bots/get-started/bot-fight-mode/)、[接口](https://developers.cloudflare.com/api/resources/bot_management/methods/get/) | 2026-12-29 | 文档 |
| Neon | 健康检查 `db.up`；`scripts/production/verify-restore.mjs` 核对恢复库 | 控制台建项目、受限角色、预算与 PITR 设置、恢复分支 | `packages/db/src/client.ts`、`docs/runbooks/production-neon.md` | [Neon CLI](https://neon.com/docs/cli)、[API keys](https://neon.com/docs/manage/api-keys) | 2026-11-15 | 真账号 |
| fal.ai | — | 申请 `FAL_KEY` | `packages/ai/src/media/fal.ts`、`docs/06-ai.md` | [Queue API](https://fal.ai/docs/documentation/model-apis/inference/queue) | 2026-10-15 | 真账号 |
| kie.ai | 单任务查询 `GET /api/v1/jobs/recordInfo?taskId=`（适配器轮询使用）；余额 `GET /api/v1/chat/credit` | 申请 `KIE_API_KEY`；在设置页生成 webhookHmacKey 存为 `KIE_WEBHOOK_SECRET`；默认不启用，在后台「运行时设置 › 媒体服务商」（`ai.mediaProviders`）勾选 `kie`。条款风险见 `docs/06-ai.md` | `packages/ai/src/media/kie.ts`、`docs/06-ai.md` | [Getting Started](https://docs.kie.ai/getting-started)、[统一任务接口](https://docs.kie.ai/market/quickstart)、[查询任务](https://docs.kie.ai/market/common/get-task-detail)、[回调验签](https://docs.kie.ai/common-api/webhook-verification) | 2026-11-30 | 真账号 |
| Replicate | 默认 webhook 签名密钥可经 `GET https://api.replicate.com/v1/webhooks/default/secret` 查询 | 申请 API token；取得 webhook 签名密钥后存为 `REPLICATE_WEBHOOK_SECRET` | `packages/ai/src/media/replicate.ts`、`docs/06-ai.md` | [HTTP API](https://replicate.com/docs/reference/http)、[验证 webhook](https://replicate.com/docs/topics/webhooks/verify-webhook)、[数据保留](https://replicate.com/docs/topics/predictions/data-retention) | 2026-11-30 | 真账号 |
| OpenRouter | 余额 `GET https://openrouter.ai/api/v1/credits`；密钥信息 `GET https://openrouter.ai/api/v1/key` | 申请 API Key 存为 `OPENROUTER_API_KEY`（web 与 jobs），后台登记 `provider=openrouter` 的文本模型 | `packages/ai/src/text/model.ts`、`docs/06-ai.md` | [API 概览](https://openrouter.ai/docs/api-reference/overview)、[AI Gateway](https://developers.cloudflare.com/ai-gateway/usage/providers/openrouter/) | 2026-11-30 | 模拟 |
| DeepSeek | — | 申请 API Key，或存入 AI Gateway Provider Keys | `packages/ai/src/text/model.ts`、`docs/06-ai.md` | [API 文档](https://api-docs.deepseek.com/) | 2026-11-25 | 真账号 |
| OpenAI | — | 申请 API Key，或配置兼容端点 `OPENAI_BASE_URL` | `packages/ai/src/text/model.ts`、`docs/06-ai.md` | [API 参考](https://developers.openai.com/api/reference/overview) | 2026-10-17 | 模拟 |
| Anthropic | — | 申请 API Key，或存入 AI Gateway Provider Keys | `packages/ai/src/text/model.ts`、`docs/06-ai.md` | [API 概览](https://platform.claude.com/docs/en/api/overview) | 2026-10-15 | 模拟 |
| Google AI Studio | — | 申请 Gemini API Key（`GOOGLE_API_KEY`） | `packages/ai/src/text/model.ts`、`docs/06-ai.md` | [API keys](https://aistudio.google.com/docs/api-key) | 2026-10-15 | 模拟 |
| Resend | 只在 jobs 的 `EMAIL_TRANSPORT=resend` 时需要：`pnpm --filter @saas/jobs exec wrangler secret list --env production` 核对 `RESEND_API_KEY`（`log`、`cloudflare` 通道不需要它，见 [基础设施](07-infrastructure.md) 的发信通道说明；带预发的项目另有 `pnpm staging:check-secrets`） | 添加发信域名并按控制台提示配置 DNS，等待 Verified | `packages/email/src/resend.ts`、`docs/04-auth-and-tenancy.md`、`docs/runbooks/production-neon.md` | [域名](https://resend.com/docs/dashboard/domains/introduction)、[查询域名](https://resend.com/docs/api-reference/domains/get-domain) | 2026-11-25 | 文档 |
| Cloudflare Email Sending | `deploy-cloudflare` 技能：`wrangler email sending list <域名>` 查发件域名开通状态 | `wrangler email sending enable <域名>` 开通发件域名（自动写 DNS）；jobs 设 `EMAIL_TRANSPORT=cloudflare` 与 `EMAIL_FROM`；发给任意收件人需 Workers Paid | `packages/email/src/cloudflare.ts`、`apps/jobs/src/queues/email.ts`、`apps/jobs/wrangler.jsonc`、`docs/07-infrastructure.md` | [Workers API 与错误码](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/)、[发信绑定](https://developers.cloudflare.com/email-service/configuration/send-bindings/)、[域名](https://developers.cloudflare.com/email-service/configuration/domains/)、[价格](https://developers.cloudflare.com/email-service/platform/pricing/)、[额度](https://developers.cloudflare.com/email-service/platform/limits/) | 2026-12-14 | 文档 |
| Google OAuth | `pnpm --filter @saas/web exec wrangler secret list --env production` 核对 web 的密钥名（这些密钥只在 web；带预发的项目另有 `pnpm staging:check-secrets`） | 在 Google Cloud 创建 OAuth 客户端，登记回调 `/api/auth/callback/google` | `apps/web/src/features/auth/options.ts`、`packages/auth/src/env.ts`、`packages/auth/src/oauth-email.ts`、`docs/04-auth-and-tenancy.md` | [Web 服务端 OAuth](https://developers.google.com/identity/protocols/oauth2/web-server)、[ID token 邮箱归属](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token) | 2026-12-28 | 文档 |
| GitHub OAuth | `pnpm --filter @saas/web exec wrangler secret list --env production` 核对 web 的密钥名（这些密钥只在 web；带预发的项目另有 `pnpm staging:check-secrets`） | 在 Developer settings 创建 OAuth App，登记回调 `/api/auth/callback/github` | `apps/web/src/features/auth/options.ts`、`packages/auth/src/env.ts`、`docs/04-auth-and-tenancy.md` | [授权 OAuth App](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps) | 2026-10-04 | 模拟 |
| Plausible | `pnpm growth:provision --only plausible` 经 SSH / `bin/plausible rpc` 查站点、目标与自定义属性，执行模式补齐缺项。发布门禁核对页面注入的站点 | 配置自建实例、SSH 与属主邮箱。RPC 不可用时在后台补齐站点、目标与属性 | `scripts/growth/steps/plausible.mjs`、`apps/web/src/features/analytics/`、`docs/analytics.md` | [Community Edition v3.2.1](https://github.com/plausible/community-edition/tree/v3.2.1)、[RPC 对应源码](https://github.com/plausible/analytics/tree/v3.2.1)、[目标配置](https://plausible.io/docs/goal-conversions) | 2026-12-02 | 真账号 |
| pvuv | `pnpm growth:provision --only pvuv` 按域名查询 site，执行模式补建。发布门禁核对页面的 site ID。nightly `pvuv-fjs-check` 只读下载 `f.js`，核对固定哈希与传输方式，变化时开 issue | 提供可建站的全站点令牌，配置公开 site ID。需要时在后台手工建站 | `scripts/growth/steps/pvuv.mjs`、`apps/web/src/features/analytics/`、`docs/analytics.md`、`docs/runbooks/growth-provision.md`、`scripts/check-pvuv-fjs.mjs`、`docs/runbooks/pvuv-fjs.md` | [REST API](https://api.pvuv.ai/docs/api.md)、[浏览器接入](https://api.pvuv.ai/docs/tracking.md) | 2026-12-02 | 文档 |
| Google Site Verification / Search Console | `pnpm growth:provision --only gsc` 核对网域资源与所有权，执行模式验证站点并提交 sitemap | 同意屏幕用外部类型、保持测试状态，站点所有者账号为测试用户；建桌面 OAuth 客户端并以该账号授权，7 天后重跑 `login google` 续期（可在 `growth-google-account` 配置期望账号，授权账号不一致时不写入刷新令牌）。需要时手工验证网域并提交 sitemap | `scripts/growth/steps/gsc.mjs`、`docs/runbooks/growth-provision.md` | [Site Verification](https://developers.google.com/site-verification/v1/webResource/getToken)、[资源添加](https://developers.google.com/webmaster-tools/v1/sites/add)、[sitemap 提交](https://developers.google.com/webmaster-tools/v1/sitemaps/submit)、[桌面 OAuth](https://developers.google.com/identity/protocols/oauth2/native-app)、[OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect)、[发布状态](https://support.google.com/cloud/answer/15549945?hl=en) | 2026-12-03 | 文档 |
| Bing Webmaster | `pnpm growth:provision --only bing` 用 JSON API 核对验证状态与 sitemap，执行模式验证站点并补交 | 生成 API key。自动验证失败时在后台从 GSC 导入，或按后台提示验证 | `scripts/growth/steps/bing.mjs`、`docs/runbooks/growth-provision.md` | [API 访问](https://learn.microsoft.com/en-us/bingwebmaster/getting-access)、[API 协议](https://learn.microsoft.com/en-us/bingwebmaster/api-protocols)、[添加与验证](https://www.bing.com/webmasters/help/add-and-verify-site-12184f8b) | 2026-12-02 | 真账号 |
| Sentry | `scripts/sentry-probe.mjs`（发送事件后经 API 查询）；`scripts/sentry-node-maps.mjs` 上传 source map | 创建项目、取得 DSN 与 auth token | `apps/web/src/server/cloudflare/sentry.ts`、`docs/runbooks/sentry.md`、`docs/runbooks/sentry-node-adapter.md` | [Cloudflare SDK](https://docs.sentry.io/platforms/javascript/guides/cloudflare/)、[事件 API](https://docs.sentry.io/api/events/list-a-projects-error-events/) | 2026-10-16 | 真账号 |
| GitHub Actions 与 GHCR | `scripts/production/check-release.mjs`（`gh api` 查询发布 run）；`deploy/selfhost/images/registry.mjs`（GHCR manifest）；`gh api repos/<私有仓库>/actions/runners` 查自建执行机是否在线；`gh api repos/<repo>/commits/<sha>/statuses` 查 Mac 写回的 `nightly-mac/*` 结果 | 配置 environments 与 secrets、发布审批；私有仓库、自建执行机的账号与注册、写回结果的专用 GitHub App 与 `NIGHTLY_MAC_REPORTER`、`NIGHTLY_MAC_REPO` 变量 | `.github/workflows/`、`deploy/selfhost/images/`、`docs/ci.md`、`docs/runbooks/self-hosted-runner.md` | [Environments API](https://docs.github.com/en/rest/deployments/environments)、[Container registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)、[自建执行机](https://docs.github.com/en/actions/reference/runners/self-hosted-runners)、[执行机 REST](https://docs.github.com/en/rest/actions/self-hosted-runners)、[提交状态 REST](https://docs.github.com/en/rest/commits/statuses)、[工作流取自哪个提交](https://docs.github.com/en/actions/concepts/workflows-and-actions/workflows) | 2026-12-09 | 真账号 |
| Telegram | — | 在后台「运维通知」填写 Bot token 与 chat ID | `apps/jobs/src/notifications/operations.ts`、`packages/db/src/settings.ts` | [Bot API](https://core.telegram.org/bots/api) | 2026-10-14 | 模拟 |
| Discord | — | 在后台「运维通知」填写 Webhook URL | `apps/jobs/src/notifications/operations.ts`、`packages/db/src/settings.ts` | [Webhook](https://docs.discord.com/developers/resources/webhook) | 2026-10-14 | 模拟 |
| 汇率源 open.er-api.com | — | 无（免密钥）；页面须保留来源署名 | `packages/shared/src/fx.ts`、`docs/05-billing.md` | [免费接口说明](https://www.exchangerate-api.com/docs/free) | 2026-11-16 | 模拟 |
| IndexNow | `scripts/production/submit-indexnow.mjs`（生产发布对比部署前后站点地图，只提交新增和 lastmod 变化或新填的地址，只发 `api.indexnow.org` 一个端点，失败不阻塞；只自动提交主站；`full` 全量仅用于新站上线，或一版真实改动超过 50 个时补交一次），亦可用 `pnpm growth:provision --only indexnow` 补交；`curl -s https://<域名>/<密钥>.txt` 核对密钥文件 | 配置 IndexNow key，自托管可手动运行提交 | `apps/web/src/features/seo/indexnow-key.ts`、`packages/config/src/indexnow.ts`、`apps/web/src/routes/indexnow[.]txt.ts`、`docs/analytics.md`、`docs/runbooks/growth-provision.md` | [文档](https://www.indexnow.org/documentation)、[FAQ](https://www.indexnow.org/faq)、[必应说明](https://www.bing.com/indexnow/getstarted)、[Yandex 密钥说明](https://yandex.com/support/webmaster/en/indexnow/key) | 2026-12-23 | 模拟 |
| PostHog | — | 填写项目 key 与 host（默认关闭） | `apps/web/src/features/analytics/client.ts`、`docs/analytics.md` | [JS 库](https://posthog.com/docs/libraries/js) | 2026-10-14 | 模拟 |
| Microsoft Clarity | — | 填写 `clarityProjectId` 并更新隐私政策（默认关闭） | `apps/web/src/features/analytics/track.ts`、`clarity-gate.ts`、`docs/analytics.md` | [手动接入](https://learn.microsoft.com/en-us/clarity/setup-and-installation/clarity-setup)、[上报与导航源码](https://github.com/microsoft/clarity/tree/master/packages/clarity-js) | 2026-11-05 | 模拟 |
| Caddy 与 ACME | Caddy 容器健康检查（管理端口） | 域名解析到主机、选择 ACME 或已有代理 | `deploy/selfhost/Caddyfile`、`deploy/selfhost/README.md`、`docs/runbooks/selfhost-proxy.md` | [Automatic HTTPS](https://caddyserver.com/docs/automatic-https) | 2026-10-16 | 真账号 |
| SMTP | — | 填写 SMTP 主机、端口与凭据 | `packages/email/src/node/smtp.ts`、`packages/config/src/node-schema.ts` | [SMTP transport](https://nodemailer.com/smtp) | 2026-10-17 | 模拟 |
| S3 兼容对象存储 | `deploy/selfhost/object-storage-health.sh`（内置 SeaweedFS） | 外部 S3 / R2：创建桶与访问密钥并填写端点 | `packages/storage/src/node/client.ts`、`deploy/selfhost/README.md`、[Studio 公开媒体](06-ai.md#studio-公开媒体) | [R2 S3 API](https://developers.cloudflare.com/r2/api/s3/api/)、[SeaweedFS S3](https://github.com/seaweedfs/seaweedfs/wiki/Amazon-S3-API)、[S3 GetObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html) | 2026-11-26 | 文档 |
| WAL-G | `deploy/selfhost/backup/backup.py`（`wal-g backup-list`，作为健康检查） | 配置备份桶与密钥、执行恢复演练 | `deploy/selfhost/backup/`、`docs/runbooks/selfhost-backup.md`、`docs/runbooks/selfhost-restore.md` | [PostgreSQL](https://wal-g.readthedocs.io/PostgreSQL/) | 2026-10-16 | 真账号 |
| Redis 与 Valkey | `deploy/selfhost/valkey-health.sh`；Node `/api/health` 缓存探测 | 无（随自托管栈启动） | `packages/platform/src/node/cache.ts`、`deploy/selfhost/README.md`、`docs/platform-node-adapters.md` | [Valkey](https://valkey.io/docs/) | 2026-10-16 | 真账号 |

<!-- template-only:start -->
## 核对依据（模板）

日期来自仓库文档与已归档 change，原始记录在私有证据库。本次回填（2026-11-25）没有新跑真账号验收。
`模拟` 行的日期取引入对应单测或夹具的 change 的归档日。

- Stripe：2026-11-15 staging 测试模式购买（`add-billing-coexistence` 4.3）；完整矩阵 2026-10-09。
- PayPal：2026-10-18 沙箱月付、年付首付与退款（`docs/05-billing.md`）；自然续费未验证，交给衍生项目。
- Cloudflare Workers：staging 持续自动部署，最近有日期的记录为 2026-11-15。
- R2、Hyperdrive、Sentry、DNS 与自定义域名：2026-10-16 生产演示实例（已于 2026-10-18 拆除）。
- 预发换固定域名（2026-12-28）：Stripe、PayPal 按官方文档核对已有通知端点可以原地改地址；Google OAuth 按官方文档核对回调地址须逐一登记；自定义域名按官方文档核对 DNS 与证书由平台自动建立，并在真账号只读确认新域名没有同名 DNS 记录；`deploy-web.mjs check` 的归属与路由核对只用替身验证过。
- KV：2026-10-04 staging 会话存储；Queues：2026-10-09 staging 支付回调经 events 队列。
- Workflows、Workers AI、AI Gateway、fal.ai：2026-10-15 前后的 staging 媒体与对话验收。
- Cron Triggers：2026-10-13 起 staging reduced 调度。Turnstile：2026-10-09 staging 注册冒烟使用真实令牌；2026-12-03 按[服务端校验](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/)核对错误码、令牌最长 2048 字符与超时建议（update-turnstile-unavailable）。同日按[测试](https://developers.cloudflare.com/turnstile/troubleshooting/testing/)与[小组件参数](https://developers.cloudflare.com/turnstile/get-started/client-side-rendering/widget-configurations/)核对 action 规则，并实际调用测试 secret 确认成功响应不含 `action`（update-turnstile-action）。
- 限流：原生 Rate Limiting 绑定按运行实例各自计数，2026-10-25、2026-11-12 与 2026-12-28 三次实测线上拦不住，已改用 Durable Object 精确计数（`add-front-worker` design §14）。
- Tunnel 与 Workers VPC：2026-10-03 探针，资源已于 2026-10-10 删除，仅作历史。
- Durable Objects 与 Agents SDK、DeepSeek：`add-ai-agents` 9.3 staging 真实模型验收；仓库没有运行日期，取该 change 归档日 2026-11-25。
- Neon：staging 库持续使用，最近有日期的只读核对为 2026-11-15。
- Plausible：2026-11-05 模板 staging；衍生项目 2026-11-12 生产双站另有记录。
- GitHub Actions 与 GHCR：最近记录的发布 run 为 2026-10-18。
- Caddy 与 ACME、S3 兼容对象存储（外部 R2）、WAL-G、Valkey：2026-10-16 自托管服务器实机验收。
- Cloudflare Email Sending：2026-12-14 按官方文档核对绑定接口、错误码与开通方式，单元测试用模拟绑定；尚无真实发送记录，因此标 `文档`。
- Resend：2026-10-16 只用 DoH 核对了 DNS 记录，没有真实发送记录，因此标 `文档`（按官方文档于 2026-11-25 核对）。
- OpenAI：只有本地兼容 SSE 夹具（`add-selfhost-foundation`）；Anthropic、Google AI Studio：只有模型构造与能力单测（`add-ai-text-chat`）。
- Google / GitHub OAuth：P1 只做了 mock 回调。Telegram、Discord、PostHog：`add-observability-and-optional-features` 的单测与 e2e。
- 汇率源：`add-fx-rates` 单测（真实接口任务未勾选）；IndexNow、Clarity：`add-analytics-plausible-geo` 单测。SMTP：自托管 SMTP 捕获夹具。
- Cloudflare Web Analytics：没有真账号记录；`playwright.token-address.config.ts` 用脚本替身覆盖加载、停用与上报内容。

### 已脱敏的现有文档

按 add-ops-safeguards 拍板 Q4，以下文档中的 Cloudflare 账号与 Zone ID、Neon 组织/项目/endpoint/分支 ID、Stripe 沙箱账号与对象 ID、PayPal 订阅与资源 ID
已替换为占位符（同一原值在各文件中使用同一占位符），原值对照表在私有证据库 `saas-template-evidence:add-ops-safeguards/third-party/redaction-map-2026-11-25.json`，git 历史不改写：
`docs/05-billing.md`、`docs/runbooks/` 下的 `p2-acceptance-stripe.md`、`p2-acceptance-paypal.md`、`p2-payment-integration.md`、
`p2-staging-preparation.md`、`staging-neon.md`、`production-neon.md`、`hyperdrive-tunnel.md`，以及两个已归档 change 的 `tasks.md`。
wrangler 配置中部署必需的资源 ID 与录制夹具（`packages/billing/src/*/fixtures/recorded/`）不在本次范围。
<!-- template-only:end -->

## 可改为自动查询

以下状态目前靠人工核对，但官方提供了查询接口，后续可写成只读检查脚本（本表只记录，不在本次实现）：

| 第三方 | 可查询的状态 | 接口 |
|---|---|---|
| PayPal | 已注册 Webhook 与订阅事件 | [Webhooks Management v1 · List webhooks](https://developer.paypal.com/api/webhooks/v1) |
| Resend | 发信域名验证状态 | [Retrieve Domain](https://resend.com/docs/api-reference/domains/get-domain) |
| Cloudflare Email Sending | 发件域名开通状态与设置、发信量和送达率（2026-12-14 核对） | `wrangler email sending list [域名]` / `wrangler email sending settings <域名>`（[Wrangler 4.146 帮助](https://developers.cloudflare.com/email-service/configuration/domains/)）、账户发信额度 `GET /accounts/{account_id}/email/sending/limits`（[Get limits](https://developers.cloudflare.com/api/email-sending/limits/methods/get/)）、[Email Sending REST API](https://developers.cloudflare.com/api/resources/email_sending/)、[发信统计（GraphQL）](https://developers.cloudflare.com/email-service/observability/metrics-analytics/) |
| Cloudflare Hyperdrive | 配置的源站与缓存设置 | [`wrangler hyperdrive get`](https://developers.cloudflare.com/hyperdrive/reference/wrangler-commands/) |
| Cloudflare R2 | 桶的 CORS 规则 | [`wrangler r2 bucket cors list`](https://developers.cloudflare.com/r2/reference/wrangler-commands/) |
| GitHub Actions | environments、保护规则与 secrets 名称 | [Environments API](https://docs.github.com/en/rest/deployments/environments) |
| Sentry | 项目最近事件与 release | [事件 API](https://docs.sentry.io/api/events/list-a-projects-error-events/) |
| Neon | 项目、分支与计算设置 | [Neon CLI](https://neon.com/docs/cli) |
| 运维通知（Telegram / Discord） | 渠道配置是否可投递 | 后台测试发送（待实现） |

## SDK 依赖登记

`scripts/third-party-deps.json` 维护「受监视的依赖名模式 → 本表的行」：

- `watch`：受监视的依赖名正则（如 `^stripe$`、`^@ai-sdk/`、`^@aws-sdk/`、`^@sentry/`）。
- `packages`：依赖名 → 本表「第三方」列的名称。
- `ignore`：匹配受监视模式但不连接第三方服务的依赖，必须写原因（如只提供前端 hooks 的 `@ai-sdk/react`）。

任何 workspace 的 `package.json` 新增匹配 `watch` 的依赖而不在 `packages` 或 `ignore` 中时，`pnpm check` 失败；
新增第三方时先在本表加行，再加映射。
