# 05 · 计费：支付、订阅、积分、权益

## 1. 商业模型

- **订阅套餐**（`plan.type='subscription'`）：按月/年付费，**每月**发放一批积分（年付也按月发放，见 §4「年付按月发放」），并解锁一组权益（可用模型、并发数、席位等）。
- **积分包**（`plan.type='credit_pack'`）：一次性购买，发放一批有效期较长的积分，不改变权益（或只附加少量权益）。
- **免费档**：`plan.key='free'`，无需支付记录；注册赠送积分 `signupBonusCredits`（邮箱已验证的新用户登录后自动发放，见 §4「注册赠送防刷」）。
- 币种：模板默认单币种（`billing.currency`），多币种作为后续扩展（`plan_price` 已按 currency 建模）。
  Stripe Checkout 显式传 `adaptive_pricing: { enabled: false }`，买家所在地不会改变扣款币种；
  回调中出现非 USD 金额时 `money()` 抛出 `BILLING_CURRENCY_MISMATCH`，见 §3「不可重试的失败」。

## 2. 支付 Provider 抽象

```ts
// packages/billing/src/provider.ts
export interface PaymentProvider {
  id: 'stripe' | 'paypal' | 'creem' | 'paddle' | 'polar'
  capabilities: {
    portal: boolean          // 平台是否自带客户自助门户
    changePlan: boolean      // 是否支持订阅内升降级
    refundsViaApi: boolean
    merchantOfRecord: boolean
  }
  createCheckout(input: {
    workspaceId: string
    userId: string
    price: PlanPrice          // 内部价格，含 provider_price_id
    mode: 'subscription' | 'one_time'
    successUrl: string
    cancelUrl: string
    customerEmail: string
  }): Promise<{ url: string; providerRef: string }>

  /** 一次性付款在用户返回后需要显式确认的平台（PayPal capture） */
  confirmCheckout?(providerRef: string): Promise<void>

  /** 返回该次投递的平台事件 ID（去重键）及拆分出的内部事件；一次投递可拆出多个内部事件 */
  verifyWebhook(req: Request, rawBody: string): Promise<{ providerEventId: string; events: NormalizedEvent[] }>
  cancelSubscription(subId: string, opts: { atPeriodEnd: boolean; signal?: AbortSignal }): Promise<void>
  resumeSubscription?(subId: string): Promise<void>
  changePlan?(subId: string, newPrice: PlanPrice): Promise<void>
  getPortalUrl?(customerId: string, returnUrl: string): Promise<string>
  refund?(paymentId: string, amount?: number): Promise<void>
}
```

### 内部统一事件

```ts
type NormalizedEvent =
  | { type: 'checkout.completed'; ... }          // 用于关联 workspace 与平台客户/订阅
  | { type: 'subscription.activated'; ... }
  | { type: 'subscription.updated'; ... }        // 升降级、cancel_at_period_end 变化
  | { type: 'subscription.renewed'; paymentId; periodStart; periodEnd; ... }
  | { type: 'subscription.past_due'; ... }
  | { type: 'subscription.canceled'; ... }       // 进入终止状态
  | { type: 'payment.succeeded'; kind: 'one_time' | 'initial' | 'renewal' | 'adjustment'; ... }
  | { type: 'payment.refunded'; ... }
  | { type: 'payment.disputed'; ... }
```

每个事件都携带 `provider`、`occurredAt`，以及用于定位本地记录的**平台对象 ID**（`providerSubscriptionId` / `providerOrderId` / `providerPaymentId` 等）。

**Workspace 的解析规则**：
- metadata / `custom_id` 中的 `workspaceId` **只在首次关联时使用**（`checkout.completed`、订阅首次出现），用于建立 `billing_customer` / `subscription` / `purchase` 记录。
- 之后的所有事件（续费、退款、争议、状态变更）一律通过平台对象 ID 查本地表得到 `workspaceId`，不依赖事件里是否带 metadata（PayPal 的续费 `PAYMENT.SALE.COMPLETED` 只保证带 `billing_agreement_id`）。
- 查不到本地记录时：先通过 API 拉取该对象，用其 metadata / `custom_id` 补建；仍无法关联则标记 `webhook_event.status='failed'` 并告警，不静默丢弃。

### 平台事件映射与验证状态

| 内部事件 | Stripe | PayPal |
|---|---|---|
| checkout.completed（仅关联，不发积分） | `checkout.session.completed` | `CHECKOUT.ORDER.APPROVED` / `BILLING.SUBSCRIPTION.ACTIVATED` |
| subscription.activated | `customer.subscription.created`（status=active/trialing） | `BILLING.SUBSCRIPTION.ACTIVATED` |
| subscription.updated | `customer.subscription.updated` | `BILLING.SUBSCRIPTION.UPDATED` |
| payment.succeeded(initial) | `invoice.paid`（billing_reason=`subscription_create`） | 订阅的首笔 `PAYMENT.SALE.COMPLETED` |
| subscription.renewed / payment.succeeded(renewal) | `invoice.paid`（billing_reason=`subscription_cycle`；月付↔年付周期末切换的新周期首期为 `subscription_update`，见下文） | 后续 `PAYMENT.SALE.COMPLETED`（带 billing_agreement_id） |
| subscription.past_due | `invoice.payment_failed` | `BILLING.SUBSCRIPTION.PAYMENT.FAILED` / `SUSPENDED` |
| subscription.canceled | `customer.subscription.deleted` | `BILLING.SUBSCRIPTION.CANCELLED` / `EXPIRED` |
| payment.succeeded(one_time) | `checkout.session.completed`（mode=payment, paid）；延迟到账的付款方式为 `checkout.session.async_payment_succeeded` | `PAYMENT.CAPTURE.COMPLETED` |
| payment.refunded | `charge.refunded` | `PAYMENT.CAPTURE.REFUNDED` / `PAYMENT.SALE.REFUNDED` |
| payment.disputed | `charge.dispute.created` | `CUSTOMER.DISPUTE.CREATED` |

> Stripe 的真实录制见 `packages/billing/src/stripe/fixtures/recorded`。PayPal 已提交此前 8 条及 2026-10-18 新增 4 条真实 Sandbox 回调（Sale 月付/年付首付、部分/全额退款）；自然续费、争议和其他终态事件尚无真实录制，不能视为这些场景已通过。

**订阅积分只由「付款成功」事件发放**：首付与续费都走 `payment.succeeded(initial|renewal)`，`checkout.session.completed` 只负责关联 workspace 与平台客户/订阅，从而避免首付被发两次积分。Stripe 中 `billing_reason=subscription_update`（升级按比例补差价）记为 `payment.kind='adjustment'`，关联原订阅并保留实际付款和退款记录，不发积分；只有 `initial` / `renewal` 付款发放订阅积分，见 §6。例外是月付↔年付在周期末以 `billing_cycle_anchor=phase_start` 切换时开出的新周期首期：Stripe 同样标为 `subscription_update`，但发票的订阅行只有一条非按比例的整周期行、没有任何按比例行，`classifyStripeBillingReason` 据此归为 `renewal`，按发票行的周期入账并按新价格所属套餐发放该周期首月积分（真实录制 `interval-change-renewal-*`）。含按比例行的 `subscription_update` 仍是 adjustment。

**`payment.provider_payment_id` 的取值**（退款/争议事件靠它找回原付款）：

| 平台 | 取值 | 退款/争议事件中的对应字段 |
|---|---|---|
| Stripe | PaymentIntent ID（`pi_...`） | `charge.payment_intent`、`dispute.payment_intent` |
| PayPal 一次性 | Capture ID | `PAYMENT.CAPTURE.REFUNDED` 中 links 指向的 capture |
| PayPal 订阅 | Sale ID | `PAYMENT.SALE.REFUNDED` 的 `sale_id` |

> Stripe SDK 23.0.0 锁定 API `2026-09-30.endive`；真实 invoicePayments / PaymentIntent 录制和映射已通过 billing 3.2，见 `packages/billing/src/stripe/recorded.test.ts`。

