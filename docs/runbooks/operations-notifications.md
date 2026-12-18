# 运营通知渠道与每日心跳

运营通知（`payment.succeeded`、`refund.requested`、`webhook.failed`、`queue.dead_letter`、
[每日计费告警](#每日计费告警)的六种、`ops.bulk_job.guard_tripped`、`admin.step_up.rescue`、`cache.failing`，以及每日心跳 `ops.heartbeat`）由 jobs 的 events 队列消费者
投递到后台配置的渠道。入口：后台 **设置 → 运营通知**。三个渠道互相独立，未配置的渠道直接跳过：

| 渠道 | 需要填写 | 何时投递 |
|---|---|---|
| Telegram | Bot token + Chat ID | 两项都有 |
| Discord | Webhook URL（`discord.com/api/webhooks/...`） | 有 URL |
| 通用 HTTPS webhook | Webhook 地址，密钥可选 | 有地址 |

地址和密钥只存数据库 `setting` 表，不进 KV 缓存、不回显，审计记录中为 `[REDACTED]`；保存后立即生效。
输入框留空表示保留已配置值，勾选「清除」才会删除。后台保存与管理员 MCP 的 `settings.set` 共用同一套校验；
后台保存需要管理员二次验证，经管理员 MCP 改动这些密钥类设置需管理员确认后才写入。

## 接入通用 HTTPS webhook（如运维 bot）

1. 在接收端（运维 bot 的 webhook 触发器等）复制它给出的 **Webhook 地址**；如果它另给了发送方密钥，一并复制。
2. 后台「HTTPS Webhook」一栏：地址填入「Webhook 地址」，**有地址即投递**。接收端地址里已带凭据时，密钥留空：
   同时带两份凭据会被部分接收端拒收（如返回 400 ambiguous_credential）。接收端要求 `Authorization: Bearer` 时才填密钥。
   密钥输入框留空表示保留原值：从「地址 + 密钥」换成自带凭据的地址时，勾选「只清除 Webhook 密钥」，否则旧密钥仍会随请求发送。
3. 地址必须是公网域名的 `https://`，不带端口、用户名密码或 `#` 片段；IP 字面量、`localhost`、
   `.internal` / `.local` 等内网后缀会被拒绝。密钥只接受 8–512 位可见 ASCII 字符。
   自托管部署在发送时还会自己解析域名，只连通过校验的公网地址；域名解析到本机、内网、链路本地（含云厂商元数据地址）等
   非公网地址时按渠道配置错误处理（`OPERATIONS_WEBHOOK_REJECTED`，不重试）。非公网按 IANA 特殊用途地址登记表判定
   （含文档、基准测试、6to4、Teredo 等网段）。Cloudflare 部署的出站请求经 Cloudflare 网络发出，不在部署主机的内网。
4. 保存后状态显示「已配置」。只填了密钥、没有地址时显示「需配置地址」，不会投递。

## 请求格式

```http
POST <Webhook 地址>
Content-Type: application/json
Authorization: Bearer <密钥>        （只在填了密钥时发送）
Idempotency-Key: <event>:<sourceId>

{
  "v": 1,
  "id": "<event>:<sourceId>",
  "event": "refund.requested",
  "sourceId": "<退款申请 ID>",
  "workspaceId": "<可选>",
  "amount": 199,
  "currency": "USD",
  "text": "New refund request\nReference: ...\n..."
}
```

- `amount` 为最小货币单位整数；`workspaceId`、`amount`、`currency`、`count` 等字段视事件可能缺省。
- `text` 与 Telegram / Discord 的消息文案相同，可直接转发；结构化字段供接收端解析。
- 接收端应按 `id`（或 `Idempotency-Key`）去重：队列重试与死信重放可能重复投递。

## 失败与重试

- 2xx 才算成功。3xx 不跟随（视为失败），单次请求 5 秒超时。
- **4xx（408、429 除外）是渠道配置错误**（地址或凭据不对），记为 `OPERATIONS_<渠道>_REJECTED`，不可重试：
  这条通知直接进死信，日志记 `operations.channel_rejected`（只含渠道和状态码）。死信消费者为它发「死信」告警时
  若同一渠道再次拒收，死信已落库即确认，不会每分钟重投到同一个坏渠道。改正后台配置后，之后的通知恢复投递。
- 408、429、5xx、超时和网络异常按暂时失败处理（`OPERATIONS_<渠道>_DELIVERY_FAILED`）。按日认领的事件（`webhook.failed`、`cache.failing`、`ops.heartbeat` 与六种[每日计费告警](#每日计费告警)）以外的事件按队列策略重试，耗尽后进入死信；
  按日认领的事件只有明确没发出（429、Telegram 返回 `ok: false`）才在同日重发，重试耗尽仍没发出就进死信；其余见下面「发送结果无法确认」。
- 同一条通知依次尝试全部已配置渠道，一个渠道失败不影响其他渠道收到；都试过之后，有暂时失败就整条重试，
  只剩拒收就按终态进死信。
- 每个渠道成功后写一条审计 `operations.sent.<telegram|discord|webhook>`，拒收后写一条 `operations.rejected.<渠道>`
  （targetId 都是 `<event>:<sourceId>`）。已成功和已拒收的渠道会跳过。投递失败不影响触发告警的业务流程。日志不包含地址与密钥。
- **按日认领（`webhook.failed`、`cache.failing`、`ops.heartbeat` 与六种每日计费告警）**：来源编号都带 UTC 日期（`webhook.failed` 是「登记 ID:日期」，`cache.failing` 是「`read` 或 `write`:日期」，心跳是 `heartbeat:<日期>`，每日计费告警见[下文](#每日计费告警)），
  在发送前按事件、来源编号和渠道原子认领，**每个渠道每个 UTC 日最多送达一次**。两个消费者同时收到同一通知时，只有拿到认领的消费者发送。
  认领写入可追加的审计表并复用其唯一主键。明确未送达的暂时失败（如渠道返回 429）写释放记录，可在同日重新认领。
  超时、断线、服务端结果不确定时保留认领并记 `operations.uncertain.<渠道>`。进程退出或发送后审计写入中断也保留原认领，以免重复通知。
  **代价**：认领之后、发送之前进程被打断（或明确未发送后写释放记录失败）时，这条认领没有结果、也不会失效，当天这个渠道不再发送这条通知；
  对心跳来说就是当天这个渠道漏一次心跳，运维会看到当天没收到，次日换新键照常发送。
  渠道明确拒收沿用拒收审计和死信处理。下一 UTC 日仍失败时使用新键，可再次通知。其他运营事件沿用原有渠道重试规则。
  `webhook.failed` 的 `sourceId` 使用通知登记 ID 和日期（`<deliveryId>:<YYYY-MM-DD>`）。发布过渡期旧版 Web 发出的 `<deliveryId>:<尝试次数>`
  在 jobs 队列入口换成「登记 ID:消息入队的 UTC 日期」，当天旧版已按旧键送达的渠道也算已送达，所以新旧版本混跑时同日仍只发一次。
- **发送结果无法确认（按日认领的事件）**：第一次遇到超时、断线或 5xx 时记 `operations.uncertain.<渠道>` 并让队列重试一次；
  重试时该渠道当天已有认领，不再发送（避免重复告警），队列确认消息并记 `operations.unconfirmed`（日志带来源键和渠道），
  不记 `operations.delivered`，也不进死信。排查：在日志里搜 `operations.unconfirmed`，或查审计
  `select created_at, action, target_id from audit_log where action like 'operations.uncertain.%' order by created_at desc limit 50`；
  到对应渠道（Telegram 群、Discord 频道、webhook 接收端日志）确认当天是否收到这条告警。没收到就说明那天的这条告警丢了：
  `cache.failing:<read|write>:<日期>` 直接按下面「缓存读写连续失败」的「收到后」排查缓存；
  付款告警 `webhook.failed` 按 `target_id` 里的登记 ID（`webhook.failed:<登记 ID>:<日期>` 中间那段）查这条付款通知的失败原因（只读）：
  `select provider, provider_event_id, type, status, attempts, error, received_at, processed_at from webhook_event where id = '<登记 ID>'`。
  后台「Webhook 事件」页（`/admin/billing/webhooks`）的搜索框（地址参数 `q`）可按空间编号、订单号、付款人邮箱或支付平台的事件 ID（`provider_event_id`）搜，
  不能按登记 ID 搜；先用上面的查询拿到 `provider_event_id`，再到该页搜索或去支付平台后台对照。次日仍失败会用新键重新通知。
- **到了队列重试上限**（第 6 次尝试）：按日认领的事件如果这次只剩「结果无法确认」的渠道（例如前几次渠道 429、这次 503），
  按无法确认结束：确认消息、记 `operations.unconfirmed`，不进死信、不发「死信」告警，当天不再重发；还有明确失败的渠道时照常进死信。
  其他运营事件到上限照常进死信。

## 缓存读写连续失败 `cache.failing`

一部分缓存写删失败按设计只记日志、请求照常返回（范围见 `docs/04-auth-and-tenancy.md` 会话缓存一节），缓存坏了没人知道，所以加这条告警。

- **触发**：web 与 jobs 在缓存（Cloudflare KV `CACHE`；自托管 Valkey 的 `auth`、`settings` 两个命名空间）外包一层计数
  （`@saas/platform` 的 `monitorKeyValueStore`）。同一类操作（读；写含删除）最近 **5 次**失败都在 10 分钟内、期间没有一次成功，就发一条。
  每类只留最近 5 个失败时间（固定容量，持续故障时每次失败的开销不变），一有成功就清空。单次失败多是瞬时抖动，10 分钟内 5 次失败且没有成功基本是持续故障。
  计数按进程（Workers 隔离环境）各自算，流量很低时可能晚一些才触发。
- **去重与重试**：同一进程同一类同时只有一次在途尝试；发送期限 10 秒（自托管队列用语句超时让写入到期报错，Cloudflare 由同一期限兜底），
  入队成功才记为当天已报（每类只记最近成功的日期），之后当天不再报；入队失败或超时（队列缺失、拒绝或到期）1 分钟后同类再失败会重试。日志：队列缺失、拒绝以及自托管的语句超时
  各记一条警告，按 `event` 为 `operations.enqueue_failed` 且 `eventName` 为 `cache.failing` 检索，`sourceId` 为 `read` 或 `write`；Cloudflare 上 10 秒期限到期后重试，这一步不输出日志。迟到的旧结果不影响新的尝试。跨进程由上面的「按日认领」保证**每类每渠道每天一条**，
  遇到发送结果无法确认时同样按上面的规则处理。
- **内容**：标题「Cache operations failing repeatedly (KV / Valkey)」、`Reference`（操作类型与 UTC 日期，`write` 含删除）、
  `Count`（触发判定的失败次数，即阈值 5，不是全站或本进程的总失败数）和 `Within`（这 5 次失败从第一次到最后一次的分钟数，至少 1），
  **不带键名**（会话缓存的键就是令牌）。当天同类不再重复提醒，故障持续时以缓存服务自身的状态为准。
- **同键限流也会计数**：Cloudflare KV 同一个键每秒只许写一次，漏洞扫描等突发请求同时回填同一个缓存键时会连续收到 429，仍可能触发一次这条告警。
  这时页面不受影响（设置、公告、模型列表的缓存写失败只记日志，照样返回已查到的值）。Workers 运行时对 KV 写失败只给 HTTP 状态，
  同键限流和账户额度用完都可能是 429，适配层不做猜测，一律计数，宁可偶发多报也不漏报真实故障。
- **收到后**：收到 429 引起的告警时，看 Cloudflare 后台的 KV 用量与 Cloudflare 服务状态。若同一时段有扫描突发，且几分钟内自行停止、
  用量与状态正常，可视为突发限流，不用处理。日志 `cache.kv.same_key_rate_limited` 只是带重试的写入重试耗尽时的 429 日志，
  不区分同键限流与账户额度；`retry: false` 的写入（如定价缓存）不出这条日志，但照样计入告警。排查以 KV 用量与服务状态为准，不能单凭这条日志判断。
  其他情况在 Cloudflare 后台看 KV 的状态与 Workers 日志里的 `auth.session_cache_write_failed`；自托管看 Valkey 是否在线
  （`/api/health` 的 cache 依赖）。会话以数据库为准，缓存里残留的会话副本读到时会被拒绝并清掉；删号的缓存清单由 jobs 心跳继续重试。
- **健康检查**：Cloudflare 的 `/api/health` 不加 KV 检查。健康检查会被拨测频繁调用，每次读写 KV 有费用，KV 的故障也常是个别地区、
  短时的，放进健康检查容易误报；持续故障由这条告警通知。自托管的健康检查原本就包含 Valkey。

## 每日计费告警

每天 UTC 04:00 的计费检查（规则见[支付文档](../05-billing.md#每日对账)）发现问题时发送。正文写明发生了什么、有什么影响、要做什么。
同一来源每个渠道每个 UTC 日最多一条；带「汇总」的每轮最多 10 条明细，超出时加一条带总数的汇总。

| 事件 | 什么时候发 | 来源编号 | 要做什么 |
|---|---|---|---|
| `billing.daily_incomplete` | 当天的检查出错、到时限、被中断或没有触发；`count` 是没跑完的项数 | `billing_daily:<日期>` | 下一天会再试。刚改过支付配置、没跑完 2 项以上，或连续两天收到，就查 `billing_daily_run` 和任务日志；三项都没跑且日志有 `billing.runtime_invalid`，是支付模式或密钥填错、没填 |
| `reconciliation.failed` | 某个空间的积分与流水对不上，或订阅同步失败（有汇总） | `reconciliation:<日期>:<序号或 summary>` | 查审计 `billing.cron.credit_reconciliation.failed`、`billing.cron.subscription_reconciliation.failed` 里的原因 |
| `reconciliation.subscription_missing` | 真实用户的订阅在支付平台查不到，每天发直到处理（有汇总） | `subscription_missing:<订阅 ID 或 summary>:<日期>` | 到 Stripe 或 PayPal 后台核对。账号其实是测试账号的，在用户页标记后即停 |
| `reconciliation.provider_mismatch` | 本轮某平台明确回答查不到的真实用户订阅有 5 条以上，且占它本轮明确回答的一半以上；代替该平台的明细 | `provider_mismatch:<平台>:<日期>` | 马上核对支付密钥是不是收款账户的 |
| `reconciliation.test_subscriptions_missing` | 测试账号和管理员账号查不到的总数变了，包括减少到 0 | `test_subscriptions_missing:<数量>:<日期>` | 不用处理 |
| `reconciliation.cancel_unconfirmed` | 发过 PayPal 到期取消但结果不明，PayPal 上仍没取消，每天发直到取消（有汇总） | `cancel_unconfirmed:<订阅 ID 或 summary>:<日期>` | 到 PayPal 后台找到这条订阅，没取消就手动取消。系统不会自动再发 |

来源编号里的订阅 ID 是本站编号。在后台 Orders & refunds > Subscriptions 搜它，打开 Details 能看到客户邮箱和平台编号；同一空间可能有多条订阅，不要只按空间找。也可以查库（只读）：
`select provider, provider_subscription_id, status, reconcile_cancel_requested_at, remote_missing_at from subscription where id = '<订阅 ID>'`。

通用 webhook 的接收端如果按事件名放行，要加上这几种新事件。

## 每日心跳 `ops.heartbeat`

渠道坏了时告警本身也发不出来，所以每天发一条心跳：**收不到心跳就说明渠道或定时任务出了问题**。

- **时间**：每天 UTC 03:00（北京时间 11:00），挂在已有的每日维护触发器（`0 3 * * *`，与空间清理、每日指标同组）上，
  不另占 Cron 触发器，避开 04:00 的每日计费任务。按 UTC 日去重（`sourceId` 为 `heartbeat:<YYYY-MM-DD>`）：与付款失败、缓存告警相同，发送前按「日期 + 渠道」原子认领，同一天重跑或并发重投都只送达一次；发送结果无法确认（超时、断线、5xx）时当天不再补发。
- **路径**：与告警完全相同（events 队列 → 已配置的全部渠道），使用同一份渠道配置。
- **字段**（只有计数与时间，不含空间、用户或渠道地址）：

| 字段 | 含义 |
|---|---|
| `delivered24h` | 过去 24 小时成功送达次数（审计 `operations.sent.*`，一条通知送到两个渠道记 2；心跳自己的送达不计） |
| `failed24h` | 过去 24 小时最终投递失败、进入死信的运营通知（按队列消息计，一条消息可含多条通知；含心跳本身） |
| `deadLetters` | 当前保存的死信条数（全部队列） |
| `lastDeliveredAt` | 最近一次成功送达告警的时间（ISO 8601 UTC，心跳自己的送达不计）；从未送达为 `null` |

```json
{
  "v": 1,
  "id": "ops.heartbeat:heartbeat:2026-12-04",
  "event": "ops.heartbeat",
  "sourceId": "heartbeat:2026-12-04",
  "delivered24h": 12,
  "failed24h": 1,
  "deadLetters": 3,
  "lastDeliveredAt": "2026-12-03T10:15:02.123Z",
  "text": "Daily alert channel heartbeat (not an alert)\nReference: heartbeat:2026-12-04\nDelivered (24h): 12\nFailed (24h): 1\nDead letters: 3\nLast delivered: 2026-12-03T10:15:02.123Z"
}
```

- 心跳自己的送达不计入 `delivered24h` 与 `lastDeliveredAt`：渠道断了一天、刚恢复的那天，`lastDeliveredAt` 仍停在中断前最后一条告警，能看出中断。
- 心跳按日认领，规则同上面「失败与重试」：渠道拒收（配置错误）直接进死信，明确未送达（429 等）重试耗尽后进死信，两者都计入次日的 `failed24h`；
  发送结果无法确认（超时、断线、5xx）按无法确认结束，不进死信、不计入 `failed24h`；认领后、发送前被打断时当天这个渠道漏一次。
  心跳进死信时**不再连带发送「死信」告警**：渠道坏了时那条告警同样发不出去，第二天收不到心跳就是信号。

staging / 生产的地址与密钥由运营者在各自环境后台手工填写，不写入仓库或 Wrangler 配置。