### Stripe 实现要点
- SDK 初始化使用 `httpClient: Stripe.createFetchHttpClient()`；验签使用 `constructEventAsync`（Web Crypto）。
- 创建结账时，同一次请求在 Checkout Session 的 `metadata` 及对应的单次付款 `payment_intent_data.metadata` 或订阅
  `subscription_data.metadata` 写入三个关联编号 `workspaceId`、`planPriceId`、`userId` 和项目标识 `app`（来自 `billing.appId`）。
  项目标识也用来忽略同一 Stripe 账户下别的项目的通知，见 [§3](#忽略别的项目的-stripe-通知)。PayPal 沿用原有字段，不参与判断。
  Stripe 结账在原幂等键前加 `v4:`（`v2:` 起加了项目标识，`v3:` 起总是带空间客户、不再带 `customer_email`，`v4:` 起成功回跳地址带结账编号占位 `{CHECKOUT_SESSION_ID}`），发布与回滚各用对应版本的键。同一版本用相同的参数重试时，Stripe 可返回该版本的已有会话。
  2026-12-04 核对。[Stripe 结账元数据](https://docs.stripe.com/metadata#set-metadata-indirectly) · [Stripe 幂等请求](https://docs.stripe.com/api/idempotent_requests)
- **订阅的卡账单站名**（`billing.statementSuffix`，默认 `null` 不加）：多个站共用一个 Stripe 账户时设成本站名（2–10 个大写拉丁字母、数字或空格，至少一个字母）。
  只作用于价格同步（测试模式 `billing:sync` 与正式环境 `billing:sync-stripe-live`）**之后新建**的订阅商品：商品描述设为「账户缩短前缀 后缀」，
  订阅首付与续费的账单按它显示。账户的有效缩短前缀：显式设了 `statement_descriptor_prefix` 就用它，没设时取静态描述前 10 个字符；
  完整描述须 5–22 个字符、不含 `<>\'"*`，超长时报错让缩短后缀。已有商品与已有订阅不改，需要时在 Stripe 后台手动改。
  一次性付款（积分包）的结账不带站名、不受这个配置影响；PayPal 也不带。独立 Stripe 账户的站点用账户自己的名称，保持 `null`。
  已有自己一次性付款站名逻辑的衍生项目（如 xuanxue-saas 按站点给积分包结账加 `statement_descriptor_suffix`）同步模板时保留自己那段。
  只影响买家卡账单上显示的字样，扣款金额、时机、入账与退款不变。
  2026-12-06 核对。[Stripe 账单描述](https://docs.stripe.com/get-started/account/statement-descriptors) · [Product statement_descriptor](https://docs.stripe.com/api/products/create#create_product-statement_descriptor)
- **每个空间一个 Stripe 客户**：结账前先为空间建好客户并记到 `billing_customer`，再建结账会话（`ensureCustomer`：幂等键 `saas:customer:<workspaceId>`，创建请求只带空间元数据，邮箱随后单独写到客户上，避免同一空间不同所有者同键异参被拒）。第一笔还没入账时再结账、或并发两次结账，都用同一个客户；远端请求在事务外，记库在空间计费锁内，已有记录的以库里为准。因此 Stripe 密钥需要 Customers 写权限（受限密钥 `rk_` 要勾上）。修复前入账前连续结账可能给同一空间留下第二个客户：这类付款按元数据或已有关联照常入账，空间默认客户不变；第二个客户若已记在别的空间名下，仍拒绝。2026-12-07 核对。[Create a customer](https://docs.stripe.com/api/customers/create) · [受限密钥](https://docs.stripe.com/keys/restricted-api-keys) · [幂等请求](https://docs.stripe.com/api/idempotent_requests)
- 自助管理直接用 Customer Portal（`getPortalUrl`）：打开订阅在 Stripe 上实际所属的客户（读远端订阅），该客户记在别的空间名下时拒绝；平台没给客户时用空间默认客户。
- **周期末取消的两种形态**：应用经 API 取消时 Stripe 置 `cancel_at_period_end=true`；Customer Portal 的「周期末取消」
  （API `2026-09-30.endive` 实测）改为设置 `cancel_at`=当前周期末，`cancel_at_period_end` 仍为 false、`canceled_at` 已有值。
  `stripeCancelsAtPeriodEnd`（`packages/billing/src/stripe/snapshots.ts`）把 `cancel_at_period_end || cancel_at <= 订阅项 current_period_end`
  都映射为本地 `cancel_at_period_end=true`，换套餐的「先恢复」检查用同一判断。`cancel_at` 晚于当前周期末（远期定时取消，模板不会设置）
  时下一周期仍会续费，不视为周期末取消。恢复时先读取订阅：Portal 形态以 `cancel_at: ''` 清除，API 形态以 `cancel_at_period_end: false` 撤销。
- 税务：暂不启用 Stripe Tax；接入 MoR 时由 MoR 处理。
- **限制**：正式收款需要 Stripe 支持地区的主体；无主体阶段仅用测试模式开发与联调。

<!-- template-only:start -->
2026-10-18（Asia/Taipei）补充：按协调者指示，使用已登录 Sandbox CLI 的 Test Clocks，复用已有应用 Checkout 的月付/年付独立订阅，在 staging `a2381f875fbd8b1009e48f7024addcb25285aca9` 各推进一个平台账期。两笔 `invoice.paid` 在 endpoint 中实际为 `2026-09-30.endive`、`livemode=false`，分别入账 renewal / 1900 与 19000（USD 最小单位），各只新增首月 1000 积分；各两次重投的 staging HTTP 200、duplicate 事件 ID 与前后账务快照一致，两个空间同快照对账差额均为 0。证据见 W3 沙箱验收（私有证据库 `saas-template-evidence:staging-acceptance/2026-10-17/README.md`）。平台时钟推进不代表应用时间、年付后续月份 Cron 或自然到期已发生；真实主体与 live 收款验收移交派生项目，沿用 §8 清单。
<!-- template-only:end -->

### PayPal 实现要点
- 直接使用 REST（`fetch`），自封装：OAuth token（缓存到 KV，按 `expires_in` 过期）、Orders v2、Subscriptions v1、Webhook 验签。
- 一次性付款：`POST /v2/checkout/orders`（intent=CAPTURE）→ 用户批准后回到 `successUrl` → 服务端 `capture`（`confirmCheckout`）→ 以 `PAYMENT.CAPTURE.COMPLETED` Webhook 作为最终入账依据（capture 接口与 webhook 谁先到都要幂等）。
- 订阅：预先在 PayPal 创建 Product + Plan（脚本 `pnpm billing:sync` 从 `plan` 表同步），`POST /v1/billing/subscriptions`。
- 订单和订阅的 `custom_id` 沿用 `[1, workspaceId, planPriceId, userId]`，不写入项目标识。
- Sale 周期：新付款必须匹配当前 `last_payment`，结束时间取实际 `next_billing_time`，不能用 `start_time + 月数` 推算。首付从 `start_time` 开始，续费从紧邻上一笔已入账付款的 `period_end` 开始。已入账 Sale 重放或退款核验复用原付款的不可变周期；竞争订阅尚未入账时可复用补偿任务保存的收据。缺少历史证据时明确失败，不用当前订阅快照猜测旧账期。HTTP、后台重放、退款与 jobs 入口使用同一数据库查询器。
- 2026-10-11 沙箱首付发现账期推算偏差：订阅开始 `07:17:44 UTC`，实际下次扣款为次月 `10:00 UTC`；旧算法让月度积分宽限少 `2h42m16s`。修复不重写已有付款或积分记录；新收据按实际周期计算完整宽限。离线 API 夹具与隔离 PostgreSQL 联合回归覆盖首付、续费、重放及实际账期末加 24 小时，不能替代自然续费的沙箱验收。
- 验签：调用 `POST /v1/notifications/verify-webhook-signature`（需 `webhook_id`），失败即拒绝。
- 无客户门户：账单页周期末取消调用 `suspend`，恢复调用 `activate`；立即取消调用 `cancel`。Subscriptions v1 没有本实现使用的远端周期末取消字段，因此本地保留已付权益至周期末，SUSPENDED 回调不能覆盖本地取消意图；终止后的订阅不能恢复。首版 `capabilities.changePlan=false`，换套餐使用「取消后重新订阅」，重叠处理见 §6。

<!-- template-only:start -->
### PayPal Sandbox 实测与录制（2026-10-15，Asia/Taipei）

复用当前 Sandbox App 的 2026-10-11 真实交易，在 2026-10-14 UTC 将既有 webhook URL 临时改为自建本地接收器的 Cloudflare quick tunnel，并通过 Webhooks Management API 重投 6 条既有事件。随后按协调者指示，使用 [PayPal 官方 Sandbox 测试卡](https://developer.paypal.com/sandbox-testing/card-testing) 与 Orders v2 `payment_source.card` 创建独立 USD 0.01 订单，创建接口直接返回 COMPLETED 与 Capture；全额退款也为 COMPLETED，再录制这笔交易的两条回调。既有 staging Capture / Sale 和待审退款均未改动。8 条回调全部收到原始 body 与 transmission headers，回传 `/v1/notifications/verify-webhook-signature` 得到 `SUCCESS`，接收器返回 200。两轮录制后均已恢复原 staging URL 与原 12 项事件订阅，并停止接收器和 quick tunnel；未修改命名 tunnel、staging secrets 或部署。本次接收器只录制和验签，不写应用账务，不能代替 staging 11.1。

脱敏夹具与逐项原文 SHA-256、接收时间、API GET 记录见 [`provenance.json`](../packages/billing/src/paypal/fixtures/recorded/provenance.json)。原始字节与签名仅保留在受限本地目录，提交夹具删除个人资料和签名，统一替换 payer / checkout UUID；脱敏正文只验证映射，不能重新验证原签名。

| 实际事件 | 录制结论 |
|---|---|
| `CHECKOUT.ORDER.APPROVED` | 订单批准只关联空间，不确认付款或发积分；Orders capture 仍由返回页的服务端动作执行。 |
| `PAYMENT.CAPTURE.COMPLETED`（两条） | 既有 USD 10.00 付款的 Capture / Order GET 关联一致；独立 USD 0.01 订单快速退款后，完成事件的正文已为 REFUNDED。Mapper 接受完成后的已退款状态，并以 GET 快照保留 refunded / 实际退款金额，不把迟到完成事件当作重新付款。 |
| `PAYMENT.CAPTURE.REFUNDED` | 独立 USD 0.01 全额退款；`resource.id` 是 Refund ID，唯一 `rel=up` 指向原 Capture，GET Refund 的累计退款为 USD 0.01；真实字段符合现有退款映射。 |
| `BILLING.SUBSCRIPTION.ACTIVATED`（首付、恢复各一条） | 两次均发出同名 ACTIVATED；只关联并更新订阅，不把恢复视为新付款。 |
| `PAYMENT.SALE.COMPLETED` | Subscriptions v1 首付实际使用 Sale（不是 Capture），USD 19.00，`billing_agreement_id` 关联订阅；Sale GET 和交易历史均可读。交易金额使用 `total/currency`，Capture 使用 `value/currency_code`。 |
| `BILLING.SUBSCRIPTION.SUSPENDED` | 周期末取消实际发出 SUSPENDED（不是 CANCELLED）；Provider 映射 paused，业务层根据本地 `cancel_at_period_end=true` 保留 canceled 与已付权益。 |

首笔 Sale 的真实付款时间为 `2026-10-11T07:20:36Z`，订阅 `start_time=2026-10-11T07:17:44Z`，实际下一扣款为 `2026-11-11T10:00:00Z`；付款周期取 `start_time → next_billing_time`，不按付款时刻加一个月推算。历史 Sale 重放复用已保存的不可变账期，新续费必须有前笔收据与真实扣款证据。独立测试卡探针不关联应用空间，不用于 staging 账务验收；取消/恢复的操作证据来自 [此前沙箱实测](./runbooks/p2-payment-integration.md#10-paypal-月付首付与取消恢复2026-10-11)。

### PayPal 补充实测（2026-10-18，Asia/Taipei）

通过应用 Checkout 新建 Pro 月付 USD 19.00（`<paypal-subscription-1>`）和 Team 年付 USD 490.00（`<paypal-subscription-2>`）。两笔首付均为 `PAYMENT.SALE.COMPLETED`，各关联唯一付款与首月积分批次（1000 / 5000），年付未一次发放全年积分。首付周期分别为 `2026-10-18T06:06:16Z → 2026-11-18T10:00:00Z` 与 `2026-10-18T06:09:14Z → 2027-10-18T10:00:00Z`，仍以真实 `start_time / next_billing_time` 为边界，不能从扣款时间推算。

月付经应用取消后远端 SUSPENDED、本地 canceled / cancel_at_period_end=true，已付权益保留；恢复后远端 ACTIVE，账务未变。应用换套餐流程先取消旧月付续费，再由买家批准年付，重叠期有效权益为 Team，只有年付继续续费。随后也取消新年付续费，两笔均为 SUSPENDED，避免后续测试扣款。

仅退款本轮新建付款：月付 Sale `<paypal-resource-1>` 部分退款 USD 4.00，Refund `<paypal-resource-2>`；年付 Sale `<paypal-resource-3>` 全额退款 USD 490.00，Refund `<paypal-resource-4>`。两次 POST Refund 返回 201/completed，GET Refund 返回 200/completed。真实 `PAYMENT.SALE.REFUNDED` 的 `resource.id` 是 Refund ID，`sale_id` 才是原 Sale；金额为 `amount.total/currency`，状态小写 `completed`。本次 v1 响应另有顶层 `total_refunded_amount.value/currency`，不能套用 v2 的 `seller_payable_breakdown` 累计 Capture 语义；现有映射保留 `refundedAmount=null`，由账务按唯一退款 ID 累加。

月付退款后按比例保留 `floor(1000 × 1500 / 1900)=789` 积分，回收 211；年付全额退款回收其 5000。余额从原 90 经首付变为 6090，再为 5879、879；各阶段无负批次、重复付款或重复积分来源，对账差额为 0。既有验收付款、订阅与待审退款未变。

四条新增录制及十份 GET 快照位于 `packages/billing/src/paypal/fixtures/recorded/w3-*.json`；原始回调先在线验签 SUCCESS，再脱敏，离线 recorded 测试验证月付/年付历史分类、不可变账期和部分/全额退款关联。使用额外临时 webhook 经自建接收器 + Docker quick tunnel 录制，原 staging webhook 未改动；清理与重复回调结果见 W3 补充验收证据（私有证据库 `saas-template-evidence:staging-acceptance/2026-10-18/README.md`）。

**移交派生项目**：按 2026-10-18 用户决定，PayPal 自然月/年续费（含恢复后续费）、取消到期终止及年付第 2–12 月真实 Cron 观察按实际账期执行。既有订阅下一扣款为 `2026-11-11T10:00:00Z`；不能用模拟器、DAY Plan、欠款 capture 或隔离库时间夹具替代。Capture 部分退款、争议及其他未录制终态不在本次四项任务已通过证据内。OAuth KV 缓存仍有离线测试，本次不证明线上 KV 命中。

<!-- template-only:end -->
### 未来 MoR
Creem / Paddle / Polar 各实现一个 Provider，`capabilities.merchantOfRecord=true`；结账、Webhook、门户均映射到同一套内部事件，业务层无需改动。

## 3. Webhook 处理流程

去重粒度是**一次平台投递**（`providerEventId`），不是拆分后的内部事件；同一投递拆出的多个内部事件在同一事务内一起处理。

```
1. 读取 raw body（验签必须用原文）
2. provider.verifyWebhook() → { providerEventId, events }；验签失败返回 400
   Stripe 通知明确属于别的项目（见下文）→ 返回 200，到此为止，不登记
3. 事务 A（登记，独立提交）:
     INSERT webhook_event (provider, provider_event_id, payload, status='received')
       ON CONFLICT (provider, provider_event_id) DO NOTHING
   若已存在且 status IN ('processed','ignored') → 返回 200
4. 事务 B（处理）:
     BEGIN
       SELECT ... FROM webhook_event WHERE id=? FOR UPDATE      -- 串行化同一事件的并发重投
       若 status 已为 processed → COMMIT，返回 200
       for event of events: applyEvent(event)  // 更新 subscription / purchase / payment，发放或回收积分
       UPDATE webhook_event SET status='processed', processed_at=now(), error=null
     COMMIT
5. 事务后投递 EVENTS_QUEUE（发邮件、站内通知、审计）
6. 事务 B 异常：ROLLBACK 后另起事务
     UPDATE webhook_event SET status='failed', error=?, attempts=attempts+1
   返回 500，让平台重试（重试时从第 4 步继续）
   不可重试的错误码（当前为 BILLING_CURRENCY_MISMATCH）：同样记 failed 并发运营告警，但返回 200
```

- 失败记录必须在**独立事务**中写入：事务 B 回滚会撤销其内部的所有写入，若登记与处理放在同一事务里，`failed` 状态和错误信息永远写不进去。
- 管理后台的「重放」= 对 `failed` 的记录用保存的 `payload` 重新执行第 4 步。
- **不可重试的失败**：重投无法修复的错误（`NON_RETRYABLE_BILLING_ERRORS`，当前只有币种不符
  `BILLING_CURRENCY_MISMATCH`）在 `webhook_event.error` 中以错误码开头记录，整笔回滚、不入账也不发积分；
  `processWebhook` 返回 `retryable: false`，HTTP 入口经运营通知队列发 `webhook.failed` 告警后返回 200，
  平台不再重投。运营人工核实（如退款或修正配置）后，可在后台重放。
- 同一投递处理失败时，每个运营渠道每个 UTC 自然日最多收到一条 `webhook.failed` 告警。见 [运营通知](runbooks/operations-notifications.md)。

### 忽略别的项目的 Stripe 通知

几个项目共用一个 Stripe 账户时，每个项目都会收到全账户的通知。各类通知用同一条规则，以下条件全部成立才忽略，拿不准就照原流程处理。判断只在 `packages/billing/src/stripe/foreign.ts`：

1. 已通过验签、接口版本和支付模式核对。
2. 主对象自己的元数据（位置见下表）同时带着合法的外站 `app` 标记（符合 `billing.appId` 的格式，且不是本项目的）和合法的空间编号 `workspaceId`。
3. 正文其他位置只能否决，不能用来认定：发票行、附加项、已展开的对象和变更前的值里，只要有本项目的或不合法的 `app`、不合法的空间编号，就照原流程。
4. 发票行已经给全。`lines.has_more` 为真时照原流程，因为看不到的行可能是本项目的。
5. 正文里出现的空间编号在本项目库里都不存在，其他 Stripe 编号在本项目的订阅、付款、购买、客户、退款、退款申请和补偿任务里都没有记录。空间删除只写删除时间、行永久保留，所以已删除和内容已清理的空间仍能认出来。

没有空间编号就不忽略：本项目的退款可能先于付款入库，标记也可能是后来补的，只凭标记认不出来，而应答成功后 Stripe 不会再投。

忽略时返回 200，不写任何表，不发队列消息和告警，只记一条 `billing.webhook_foreign` 普通日志（事件类型、事件编号、对方标记）。判断只读正文和本库，不请求 Stripe。查库失败返回 500，由 Stripe 重投。

| 可能忽略的通知 | 认定归属的位置 |
|---|---|
| `checkout.session.completed`、`checkout.session.async_payment_succeeded` | 会话 `metadata` |
| `customer.subscription.created`、`updated`、`deleted` | 订阅 `metadata` |
| `invoice.paid`、`invoice.payment_failed` | `parent.subscription_details.metadata`（开票时主订阅的快照） |
| `charge.refunded` | 扣款 `metadata`（创建扣款时从付款复制） |

别的项目的这些通知**继续走原流程**：关联不上的返回错误并由 Stripe 重投，多数还会登记失败并告警；零金额发票、没有关联订阅的发票等登记为 `ignored` 并返回 200。

- 所有争议（`charge.dispute.created`）。Stripe 不把付款的标记复制到争议上。争议编号会留在已登记的通知正文里，但别的项目的争议也可能登记过，不能证明归属；能证明归属的是处理成功后写入审计的 `meta.providerDisputeId`，而审计表没有能用上的索引，查询要扫全表，所以不判断。
- 订阅付款（首付和续费）的退款：扣款由发票产生，不带标记和空间编号。
- 没有标记或没有空间编号的结账、订阅、订阅发票和一次性付款退款：对方在 0.15.0 之前创建的，或不是由模板创建的。
- 正文里混有空的或不合格式的标记、空间编号，或发票行没有给全。
- 对方没设 `billing.appId`，或与本项目相同。
- 对方与本项目共用同一个 Stripe 客户。

后台重放只处理已经登记的记录，不用这套判断；每日对账只从本项目的订阅出发，不会遇到别的项目的对象。

2026-12-11 核对。[Stripe 元数据复制规则](https://docs.stripe.com/metadata) · [争议对象](https://docs.stripe.com/api/disputes/object) · [通知顺序与重投](https://docs.stripe.com/webhooks)

**乱序处理**：订阅状态更新以 `occurredAt` / 平台对象的最新状态为准；收到较旧事件时不覆盖较新状态。必要时通过 API 拉取最新对象（`reconcile`）。

### 每日对账

每天 UTC 04:00 依次清理旧退款申请的联系邮箱、核对积分、同步订阅。

**积分**：只报告差异，不自动改账。在一个只读快照里一次查完全部空间，比较流水合计与余额。有差异的空间加锁复核一次，仍有差异才告警；每轮最多复核 50 个，超出的直接按差异告警。

**订阅**：从支付平台读最新状态，修复遗漏的通知。整段最多 8 分钟、单次调用最多 20 秒，到点中止底层请求，没处理完的第二天从停下的位置接着做。顺序是：

1. 该取消的 PayPal 到期订阅，最早到期的在前。
2. 已经发过取消、还没确认的，只读核查。
3. 前两类里上次读取超时或取消明确没执行的，按最近一次失败的先后轮流重试。
4. 其余订阅按编号轮流同步。

参加同步的是本地状态为 `active`、`trialing`、`past_due`、`paused` 的，以及本地 `canceled`、设了到期取消、但最近一次平台快照还没终止的。本地 `expired`，或 `canceled` 但没设到期取消的，不读。

**PayPal 到期取消只发一次**。平台最近一次付款不早于本地账期结束的，是已收到新一期付款，只同步不取消。没有新付款时，已安排到期取消的 PayPal 订阅账期不变：暂停中的下次扣款日会自己往后走，不能因此延长访问或推迟取消；用户恢复订阅后才按平台的下次扣款日走。发送前先确认本轮没有被另一轮接管，再写 `subscription.reconcile_cancel_requested_at`，所以这个时间是准备发送的时间，不代表一定发出。有记录就不再发，直到平台又收款开始新账期，或用户重新取消；结束时间被同步改早改晚不影响：

| 取消的结果 | 处理 |
|---|---|
| 成功 | 回读并同步本地 |
| 明确没执行：没发出、取令牌失败，或返回 401、403、429 | 清掉记录，第二天重试，排在没失败过的后面 |
| 其他：超时、断线、5xx、404、422、进程中断 | 不重发；第二天只读核查，仍没取消就告警，请人到 PayPal 后台核对并手动取消 |

PayPal 的取消接口没有防重复的请求编号，所以不能靠平台去重。2026-12-11 核对：[取消订阅](https://developer.paypal.com/api/subscriptions/v1/subscriptions-cancel) · [防重复请求的适用范围](https://developer.paypal.com/reference/guidelines/idempotency/) · [状态码](https://developer.paypal.com/api/rest/responses/)

**支付平台查不到的订阅**：只认平台明确的回答（Stripe 的 [`resource_missing`](https://docs.stripe.com/error-codes)；PayPal 的 404 且错误名为 `RESOURCE_NOT_FOUND`），权限错误、限流、5xx、超时都按普通失败处理。本地状态不变，首次查不到的时间写在 `subscription.remote_missing_at`，再次查到时清空。真实用户的每天告警；测试账号和管理员账号的合成一个数量，变化时才告警。本轮某平台明确回答查不到的真实用户订阅有 5 条以上，且占它本轮全部明确回答的一半以上时，只发一条「可能是密钥或账户配错」。

**没跑完一定告警**：每天的运行情况记在 `billing_daily_run`。抛错、到时限当场告警，支付模式填错或线上没填也算（自托管也是启动不报错，执行计费任务时才报错，看任务日志的 `billing.runtime_invalid`）；被平台中断、没有触发由每小时的检查发现。查最近几天（只读）：

```sql
select day, status, jobs, started_at, finished_at, finished_at - started_at as took
from billing_daily_run order by day desc limit 7
```

`status` 为 `completed` 表示全部跑完；`incomplete` 出错或到时限，`interrupted` 被中断，`missed` 没有触发，`unmonitored` 是首次部署前的日子。`jobs` 里的 `failed` 表示有个别条目失败，它们各自另有告警，不算没跑完。各种告警的含义与处理见[运营通知手册](runbooks/operations-notifications.md#每日计费告警)。

## 4. 积分

### 发放
| 场景 | source | source_ref（幂等键） | 过期 |
|---|---|---|---|
| 订阅首付 / 续费（月付） | `subscription` | `{payment.id}:0` | 当前周期结束 + 宽限（`rollover=false`）或 `credit_expiry_days` |
| 年付：首月 | `subscription` | `{payment.id}:0` | 发放日 + 1 个月 + 宽限（`rollover=false`） |
| 年付：第 2–12 月 | `subscription` | `{payment.id}:{n}`（n=1..11） | 同上；由 Cron 发放 |
| 购买积分包 | `purchase` | `payment.id` | `credit_expiry_days`（如 365 天）或永久 |
| 注册赠送 | `signup` | `sha256(规范化邮箱)` | 永久；邮箱已验证的新用户登录后自动发放到个人空间 |
| 管理员调整 | `admin` | `audit_log.id` | 管理员指定 |
| 退款返还（AI 失败以外的人工返还） | `refund` | 关联 id | 同原批次 |

发放 = 插入 `credit_grant` + 插入 `credit_ledger(type='grant', delta=+amount)`，同一事务。若空间存在欠费，同一事务内先偿还（见「超额容忍」）。

- **宽限**（`billing.subscriptionCreditGraceHours`，默认 24h）：月度批次的过期时间比周期末多留一段，避免续费 `invoice.paid` 晚到时出现积分空窗；`rollover=false` 时旧批次仍会在宽限结束后过期。

### 年付按月发放
- `plan.credits` 表示**每月**积分；年付付款成功时只发首月（`n=0`）。
- **平台字段缺失**：未付款订阅的服务周期允许为空，未确认周期前不授予付费权益；付款快照仍必须给出可验证的付款周期。平台不提供累计部分退款金额时，Provider 返回 `null`，业务层按唯一平台退款 ID 累计本地已验证退款，不把未知值当作零。
- **付款来源保存**：入账时保存付款对应的 `plan_price_id` 与服务周期（一次性付款无周期），后续换套餐或续费不会改写历史付款的年付发放依据。每个已验证退款记录到 `payment_refund`，以平台退款 ID 去重后累计，跨回调与人工审核使用同一身份。
- Cron `subscription-grants`（每小时）：使用已付款的历史 `payment.plan_price_id` 与 `period_start/end` 作为年付依据，按原 UTC 月日锚点计算 n=0..11。active/trialing 与仍在已付周期内的周期末取消订阅均继续发放；暂停、欠费、立即取消、已退款或空间删除时停止。补发缺失的 `{payment.id}:{k}`，迟到月份保留原失效时间并在同一事务中过期，`unique(source, source_ref)` 保证幂等。
- 订阅取消（周期末生效）期间照常按月发放，进入终止状态后停止；退款时按 §「退款与争议」处理该 `payment.id` 下的批次：全额退款回收剩余积分并停止后续发放，部分退款按未退款份额保留并按该份额继续发放。

### 注册赠送防刷
- **何时发放**：登录、注册或验证邮箱的响应确定之后，由 `apps/web/src/server/auth.ts` 统一处理：个人空间缺失先补建，再调用 `grantSignupBonus`。邮箱已验证的新用户不分登录方式都会自动到账（第三方登录的邮箱何时算已验证，见 04-auth「第三方登录与同邮箱关联」）；未验证的用户在「个人资料与安全」页点「发送验证邮件」，点开链接即到账。站点同时开启邮箱密码登录（`auth.emailPassword`）和 `auth.requireEmailVerification` 时，注册即发送验证邮件。
- **只处理新账号**：`user.signup_bonus_auto_eligible` 为 true 才自动检查。已发放、已领过、同网络份数已满、未启用赠送、个人空间已删除时清为 false，以后登录不再查；未验证、黑名单、取不到网络或出错时保留，下次登录再试。加列前的账号和后台代建的账号都是 false，不自动补，仍可在「个人资料与安全」页自己领。后台代建和管理员代登录（含代登录时改资料）不触发；用户自己改资料会再检查一次，仍只发一份。
- **不影响登录**：处理出错只记 `auth.account_settle_failed`；最多等 3 秒，超过后响应先返回，剩下的交给后台做完，并记 `auth.account_settle_deferred`。`/api/auth/` 的整段处理也登记到后台（`features/admin/impersonation-http.ts`），访客中途断开时照样做完。
- **一个账号一份**：同一邮箱规范化（小写、去掉 Gmail 的 `.` 与 `+tag`）后只发一次，`source_ref` 使用规范化邮箱的哈希而非 `user.id`，删号重注册不会再次领取；换了邮箱的账号也算领过。
- **同一网络限份数**：任意 30 天内，同一网络（IPv4 按 `/24`、IPv6 按 `/64`）最多发 `billing.signupBonusPerNetwork` 份，默认 3，在后台「运行时设置」或 Admin MCP 修改，填空（`null`）为不限；不接受 0，停发请把 `billing.signupBonusCredits` 设为 0。自动与手动领取都受限。满额的账号不再自动检查，换网络后可自己领。`signup_bonus_ip_claim` 只存网段的带密钥摘要，删号后仍占名额，35 天后清理（[批量任务登记表](bulk-jobs.md)）。摘要的密钥由 `BETTER_AUTH_SECRET` 派生，更换它等于重新计数。
- **取不到访客网络**：限份数时不发，记 `billing.signup_bonus.network_unknown`，标记保留。自托管放在反向代理后面而没有配好 `TRUSTED_PROXY_CIDRS` 时，所有访客会被算成同一个网络，见 [代理接入](runbooks/selfhost-proxy.md)。
- 一次性邮箱域名黑名单（`setting` 表可维护），命中则不发赠送积分（仍允许注册）。

### 消费顺序
按 `expires_at asc nulls last, created_at asc` 依次扣减——先用快过期的（通常是订阅积分），再用积分包。

### 预扣-结算（hold → capture / release）

所有 AI 消费都走该模型，文本也一样（先按上限预扣，再按实际结算）：

```ts
// packages/credits；第三个参数可选，传外层事务 tx 时与调用方的写入一起提交
const reservation = await hold(db, {
  workspaceId, userId, amount, refType: 'ai_message', refId,
  purpose: 'report-full', // 可省略或传 null
  expiresAt,              // 可省略或传 null
}) // 余额不足抛 INSUFFICIENT_CREDITS

// 同一个预扣只能结算一次，再调一次会抛 HOLD_NOT_ACTIVE
if (succeeded) {
  // 按实际用量结算，返回 { captured, absorbed, debited, debt }，超出部分见下文，差额退回
  await capture(db, { workspaceId, holdId: reservation.id, actualAmount, overage })
} else {
  await release(db, { workspaceId, holdId: reservation.id }) // 失败或取消：全额退回
}
```

退回的积分只有在原批次仍有效时才回到可用余额；批次已过期或被收回的，写一条 `expire` 或 `revoke` 流水。

各计费方式（按次 / 按 token / 按用量单位，见 06-ai §2）在这一层没有区别：调用方用 `estimateCredits` 算出预扣额，用 `actualCredits` 算出实际额，`packages/credits` 只处理积分数量。按次计费时两者相等，不会产生超额。

**用途标识**：`hold` 可带 `purpose`，结算时写入 `consume`、`debt` 以及退回失效批次的 `expire` / `revoke` 流水，管理员 MCP 的 `credits.ledger` 返回它，用来按用途核对消费。使用固定的英文短标识（如 `report-full`），不放用户输入或个人信息。没写时为 null；模板自带功能不写。它只作标记，不影响扣减、退回与对账，也不在用户的用量页返回。

**状态机**：hold 只允许 `held → captured` 或 `held → released` 两种转换，`capture` / `release` 先锁住空间的积分、读取并算好各项数额，第一条写入是 `UPDATE credit_hold SET status=? WHERE id=? AND workspace_id=? AND status='held'`；已不是 `held` 或影响行数为 0 即抛 `HOLD_NOT_ACTIVE`（调用方据此判断已被其他路径结算，不得重复扣减或退回）。

### 超额容忍（actual > held）

按 token 计费时输入 token 是估算值，按用量单位计费时以服务商回报的 usage 为准，二者都可能超出预扣。原则：**为保证输出完整，不因超额中断生成；平台只在有限额度内承担超出部分，超出额度的由用户承担。**

超出部分 `excess = actual - held` 按以下顺序处理：

| 顺序 | 处理 | 额度（`billing.overage`） |
|---|---|---|
| ① 平台承担 | `absorbed = min(excess, 单次额度, 空间当日剩余额度)`，不扣用户积分 | 单次额度 = `min(held × maxRatio, maxCredits)`，如 `min(held × 20%, 50)`；空间当日额度 `dailyBudgetPerWorkspace`，如 200 |
| ② 从余额补扣 | 剩余部分 `excess - absorbed` 按正常消费顺序从 active 批次扣除，写 `consume` 流水 | — |
| ③ 记为欠费 | 余额仍不足的部分记入 `credit_debt`，写 `credit_ledger(type='debt', delta=-x)` | — |

- **欠费的偿还与限制**：空间存在欠费（`credit_debt.amount > 0`）时，`hold()` 直接抛 `CREDIT_DEBT`，不再允许新的消费；之后任何一次 `grant`（续费、购买积分包、管理员调整）在同一事务内优先偿还欠费：新批次的 `remaining` 直接少计偿还额，`credit_debt.amount` 同步减少；流水照常写 `grant(+amount)`，另写一条 `debt_repay(delta=0)` 记录偿还额供审计（欠费产生时的 `debt` 流水已经计入了负数，偿还不再改变流水总和）。因此平台的损失上限就是 ① 的额度，③ 只是延后收回。
- **把超额控制在额度内**：超额应该是少见的估算误差，而不是常态：
  - 按次计费：不会超额。
  - 按 token 计费：输出被 `maxOutputTokens` 硬性限制，只有输入估算会偏差，估算宁高勿低（见 06-ai §3）。
  - 按用量单位计费：预扣按请求参数计算（张数、时长），服务商回报的 usage 超出参数上限时按参数上限结算，并记录异常。
- **每日承担额度**：按 captured 预扣的结算 `updated_at` 在 UTC 自然日内汇总；创建于昨天、今天结算的预扣计入今天，结算与汇总使用同一事务的 SQL `now()`，同一空间锁保证并发不超额。
- **监控**：`credit_hold` 记录 `overage_absorbed` / `overage_debited` / `overage_debt`；管理后台按模型统计平台承担的总量，持续偏高说明该模型的 `estimateCredits` 需要调整。

`hold` 的实现（单事务）：
```sql
SELECT id, remaining FROM credit_grant
 WHERE workspace_id = $ws AND status = 'active'
   AND (expires_at IS NULL OR expires_at > now()) AND remaining > 0
 ORDER BY expires_at ASC NULLS LAST, created_at ASC
 FOR UPDATE;
-- 应用层依次分配，直到满足 amount；不足则 ROLLBACK
UPDATE credit_grant SET remaining = remaining - $x WHERE id = ...;   -- 每个被分配的批次
INSERT INTO credit_hold (...), credit_hold_allocation (...);
```

- `capture`：hold 置为 captured，写 `credit_ledger(type='consume', delta=-(captured + debited))`（一条汇总）；`captured` 是预扣内消费量，`absorbed` / `debited` / `debt` 为互斥的超额分量，四项之和等于实际消费量。差额按 allocation 消费顺序退回对应批次（退回规则同 `release`）。
- `release`：按 allocation 原路退回 `remaining`。
- **退回到非 active 批次**：若被退回的批次已是 `expired` / `revoked`（或 `expires_at <= now()`），不改动其 `remaining`，而是在同一事务内立即写一条 `credit_ledger(type='expire' 或 'revoke', delta=-退回量, grant_id=该批次)` 抵消。
  - 原因：过期 / 收回任务只处理 `status='active'` 的批次，若把积分加回已失效批次的 `remaining`，就再也不会有对应的 expire 流水，`credit_ledger` 与批次余额会永久对不上。
  - 对账不变式：`sum(credit_ledger.delta) = sum(active 批次 remaining) + sum(held 状态的 hold.amount) - sum(credit_debt.amount)`，由[每日对账](#每日对账)校验并告警。

**超时回收（Cron，每 10 分钟）**：按 `ref_type` 区分，不做一刀切的全额释放：

| ref_type | `expires_at` | 超时处理 |
|---|---|---|
| `ai_message` | 创建后 10 分钟（流式请求不可能更久） | 视为结算丢失，按计费方式兜底：按 token → **有用量检查点时按检查点用量 capture**（06-ai §3「用量检查点」），没有检查点才按最低费用（输入 token 计费或 `minCharge`），余量退回；按次 → 消息已有输出（或 `chargeOn='any_output'` 且上游已调用）时 capture 全额，否则 release。全额 release 会让中断请求变成免费使用 |
| `ai_task` | 不设（`null`），生命周期跟随任务 | 不由 hold 超时触发；由「卡住任务回收」Cron 查询 Workflow 实例状态：实例已结束但 hold 仍为 held → 按任务结果补做 capture / release；实例仍在运行且超过任务硬超时（如 2 小时）→ 先 `terminate` 实例，再将任务标记 failed 并 release |

因为 capture / release 都有状态机校验，Cron 与 Workflow 即使同时结算同一个 hold，也只有一方生效。

### 过期（Cron，每小时）
`status='active' AND expires_at <= now()` 的批次：写 `credit_ledger(type='expire', delta=-remaining)`（`remaining>0` 时），置 `remaining=0, status='expired'`。被 hold 占用的部分不在此时过期，之后的 capture 正常消费，release 按「退回到非 active 批次」处理。

### 退款与争议
- 订阅/积分包退款：通过 `payment.id` 找到对应批次（年付为 `{payment.id}:*` 的所有批次）。
  - **全额退款**：回收全部**剩余**积分（`type='revoke'`，置 `status='revoked'`），被 hold 占用的部分结算时退回到非 active 批次。
  - **部分退款按比例回收**（Q6，2026-10-15 起）：每个批次只保留未退款份额 `floor(amount × (付款金额 − 累计退款) / 付款金额)`，超出部分从剩余积分中收回（`type='revoke'`，批次仍为 active）。目标按累计退款与该批次已收回总量计算，重放与多次部分退款不会重复收回；hold 释放回来的积分在下次回收时一并计入。年付后续月份的批次仍记录原始积分，发放后立即按同一份额保留。
  - 已消费部分不追溯：剩余积分不足目标时只收回剩余部分，不产生欠费。
- 争议（chargeback）：同退款处理，并可将 workspace 标记为受限。

### 退款申请（人工审核）

模板**默认不主动退款**（包括取消订阅和删除账号），用户如有诉求通过退款申请提出，管理员审核通过后才退款：

1. **发起**：账单页的「申请退款」入口，以及删除账号流程中的提醒（见 04-auth-and-tenancy「删除账号」）。用户选择要申诉的付款（只列出 `refundWindowDays` 内、状态为 `succeeded` 的 `payment`），填写理由，创建 `refund_request(status='pending')`。同一笔付款同时只能有一个 pending 申请。
2. **审核**（`/admin/billing/refunds`）：页面展示该付款对应批次的原始 / 剩余积分，供管理员参考；两者之差包含预扣、过期或收回，不能直接当作已消费用量。
   - 管理员决定全额或部分退款金额；通过后调用 `provider.refund(paymentId, amount)`（`capabilities.refundsViaApi=false` 的平台转为线下处理并手动标记）。
   - 驳回需填写原因。
   - 两种结果都写 `audit_log`，并邮件通知申请人。
3. **入账**：积分回收不在审核时做，而是等平台的 `payment.refunded` Webhook 到达后，按上面的「退款」规则处理，与用户在平台侧直接退款走同一条路径；申请置 `status='refunded'`。
4. **联系方式**：申请时记录 `contact_email`，因为删号后 `user.email` 会被匿名化；申请结束（退款完成或驳回）后 30 天清空该字段。

## 5. 权益（Entitlements）

`plan.features` 示例：

```json
{
  "models": ["*"],               // 或允许的模型 key / 标签列表
  "maxConcurrentTasks": 3,
  "maxSeats": 1,
  "storageGb": 5,
  "publicApi": false,
  "priorityQueue": false,
  "watermark": true
}
```

- 平台管理员在 `/admin/billing/plans` 维护 `features.models`：多选现有模型 key 或 `*`，
  保留并警告不存在的历史 key，其他权益和价格不变；写入经过实时鉴权并记录前后审计。
  下一次权益读取即生效，无跨请求权益缓存。首次 seed 的 free 默认 `models=[]`；
  重跑 `billing:seed` 保留既有 models（包括空列表），其他示例配置仍按 seed 更新。
- 当前权益 = 所有**生效中**订阅对应 plan 中 `sort` 最高者的 features，否则取 `free` plan；可叠加积分包附带的权益（首版不做）。同一空间可能短暂存在两个生效订阅（换套餐重叠期，见 §6）。
- 使用方式：`await can(ctx, 'ai.useModel', { modelKey })`、`limit(ctx, 'maxConcurrentTasks')`。
- 「生效中」在**读取时计算**，不依赖定时任务改状态：
  - `trialing` / `active`：生效。
  - `past_due`：在 `past_due_since + billing.pastDueGraceDays` 之前生效，之后视为 free。
    `past_due_since` 由 `nextPastDueSince()` 统一计算：取本次进入欠费（`past_due`，含 PayPal 挂起的
    `paused`）的首个时间点；保持欠费期间的订阅更新、每日对账与扣款重试失败都不清空或推后它
    （Stripe 订阅快照不带欠费时间，不能直接覆盖）；离开欠费状态时清空，再次欠费时重新记录。
  - `canceled` / `expired`：`now() < current_period_end` 时生效（周期内取消保留权益）。
  - `paused`：不生效。

## 6. 升降级策略（首版）

| 场景 | 行为 |
|---|---|
| 升级（Stripe，同一计费周期） | 立即生效，平台按比例计费；权益立即切换；积分在下一次 `invoice.paid` 按新套餐发放，当前实现不提供立即补发差额开关（Q5） |
| 降级（Stripe，同一计费周期） | 周期结束时生效（schedule） |
| 月付 ↔ 年付（Stripe） | 无论档位升降，一律在当前周期结束时生效（复用降级的 schedule，第二段设 `billing_cycle_anchor=phase_start`）：当前周期照常到期，周期末重置锚点并开出新价格的整周期发票，该笔付款按续费入账并发放积分（年付仍按月发放）。未重置锚点时 Stripe 在 `proration_behavior=none` 下会把当前周期直接延长为新周期且不开票（2026-10-24 测试时钟实测）；同周期降级保持原锚点。立即切换会产生按比例的调整账单，年付款无法按续费入账。账单页在确认前提示该生效时间 |
| PayPal | 首版不支持订阅内升降级：取消当前（周期末生效）+ 新订阅，重叠期见下 |

### 「一个空间一个订阅」约束与重叠期

数据库约束（见 03-data-model §7）：同一空间最多一个「**会续费的**」订阅，即 `status IN ('trialing','active','past_due','paused') AND cancel_at_period_end = false`。已设置周期末取消的旧订阅不计入，因此允许：

- PayPal 换套餐：旧订阅 `cancel_at_period_end=true` 持续到周期末，新订阅立即 active，二者并存至旧订阅到期。
- 跨平台更换支付方式（Stripe → PayPal 或反之）：同上，先取消旧的（周期末），再新建。

重叠期的规则：
- 权益取较高套餐（§5）。
- 积分各自按自身付款发放，不做互相抵扣（新订阅即时付全款，旧订阅已付款的周期正常用完）。
- 账单页提示「旧套餐将于 X 日结束」。

**结账前置检查**（`createCheckout` 之前，mode=subscription）：
- 已有「会续费的」订阅且与目标是同一 provider、该 provider 支持 `changePlan` → 拒绝新建，引导走升降级。
- 否则若已有「会续费的」订阅 → 要求用户确认，服务端先调用 `cancelSubscription(old, { atPeriodEnd: true })`，成功后再创建结账。
- 即使检查通过，Webhook 写入时仍可能因并发（两个标签页同时结账）撞上唯一约束：此时保留先到的订阅，对后到的订阅调用 `cancelSubscription(atPeriodEnd: false)` + 全额退款，并写 `audit_log` 告警。

## 7. 页面

- `/pricing`：订阅套餐 + 积分包，选择支付方式（按 `billing.providers` 展示）。
- `/app/$slug/billing`：当前套餐、下次扣费、积分余额与批次明细、账单记录、取消/恢复、（Stripe）打开门户。
- `/app/$slug/usage`：积分流水、按模型/成员的用量统计。
- `/admin/billing`：付款、订阅、Webhook 事件（可重放）；手动调积分和完整管理能力在 P5。

### 当地货币参考价（`@saas/shared/fx`）

页面需要显示「约 NT$620」这类当地货币估价时，服务端调用 `loadUsdRates({ store, fallback })` 取 USD 基准汇率：
默认数据源为 Exchange Rate API 免费端点，结果按 `store`（KV、Cache API 或内存）缓存 12 小时；拉取失败、超时或响应无效时
返回调用方提供的参考值并标记 `source: 'fallback'`，回退结果不缓存。估价只用于展示，不参与扣款，实际金额以支付服务商显示为准。
该子路径依赖服务端日志，不能进入浏览器包。

**署名要求**：免费端点要求在使用其汇率的页面链接到其站点。凡展示由它得到的估价的页面，须渲染
`FX_ATTRIBUTION`（文字 `Rates By Exchange Rate API`，链接 `https://www.exchangerate-api.com`），例如放在估价下方的一行小字。
上线前由项目确认该链接可见；改用其他数据源（传入 `url`）时按该数据源的条款处理署名。模板自身页面不使用该模块。

<!-- template-only:start -->
## P2 离线开发与联通边界（2026-10-04）

当前离线开发不需要支付密钥。缺失凭据或未同步价格时，定价和账单页面显示支付不可用，不能伪装支付成功。Stripe 使用 SDK 23.0.0 与固定 API 版本 `2026-09-30.endive`；支付工厂按 `PAYMENT_MODE` 选择 test/live，本地与 staging 保持 test（PayPal Sandbox），token 缓存到 CACHE KV 并按环境隔离。Stripe 3.2 已有真实 Test 录制；PayPal 的 12 条真实 Sandbox 回调录制及补充矩阵见 §2。自然时间和真实收款主体验收移交派生项目。

- 公开入口：`POST /api/billing/webhooks/{stripe|paypal}` 保留原始请求体验签；无效签名返回 400，业务或远端暂时失败返回 500，已提交的付款在队列投递失败时仍返回 200，由 Jobs 扫描持久化记录恢复通知。错误诊断会去除凭据、URL 与控制字符。
- 后台：`/admin/billing` 列表与 failed 回调重放，`/admin/billing/refunds` 全额/部分审核、驳回与独立邮件重试。所有 server function 均重新验证平台 admin。审批或平台 API 响应不等于退款最终入账，只有匹配的已验证退款 ID 才完成申请和积分回收。
- 并发订阅：事务回滚后持久化 `billing_compensation`，取消后到订阅并退款，租约/稳定幂等键允许重试。删除后的迟到订阅回调写入取消任务，保留真实付款凭据、禁止积分和权益恢复，并且不自动退款。
- 删除：认证每次请求注入 billing 删除步骤；取消已知订阅在数据库事务外执行，剩余积分收回与账号/空间匿名化共享原事务。退款使用申请时保存的联系邮箱，删号后仍可审核和通知；驳回或已确认退款 30 天后清理，pending/approved 不清理。
- Jobs：每小时过期和年付发放，每 10 分钟预扣回收框架、回调通知恢复、订阅补偿及退款邮件恢复，每日依次做联系邮箱清理、积分对账与订阅对账，每小时检查前一次每日任务有没有跑完。未注册的 AI 预扣处理器明确告警并保留预扣，P3/P4 注册相应处理器。
- 队列：web 为 EVENTS_QUEUE producer，jobs 消费 events（staging 为 events-staging），仅发送持久化回调 UUID，不传原始载荷或支付密钥。失败重试和 Cron 从库恢复不重新入账。

`pnpm billing:seed` 只写当前数据库的示例套餐，未同步价格保持 inactive。示例金额与积分量并非最终商业定价；AI 模型价格仍由 P3 定义。`pnpm billing:sync` 要求显式 `BILLING_SYNC_MODE=test`、Stripe 测试凭据与 PayPal 沙箱凭据，仅在下一联通阶段执行。Web/Jobs 与同步脚本共用根目录 `.env.local` 的五项支付变量名，参照已提交的 `.env.example`；`seed` / `sync` 自动读取该文件，进程环境优先、未指定数据库时回退到 `.env.worktree`。本地 dev 入口生成 app `.dev.vars` 支付管理区块，线上仍使用 Cloudflare secrets。离线 Playwright 会清空五项支付绑定并启动独立服务，不使用真实支付凭据。密钥不进入模板配置、Git 或日志；完整配置与联通步骤见 [支付联通 runbook](./runbooks/p2-payment-integration.md)。

已完成两平台价格同步与幂等复验（1.3）、Stripe 真实录制与 Provider 验收（3.2）、规定页面验收（10.1–10.3）。本文与路线图的策略及实测证据更新归 10.4；后续 change `add-cloud-acceptance-followups` 承接 PayPal Sale 录制和 staging 沙箱矩阵，并单列自然时间与真实主体移交，范围及逐项证据以其 tasks 为准。

<!-- template-only:end -->
### 调价（`billing:sync` / `billing:sync-stripe-live`，共用 `syncCatalog`）

价格记录不可变：改金额不改原行，而是新建一条价格、停用旧的。**调价只改金额**：套餐一旦有同步过的价格（在售或已停用），`billing:seed`、两个同步脚本和演练都拒绝修改它的积分数、积分有效期、是否续存和套餐类型（报 `Repricing may only change amounts; … create a new plan`）。原因是旧价停用后，调价前打开的付款页仍按旧价成交，而积分等条款读的是共享的套餐行；要改这些条款，新建一个套餐。

每个目录价目、每个支付平台按这个顺序：

1. 建或找回新价并核对金额、币种、周期。
2. 同一个本地事务里启用新价、停用同槽位（同套餐、同平台、同周期、同币种）仍在出售的旧价。提交前任何一步失败都停在原状：旧价照卖，新价不启用。提交后站内只卖新价。
3. 提交成功后停用平台上的旧价：Stripe 先读远端真实状态，已归档就跳过，在售才把 `active` 设为 false（不删除、不改编号），幂等键为 `catalog:archive:<平台>:<旧价>:<新价>:<本次运行编号>`；PayPal 按本地已停用的状态同步旧订阅计划，由适配器停用计划（只挡新订阅，已有订阅照常续费；积分包在 PayPal 上没有远端计划）。远端停用失败只提示、不回滚本地，整次同步最后报错（`… were not archived …; Rerun the sync to retry archiving.`）；重跑会再核对同槽位里已停用的旧价并补上。

**调价前打开、调价后付款**：平台已验签的付款是既成事实，按这条旧价自带的套餐与积分成交（入账不要求价格仍在售，与 xuanxue-saas 做法一致）。这一放宽只在付款事件或平台对象带着平台价格编号、且与本地映射一致时生效；没有价格编号时按原规则要求价格在售，不会只凭元数据和金额记到停用价或未同步的占位上。首次关联仍核对付款事件自带的发票价格编号、平台对象价格、空间、用户、套餐类型和金额，任何一项不一致就拒绝。付款页的有效期取决于创建时传的 `expires_at`；当前未传，Stripe 默认 24 小时。已有订阅照旧按旧价续费。

**Stripe 客户门户**：已关联订阅在门户里换价时，入账接受任何已映射的本地价格（包括已停用的旧价）。门户不要开放「换套餐」，或只列当前在售价格，否则买家可能换回已停用的旧价。

步骤：

1. 改目录（`packages/billing/src/catalog.ts`，衍生项目改自己的价目），运行 `billing:seed` 生成新金额的占位（未同步，保持停用）。
2. 演练（`billing:sync-stripe-live` 不带写入确认）：核对「Would create」里的新价、「Would retire up to N」里的候选旧价（以新价可售为前提，套餐已停用的不列入）、「Would re-check N」里写入时会再读 Stripe 状态、在售才归档的已停用旧价。只读演练看不到远端状态。
3. 写入；看到 `Prices switched` 提示后按下面验证。
4. 验证：每个套餐、平台、周期、币种只剩一条在售价；Stripe 后台旧价已归档，PayPal 旧计划已停用；用新价走一次结账；旧价编号不再能开新结账（`BILLING_PRICE_UNAVAILABLE`）。

**公开定价的刷新**

`/pricing` 只缓存全站共用的套餐和价格目录，不缓存页面、会话或支付渠道的可用状态。每次请求都按当前配置判断哪些渠道可用。结账和扣款仍以服务端实时价格及原有订单规则为准。

- `/pricing` 由服务端直出，不预渲染：价格、可买状态和套餐报价随 HTML 返回，不执行脚本的爬虫也看得到。报价只含页面上看得到的价格（`displayedPrices`）：订阅的月付与年付各一笔，只有一种周期时只有那一笔，积分包一笔；月付卡片下面同时写出年付价格，不切换也看得到；只有年价的套餐在月付模式下直接显示年价与年付周期。关闭计费（`billing.enabled=false`）时访问得到 404；这时打开 `marketing.pricingPreview`，会改为显示项目写好的预告价格：只读，标明尚未开放购买，没有购买入口和报价，不读本节的目录（见 [项目结构](02-project-structure.md#3-配置体系)）。
- 本实例没有任何正式目录、共享缓存也没有或读不到时，这一次打开会等读库：整次取目录（含读共享缓存）最多 3 秒，同一实例的并发请求共用这一次读库；读库失败后的 60 秒内不再读也不等。等不到就返回加载态，带 `no-store`，读库在后台继续并写缓存；从发起起最多 5 秒，到点由数据库结束查询（只在这个只读事务里设 `statement_timeout` 与 `lock_timeout`），连接交还连接池。手上有目录时，哪怕较旧也从不等。加载态的 HTML 只有标题、说明、加载骨架和常见问题；没有启用脚本的访客看到「请在浏览器中启用 JavaScript 以查看价格。」。
- 匿名打开定价页时，除到期的目录刷新外不连数据库：站点公告不在服务端读，打开后由浏览器取；页面也不读会话。
- 部署缺少必需的变量或绑定时，其他动态页面与接口返回 500，定价页仍能打开：只用取目录所需的部分渲染，取得到目录就显示价格，取不到就是加载态；订阅与积分包的付费按钮不可点，不给去应用的链接，响应一律 `no-store`（`apps/web/src/server/cloudflare/pricing-runtime.ts`）。
- 发布后由 `scripts/deploy/check-pricing-html.mjs <站点地址> <目标提交>` 核对；预发与生产流程自动运行，自托管在发布命令里做同样的检查。要查哪些语言入口取自 `/api/health` 的 `pricing.pages`，每个都要通过：每笔报价的币种连同金额，按该语言的写法出现在同一块看得见的文字里（不跨段落拼接，隐藏的节点不算），最后打开的页面必须仍是该入口的语言。开始和结束各核对一次线上就是目标提交，不是就失败，要重新发布目标提交。只公开预告价格的站，健康接口在每个地址标明 `preview: true`，检查改为：写出的金额都看得见，没有购买入口、去结账的链接和商品报价；页面与健康接口说的不一致也失败，内容不对要改好后重新发布。只有健康接口说明没有定价页（关闭计费且没开预告，或关闭营销页）、或各语言的正式目录都没有带价格的公开套餐时才写明跳过；页面 404、只有部分语言有价、标明没有有价套餐却有报价都算失败。看不到价格而失败时网站已经发布，不会自动退回；先查 `/api/health` 的数据库状态与日志 `pricing.database_unavailable`、`pricing.cache_unavailable`，修好后单独重跑这一条。
- 加载骨架与真实内容共用 `pricing-page.tsx` 的布局，按 `PROJECT_PRICING_KIND` 与构建快照里的卡片数、权益条数占位，只取数量。没有构建数据库时快照是 `packages/billing/src/catalog.ts` 的目录：它与线上在售套餐的数量差得多时，价格出来仍会跳动。上限 0.1 由 `apps/web/e2e/pricing-layout.spec.ts` 检查。
- 站内跳转进入、手动重试与按小时的重读用同一个 10 秒时限，离开页面时取消；超时或读取失败后继续显示加载态并快速重读，用尽仍没有才在页面里提示重试。
- 目录到达前的标题按项目自有文件 `features/marketing/pricing-kind.project.ts` 的 `PROJECT_PRICING_KIND` 显示（订阅与积分包都有、只有订阅、只有积分包）。它与实际套餐不一致时，标题会在目录到达后变一次，服务端刷新目录时记 `pricing.kind_mismatch` 警告。
- 读不到正式目录时服务端用构建快照（`/pricing` 先按上一条等读库）。只有重新构建 web 才会生成新快照，重新部署同一产物不会重建。CI 和预发、生产的部署构建都连不上业务库（部署工作流把构建库指向不可用地址），快照就是仓库示例目录，所有价格都标为未开放；只有构建时连着业务库，快照才是当时的真实目录。
- 只有构建快照时，公开响应带 `snapshot: true`，不下发快照里的套餐与金额。`/pricing` 继续显示加载骨架并快速重读：按约 1、2、4、8 秒（每次在基准上随机取 0.5 到 1.5 倍错峰），只在标签页处于前台时进行，隐藏时暂停、回到前台继续。模板默认行为：快重读只查实例内存和共享缓存，不调度读库，另一实例写好的目录传播到当前区域后，下一次重读即可读到，重读再多也不会唤醒数据库（衍生项目可能有例外：自带模拟支付渠道的项目，在本地、预发或冒烟构建里同时设置 `BILLING_MOCK=enabled` 与 `PAYMENT_MODE=test`、且实际启用了至少一个模拟渠道时，每次快速重读都直查业务库，最多等 500 毫秒，超时或失败就回落快照，模拟目录不进共享缓存；生产构建编译时禁用（MemeWhirl 如此，模板本身没有模拟支付渠道，也没有这套代码））。重读用尽仍没有正式目录时，页面显示「暂时无法加载价格」和重试按钮，不展示示例金额。快照态不输出套餐的结构化数据，不会向搜索引擎宣称缺货。
- 首页定价区块不同：首屏是预渲染时的构建快照（部署构建就是示例目录的金额），没有加载态和可买标签，按钮始终去注册。水合后读一次、之后按小时读；服务端只能给快照时保留当前展示。`/pricing` 与首页定价区块拿到正式目录后，按小时的重读都不会把它换回快照。
- 每个实例在内存里保存目录最多 60 秒，过期后读取共享缓存 `pricing:catalog:v1`；实例没有任何目录时不占用这 60 秒，每次请求都读共享缓存。手上的目录（本地与共享中较新的一份）从开始读库算起满 1 小时后，下一次普通请求在后台刷新一次；触发刷新的请求仍显示原有目录，刷新成功后的后续请求才会看到新价。刷新读到的目录即使没变也写回、记下新的读取时间。约 1 小时是每个实例的成功刷新节奏：各实例都能读到新共享值时，有访问也大约每小时查一次库。间隔远大于数据库的缩容等待，爬虫来得再勤也不会让数据库一直醒着；多地区（新共享值还没传播到该区域）、新起的冷实例、共享写入失败或被限流时，各实例会各自额外查库。没有访问就不会查库，同步脚本也不写共享缓存：**用脚本直接改价、上架第一批收费套餐后，到后台任意保存一次套餐即可立即生效（内容不用改），否则约一小时后由下一次访问触发刷新**，那一次仍可能看到旧价，刷新成功后的访问才看到新目录。刷新失败后同一实例至少隔 60 秒再试。
- 新旧只看读库开始时间 `fetchedAt`：在拿到连接、开启只读事务之后、第一条查询之前记下。数据库在第一条查询时才确定这个事务看到的数据，这是应用能记到的最贴近的时刻；等连接握手、排队等连接的时间不算进去，冷连接或排队的读取不会因为发起得早就被当作旧的。刷新从不经查询缓存的业务库读（Cloudflare 上是关闭缓存的 Hyperdrive 绑定 `HYPERDRIVE`，Node 自托管是直连）。套餐、价格和项目附加数据在同一个可重复读的只读事务里读，不会拼出半新半旧的目录。这个时间只是近似排序：记时与数据库确定数据之间还隔一次往返，两次读库几乎同时开始时先后可能相反，较新的结果会被当作较旧、不写共享缓存。管理员保存另有确认写兜住；直接改库（SQL 或同步脚本，不经后台保存）时如果恰好有并发读库，更新可能要多等一轮成功刷新才生效。比较还依赖各实例的时钟大致同步。
- 读取时在本地与共享副本之间取 `fetchedAt` 较新的一份，读路径从不写共享缓存。每次刷新读库一次、读一次共享副本比较，共享副本不比自己新才写，每轮最多一次共享写入。写入只发一次：被限流或出错时不重放，避免本实例已放弃等待的旧目录过后再写进去、盖掉别人刚写的新目录。
- 管理员在后台保存套餐模型权限后，通常立刻生效：事务提交后立即刷新并写入，约 10 秒后再从业务库重读、写一次（确认写）。保存前已经开始、保存后才写回的旧后台刷新，在确认写成功、且那次旧写入已在存储端结束时被确认写纠正；其他情况（确认写读库或写入失败、旧写入在余量内没有结束）由之后下一次成功刷新恢复。共享缓存没有比较后写入，平台也不保证已发出的写入一定在这段余量内完成。10 秒的来历：旧刷新从开始读库到发出写入最多 6 秒（读库截止 5 秒，超时的结果作废；读共享副本截止 0.5 秒；写入只发一次，本实例最多再等 0.5 秒），余下时间留给已发出的写入在存储端完成。确认写也要读库与写入成功；它在后台运行，Workers 在响应后最多再运行 30 秒（[waitUntil](https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil)，2026-12-13 核对），Node 自托管的后台任务没有时限，停机排空时最多等 30 秒。
- 共享缓存（Workers KV）没有比较后写入，也是最终一致的。剩下的窗口：两次刷新几乎同时进行时，开始得早的一方可能在开始得晚的一方之后写入，共享副本回到较旧的目录；同一键每秒最多写一次，超出时写入报 429（[KV 写入限制](https://developers.cloudflare.com/kv/api/write-key-value-pairs/)，2026-12-13 核对），被限流的写入本轮不重试。此后持有较新目录的实例继续用自己的，只见过共享副本的实例显示较旧的目录。共享副本在之后第一次写入成功的刷新时被纠正：管理员保存引起的，由约 10 秒后的确认写纠正；后台刷新引起的，前提是有实例收到普通请求、它手上较新的目录已从开始读库算满 1 小时、读库成功、写入成功。写入后其他地区读到新值还要经过 KV 的传播时间，官方说明可能需要 60 秒或更久（[KV 工作方式](https://developers.cloudflare.com/kv/concepts/how-kv-works/)，2026-12-13 核对）。所以管理员保存后，最晚约「确认写（约 10 秒）＋ KV 把新值传播到该区域＋实例内存 60 秒」处处生效：新值传播到之前刚读到旧共享值的实例，会把旧目录在内存里再留最多 60 秒。这个时限以确认写成功、已发出的旧写入已经结束为前提，否则由下一次成功刷新恢复；没有访问时后台刷新不会自行纠正。这段时间结账不受影响，始终以服务端实时价格为准。
- 滚动发布时新旧实例读写同一个键：之前版本写入的条目同样是目录加 `fetchedAt`，照常展示和比较；条目里多出的字段（如开发期构建写入的 `version`）忽略。
- 切库或时间点恢复后，新库上的读取开始得更晚，下一次刷新（或管理员保存）就会替换旧库的目录，不需要清缓存。
- 读取共享缓存超过 500 毫秒时，先显示本地目录并在后台刷新；没有本地目录时按上面的 3 秒上限等读库。读库超过 5 秒按失败处理并保留原有目录。写共享缓存超过 500 毫秒时记录告警并结束本轮刷新。已经打开的定价页（`/pricing` 与首页定价区块）按小时重新请求，要核对调价结果，请到后台保存一次套餐，再重新打开定价页。
- 数据库费用（[production-neon §4](runbooks/production-neon.md)）：只有普通请求会调度刷新；成功的刷新连同没变的目录一起写回共享缓存，约 1 小时是每个实例的成功刷新节奏：各实例都能读到新共享值时大约每小时读一次库；多地区（新共享值还没传播到该区域）、新起的冷实例、共享写入失败或被限流时会额外查库。每个实例在手上目录读库满 1 小时前不再刷新，失败后至少隔 60 秒；管理员保存另加一次约 10 秒后的确认读；快重读（模板默认）只读共享缓存，衍生项目的模拟支付例外见上文。没有访问时不查库，数据库可以缩容到零。原来后台刷新经查询缓存，多个实例在 60 秒内可以共用一次查询结果，现在各自读库，但仍受上面的频率上限约束。

**项目附加的定价数据**：衍生项目要把自有数据（例如按套餐附加的开放状态）和公开目录一起缓存时，改项目自有文件 `apps/web/src/features/marketing/pricing-catalog.project.ts`（template-sync 不覆盖）：把 `ProjectPricingData` 换成自己的类型，在 `readProjectPricingData(tx)` 里用传入的只读事务读库。它和套餐、价格在同一个只读事务里读取（同一个 5 秒截止，抛错时整次刷新失败并保留原目录），结果写进共享缓存、实例内存和构建快照的服务端副本。它不下发浏览器：公开响应去掉了它，客户端快照也不含它。服务端用 `readProjectPricing(runtime)`（`pricing.server.ts`）取用，母版不附加任何数据。

构建快照只有在构建期连得上数据库时才带这份数据。部署构建连不上库（快照是仓库示例），或者滚动升级时共享缓存里还是旧版本写入的目录，都没有 `project` 字段。项目代码必须把缺这个字段当作「未确认」，不能当成「未开放」或「为空」。

若仍显示旧价，先只读查库确认新价 `active = true`、旧价 `active = false`，再检查 `pricing.database_unavailable` 和 `pricing.cache_unavailable` 日志。

**回滚与再次调价**：回滚和调价走同样的顺序，由同步脚本完成：
1. 先在平台恢复要回到的旧价：Stripe 后台重新启用旧价（PayPal 重新启用旧计划），确认它在售。
2. 把目录改回旧金额，演练：旧价一行会标 `mapped but not on sale here; … re-enable it on the provider first`，当前新价列在「Would retire up to N」里。
3. 写入：同步核对旧价在平台上可售后，同一个本地事务里启用旧价、停用新价，提交后再停用平台上的新价。旧价在平台上没恢复时不会切换（提示 `… is archived on the provider …`），新价照卖。
4. 按「步骤」第 4 条验证。

回滚后再调价同理：先在平台重新启用目标新价（或改用一个新的金额，让 seed 生成新的价格），把目录改回新金额，再演练、写入。同步按远端实际状态重新停用旧价，不会复用上次的结果。

## 8. 支付模式与生产切换清单

`createPaymentRuntime` 是 Web、Jobs 和认证删除步骤共用的支付工厂。非敏感 Worker var `PAYMENT_MODE` 只接受 `test` / `live`，两端 Wrangler 顶层与 `env.staging` 均显式设为 `test`；两端 `env.production` 已登记但不设 `PAYMENT_MODE`，开放收款前生产支付保持关闭。只有 `SENTRY_ENVIRONMENT=development` 缺少模式时默认 test，staging、production 和未知环境缺失模式时关闭支付：结账、支付回调、退款申请与执行、回调重放等写入入口返回 503，Jobs 事件失败并交给既有重试机制；只读页面照常显示——空间账单页（余额、用量、可退款付款，购买入口关闭；退款申请区照常显示退款规则，不论有没有可退款付款都不出表单，提示暂不可在线申请并给可点击的客服邮箱——退款列表的 `canSubmit` 与提交用同一个判断 `paymentRuntimeOrNull`，整体收款不可用才关，单个渠道没配不关，退款在后台审批时才向渠道执行）、后台账单 / 回调 / 退款列表（支付模式显示为「未配置或配置无效」，渠道全部不可用，重放与执行退款入口关闭），与公开定价页同一做法（`apps/web/src/features/billing/payment-readiness.server.ts`）。结构化日志 `billing.runtime_invalid` 只包含安全字段名与模式，公开营销定价降级为支付不可用。

| 模式 | Stripe Secret Key | PayPal API origin |
|---|---|---|
| test | 仅 `sk_test_` | `https://api-m.sandbox.paypal.com` |
| live | `sk_live_` 或 `rk_live_` | `https://api-m.paypal.com` |

模式与 Stripe key 错配时在远端请求前返回 503，绝不自动切换；后台显示实际模式。Stripe 已验签事件和后台重放的 `livemode` 也必须匹配当前模式，在平台快照查询和账务写入前拒绝跨模式事件。`STRIPE_WEBHOOK_SECRET` 与 PayPal Client ID / Secret / webhook ID 本身无法通过前缀判断 test/live，必须由部署配置提供同一模式的完整一组；PayPal OAuth、业务请求及验签始终只访问选定 origin，失败不重试另一环境。

生产切换前逐项完成以下清单；本 change 只交付代码与离线验证，未配置 live 凭据或执行真实收款：

- [ ] 解决 [路线图 Q9](./08-roadmap.md#待决事项)：确认 Stripe 正式收款主体及支持地区、账户归属；若选择仅 PayPal 或 MoR，按最终方案配置启用的 provider。代码支持 live 不代表主体已获批准。
- [ ] 为生产配置独立数据库、KV、队列、域名与价格对象。不要复用测试数据库的 customer、subscription、payment、price ID；`billing:sync` 仍要求 `BILLING_SYNC_MODE=test`，不能用它创建 live 价格。Stripe live 价格用 `billing:sync-stripe-live`（见下文「Stripe live 价格映射」），先演练、经使用者确认后再写入。
- [ ] 核对根配置的 `billing.appId`。同一 Stripe 账户下的各项目使用不同标识，上线后保持固定。标识相同时，对方的付款通知照原流程处理，关联不上的会反复报错重投。
- [ ] 在生产 web **和** jobs 配置 `SENTRY_ENVIRONMENT=production`、`PAYMENT_MODE=live`；staging 继续 `PAYMENT_MODE=test`，不修改 staging secrets。生产配置由上线任务单独建立。
- [ ] 分别为主 Worker 与 jobs 配置生产 `STRIPE_SECRET_KEY`（优先用受限密钥 `rk_live_`，权限见下表）与 `STRIPE_WEBHOOK_SECRET`。密钥通过 Wrangler secrets 安全写入，不写模板、Git、PR 或日志。

  受限密钥的权限（网站运行用；权限名以 Stripe 后台受限密钥编辑页为准，表里给出对应接口便于对照；写权限包含读）。这张表由 `packages/billing/scripts/stripe-key-permissions.test.mjs`（`pnpm check` 里运行）与代码对 Stripe 的真实调用逐方法核对，代码增删 Stripe 调用而表没跟上时检查失败：

  | 权限 | 级别 | 网站用到的接口 |
  | --- | --- | --- |
  | Checkout Sessions | 写 | 建结账会话，读结账会话 |
  | Customers | 写 | 结账前为空间建客户、写邮箱 |
  | 客户门户（Customer portal） | 写 | 打开客户门户 |
  | Subscriptions | 写 | 订阅回调与每日对账读订阅（只读），打开客户门户前读订阅找到所属客户；取消（含删号、换支付平台时取消旧订阅和后台补偿取消）、恢复、立即换套餐；订阅计划（`/v1/subscription_schedules`）也归这一项，后台不单列：周期末降级、月付↔年付切换时建、改、读计划，取消和立即换套餐时释放已有计划 |
  | Invoices | 读 | 订阅入账读发票、发票行与发票付款（`/v1/invoice_payments`） |
  | Payment Intents | 读 | 积分包入账读付款 |
  | Prices | 读 | 升档差价入账读价格 |
  | Charges and Refunds | 写 | 读收费（争议），后台退款与退款核对 |
  | Webhook Endpoints | 读 | 只供下面的开收款前核对 |

  缺写权限时对应操作报错：缺 Subscriptions 写，用户取消、恢复、换套餐、删号与换支付平台时取消订阅、后台补偿取消，以及周期末降级、月付↔年付切换都会失败；缺 Subscriptions 读，账单页打不开客户门户，依赖读订阅的订阅回调处理和每日订阅对账也会失败；缺客户门户写，账单页打不开门户。缺读权限时付款通知处理失败、积分不到账（例如缺 Invoices 读，订阅入账读不了发票），每日订阅对账（只读订阅）也会失败。
  价格同步 `billing:sync-stripe-live` 另需 Products 写、Prices 写；设了 `billing.statementSuffix` 且可能新建订阅商品时，写入前还要读一次账户的卡账单前缀，需 Account 读（可用单独的密钥）。 2026-12-07 核对（订阅计划归 Subscriptions：同日在 Stripe 后台受限密钥编辑页只读核实，Billing 分组下没有单独的订阅计划项）。[受限密钥](https://docs.stripe.com/keys/restricted-api-keys)
- [ ] 在 Stripe live 环境登记 `https://<生产域名>/api/billing/webhooks/stripe`，订阅 §2 的事件并匹配固定 API 版本（`STRIPE_API_VERSION`，见 `packages/billing/src/stripe/client.ts`）；后台新建端点常常只能选账户默认版本，选不到时用接口建（`POST /v1/webhook_endpoints` 带 `api_version`）。取此 live endpoint 的 signing secret。不要复用 test endpoint 或本地 `stripe listen` secret；签名不通过或事件模式错配都会拒绝入账。
- [ ] 开收款前、换端点、换签名密钥或换密钥后跑 `pnpm billing:check-stripe-webhook`（环境变量 `STRIPE_SECRET_KEY`、`APP_URL`，只读）：核对通知端点唯一、API 版本与代码锁定一致、事件齐全，并逐项探测上表的读权限；有问题时逐条打印并以 1 退出。
- [ ] 在 PayPal live 应用取得生产 `PAYPAL_CLIENT_ID` / `PAYPAL_CLIENT_SECRET`，登记 `https://<生产域名>/api/billing/webhooks/paypal` 并订阅 §2 所需事件，将此 live webhook ID 配到主 Worker 与 jobs 的 `PAYPAL_WEBHOOK_ID`。Sandbox 应用、账号、ID 与当前验收 runbook 保持独立。
- [ ] 上线负责人完成受控真实付款、订阅、退款、回调和 Jobs 对账验收，核对后台 live 标识、账务幂等和积分。回滚到已验证部署；已有 live 账务的数据库不能直接切回 test。

### Stripe live 价格映射（`billing:sync-stripe-live`）

按目录（`packages/billing/src/catalog.ts`，衍生项目改成自己的价目）在 Stripe live 账户创建 Product / Price，并把 Price ID 写回 `plan_price`。生产库需已跑过 `billing:seed`：每个目录项必须有且仅有一条 Stripe 价格记录，缺失或重复时演练标明，写入在首次 Stripe 请求前退出。脚本只读显式注入的进程环境，不读 `.env.local`；目标库名必须与 `BILLING_SYNC_DATABASE_CONFIRM` 一致——连接串里库名有歧义（路径与 `database` 参数冲突、重复或别名参数、百分号编码）直接拒绝，连上后再用 `current_database()` 核实，核实前不列清单、不构造 Stripe 客户端、不写库。

```sh
# 演练：只列出现状和将创建的价格，不调用 Stripe、不写库，不需要 Stripe 密钥（可用只读库连接）
# 设了 billing.statementSuffix 时，可另给已在 Stripe 后台核对过的账户缩短前缀，预览新建商品的最终卡账单描述
CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=<只读库 URL> \
BILLING_SYNC_STATEMENT_PREFIX=<账户缩短前缀，可选> \
BILLING_SYNC_DATABASE_CONFIRM=<库名> pnpm billing:sync-stripe-live
# 写入：应用库连接 + live 密钥（sk_live_ 或 rk_live_，需 Products / Prices 写权限；设了 billing.statementSuffix 且可能新建订阅商品时另需 Account 读）
# 设了 billing.statementSuffix 时带上演练确认过的同一个前缀：账户前缀与它不一致就在首次写请求前退出
STRIPE_SECRET_KEY=… CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=<应用库 URL> \
BILLING_SYNC_STATEMENT_PREFIX=<演练确认的前缀> \
BILLING_SYNC_DATABASE_CONFIRM=<库名> BILLING_SYNC_CONFIRM=stripe-live pnpm billing:sync-stripe-live
```

- 写入会在 live 账户创建对象：先把演练输出交给使用者确认，再执行写入。
- 重跑幂等：已映射的价格按原 Price ID 核对，不改指向。本地还是占位时先按查找键 `saas_plan_price_<plan_price.id>` 找回 Stripe 上已建的价格（Stripe 已建、本地回写没提交且幂等记录已过期也不会多建）；没有查找键的旧价格按固定商品编号 `saas_plan_<去掉连字符的 plan.id>` 与元数据 `planId`、`planPriceId` 找回；首次建价时这个商品还不存在，只有第一页查询时 Stripe 指明缺的是商品（没指明时再单独查商品确认不存在），才视为没有已建价格，接着建商品再建价格；翻页开始后的任何报错都停下，不会因此另建。两种查找都包括在售与已归档的价格并逐页查完；找回已归档的保留原 Price ID、本地保持停用。查找键唯一，并发重跑的第二条创建会被 Stripe 拒绝。
- 多个候选（同一查找键或同一本地标识对应两条以上价格，可能分在不同页或一条在售一条已归档）时，这一项不创建、不回写，命令打印目录项、本地 `plan_price` 编号、商品与候选 Price ID，并提示：在 Stripe 后台核对各条当前用途后选定一条，把它写进该 `plan_price.provider_price_id`，归档不用的，再重跑。
- **既有手工价格的首次接入**：只认上面两种标识，不会按金额和周期把 Stripe 上手工建的价格认成同一条。老项目若在 Stripe 后台手工建过价格、本地仍是占位（例如用了别的商品编号、没有 `planId` / `planPriceId` 元数据），脚本找不到它，会另建一条等价价格。首次正式写入前，先在 Stripe 后台核对这类价格：要沿用的，把 Price ID 写进对应 `plan_price.provider_price_id`，并给它补上 `planId`、`planPriceId` 元数据（已映射价格按元数据核对，缺了会停下）。演练只读本地库，不能代替这一步。
- 输出遮挡：脚本的标准输出与错误输出统一遮挡连接串、口令、`用户名:口令@主机` 与 `host=` 的值；库名有歧义时只给固定提示，不回显输入；驱动错误只打印固定文本；同步中某一步 Stripe 请求失败时打印目录项、本地 `plan_price` 编号、失败的步骤（读账户账单前缀、查已映射价格、按查找键或商品找已建价格、查商品、建商品、建价格）、商品或价格编号与错误码，不打印 Stripe 返回的说明文字和原始异常。编号逐字段按确定格式核对（价格编号与上面的显示规则相同），不合格式的打印固定标记；错误码只打印认可的 Stripe 公开代码，其他情况打印固定的错误类型。读账户账单前缀失败时还列出受影响的订阅套餐，此时还没有任何写入。测试模式 `billing:sync` 失败时用同一套输出，以非零状态退出。
- Stripe 上已归档的价格不会被重新标为可售：只有远端可售且套餐启用才启用本地价格，否则保留原 Price ID、本地保持停用并提示。
- 目录外的价格（已停用的旧金额、整档移除或无价套餐的旧占位）标为历史，不计入新增，也不会创建。
- **卡账单站名**（`billing.statementSuffix`，见上文「Stripe 实现要点」）：新建的订阅商品带「账户缩短前缀 后缀」描述，与测试同步用同一个计算函数；已有商品保持原样，积分包商品不带。演练不读 Stripe 账户，按订阅套餐列一次：目录内价格全部已映射的标 `existing product, kept as is`；只要还有一条目录内价格是占位（包括月付已手工映射到别的商品、年付还是占位这类混合情况，占位价格仍会去找自己的确定性商品编号），同步就可能新建商品，演练确认不了 Stripe 上是否已有，标为本地无法确认、写入时以远端为准，并给出「若新建」时的描述（给了 `BILLING_SYNC_STATEMENT_PREFIX` 时算出字样，没给时说明写入时按账户前缀计算）；描述不合格（5–22 个字符、不含 `<>\'"*`）标为问题并退出。只要可能新建订阅商品，写入时就在任何 Stripe 写请求和库写入前只读一次账户的有效缩短前缀：与演练时给的前缀不一致、账户没有前缀或描述不合格都在这里退出；核对通过的前缀用于这次执行的所有新商品，Stripe 适配器不再自己读账户。写入命令请带上演练确认的同一个 `BILLING_SYNC_STATEMENT_PREFIX`。Stripe 上已有的商品沿用、描述保持原样。
- **调价**：改了目录金额后先 `billing:seed` 生成新占位，再同步。演练列出「Would retire up to N」候选旧价与「Would re-check N」要再核对的已停用旧价；写入时先在本地事务里启用新价、停用旧价，提交后再归档 Stripe 上的旧价（先读状态，不删除、不改编号）。见上文「调价」。
- 只处理 Stripe。PayPal 积分包是一次性订单，没有远端 Plan（见 P2 验收记录）；PayPal live 订阅价格不在本脚本范围。
