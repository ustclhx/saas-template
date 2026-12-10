## Context

动机见 proposal.md。现状（读代码得出）：

- 每日汇总 `apps/jobs/src/cron/metrics-daily.ts` 写 `metrics_daily` 与 `metrics_cohort_weekly`，后台概况（`apps/web/src/features/admin/dashboard.server.ts`）、指标页（`apps/web/src/features/admin/metrics.ts`）、MCP `metrics.summary`、`metrics.dashboard` 和总控台都只读这两张表，另外付款人数由 `packages/db/src/metrics.ts` 的 `netPayers` 现算。
- 每轮汇总：前一日写全部列 → 近 35 天只重写「流量类列」（收入、退款、付款人数、发出积分、媒体任务）→ 近 90 天里版本较旧的行每轮最多补 31 天 → 漏斗刷新近 180 个注册日 → 留存重算近 12 个注册周。注册数、用户总数、空间数、积分消耗、每日赠送、超额吸收、文字回复这些列只在汇总当天写一次，之后再也不会更新。
- 当前指标版本 3（#708）：发出积分不计「管理员在后台给自己个人空间」的发放，靠 `credits.adjust` 审计的操作人判定。
- 管理员身份是 `user.role` 里含 `admin`（可为逗号列表，`isPlatformAdmin`）。改角色只有两条路：`BOOTSTRAP_ADMIN_EMAILS` 自动提升（`packages/auth/src/admin-bootstrap.ts`，写审计）和直接改库；Better Auth 原生 `/admin/set-role` 已关闭（404）。
- 服务端 `sign_up`：注册钩子 `databaseHooks.user.create.after` 里先 `bootstrapAdmin`、再入队；`payment_success`：webhook 提交后入队。两种事件都由 jobs 消费队列时 `resolve()` 读库再发 Plausible（`apps/jobs/src/notifications/analytics.ts`），付款按空间最早的所有者归因。
- 删号（`packages/auth/src/deletion.ts`）不删 `user` 行，只把邮箱改成 `deleted+<id>@invalid` 并清空资料，删个人空间的成员关系；个人空间的 ID 就是用户 ID。
- 模板本身没有「按站点分用户数」，多站衍生项目（xuanxue）自己按 `user_attribution.signup_host` 分。

## Goals / Non-Goals

**Goals:**
- 一处定义「谁计入统计」和「每笔数据归谁」，每日汇总、概况现算、外部统计发送、衍生站都调用同一份。
- 标记、取消、管理员身份变化后，下一轮汇总（UTC 03:00）就把近 90 天全部按新口径重算，不漏日子。
- 普通用户无法设置、读到这个标记。

**Non-Goals:**
- 不剔除未登录时的网页访问量（浏览器端统计）。
- 不撤回已经发到外部统计的历史事件。
- 不回算每月订阅收入、付费空间数的历史快照。
- 订单、退款、积分流水、用户列表、对账不做任何过滤。
- 不按邮箱是否含 `test` 猜测。

## Decisions

### 1. 标记存在 `user` 表的一列，经 Better Auth 声明为不可写、不返回

`user.test_account boolean not null default false`，在 `createAuth` 的 `user.additionalFields` 里声明 `{ type: 'boolean', input: false, returned: false, defaultValue: false }`（better-auth 1.7.7 的 `DBFieldAttribute` 支持这两个属性）。

- `input: false`：注册、`/update-user` 的请求体不能写它。
- `returned: false`：不出现在 `get-session` 响应和会话 Cookie 缓存里（KV 会话缓存是服务端内部存储，存完整用户行，不经任何接口返回）。实现时用测试核对；应用自己的 loader 只按字段挑选用户列，不整行回传，守卫测试检查普通用户能拿到的会话与资料接口都没有这个键。
- 删号流程不动这一列，删号后标记保留。

备选：单独一张 `user_test_account` 表。不改 Better Auth 的表，但每条统计查询都要多一次反连接，衍生站写判定也更麻烦；注册时还得在另一条语句里写，不能和建用户同一条 insert。选一列。

### 2. 「计入统计」与归属规则，只写在 `packages/db/src/metrics.ts`

**计入的用户**：`test_account = false`，且当前 `role` 不含 `admin`。已删号账号按同一规则（没标就计入，和现在一样）。

**空间的代表所有者**：个人空间 = ID 等于空间 ID 的用户（删号后成员行没了也能判定）；团队空间 = 当前最早加入的所有者（`member.created_at, id`）；团队没有所有者时为空，空间与付款照常计入，只是认不出付款人。只写在 `workspaceOwner` 一处：付款人、空间与付款的剔除条件、外部统计 `payment_success` 的归因都取它，不各写一份（注销用户个人空间的订阅付款，付款人仍是他本人）。

**一笔数据归谁**：表里有操作用户（`user_id` 非空）就归这个用户；只有空间的归空间的代表所有者；付款归付款人（一次性购买 = 下单用户，订阅付款 = 代表所有者，即 `netPayers` 的 payer）。退款跟原付款走。

逐项指标（`git grep` 全部读取点后列出；`metrics.summary` 读 `readAdminMetrics`，`metrics.dashboard` 与总控台读 `readAdminDashboard`，都只读下表各列加付款人现算）：

| 指标（列） | 数据来源 | 归属判定 |
|---|---|---|
| 注册 `registrations`、用户总数 `total_users` | `user.created_at` | 用户本人 |
| 空间数 `total_workspaces` | `organization.created_at / deleted_at` | 代表所有者 |
| 付费空间 `paid_workspaces`、每月订阅收入 `mrr_by_currency` | `subscription` × `plan_price` | 代表所有者；当天快照，历史不回算 |
| 积分消耗 `credits_consumed`（`bigint`） | `credit_ledger` type=consume | `user_id`（消耗行都有），为空时代表所有者 |
| 每日赠送 `daily_grant_count / credits` | `credit_ledger` grant, ref_type=daily | 代表所有者（个人空间即本人） |
| 发出积分 `credits_granted` | `credit_ledger` grant/adjust, delta>0 | `user_id` 为空（发放行都为空）时代表所有者 |
| 超额吸收 `overage_absorbed`（`bigint`）`/ by_model` | `credit_hold`（captured），按模型经关联消息 | `credit_hold.user_id` |
| 文字回复 `text_completed / failed / aborted` | `ai_message` → `ai_conversation` | `ai_conversation.user_id` |
| 图片视频 `media_succeeded / failed` | `ai_task` | `ai_task.user_id` |
| 收入 `revenue_one_time / subscription` | `payment` | 付款人 |
| 退款 `refunds_one_time / subscription` | `payment_refund`、对账差额 | 原付款的付款人 |
| 付款人数 `paying_users`、概况现算的付款人数与按桶人数 | `netPayers` | 付款人本身须计入 |
| 漏斗 `cohort_activated / cohort_paid` | 注册人群 + `ai_task` / `ai_agent_turn` / `ai_message` / `netPayers` | 人群只含计入用户；激活看本人活动；付费看本人是付款人 |
| 留存 `metrics_cohort_weekly` | 注册人群 + 四类活动 | 人群只含计入用户 |
| 指标页付费转化 | `paid_workspaces / snapshot_workspaces` | 两列是同一次快照，见决策 4 |

混用情况（测试用例覆盖）：

- 测试账号建的团队里有真实成员：真实成员的生成、消耗按本人计入；团队的付款、发放、空间数按代表所有者（测试账号）不计。
- 真实用户的团队里有测试成员：测试成员的生成、消耗不计；付款、空间数计入。
- 多个所有者：只看最早加入的那位，与付款人口径一致。
- 所有权转让：代表所有者换人后，该空间历史上的付款、发放按新所有者判定（沿用现有付款人口径的已知限制）。转让不改变不计入名单，不触发补算；最近 35 天在下一轮自然纠正，更早的不改。
- 管理员给自己个人空间发积分：代表所有者是管理员，不计——#708 的规则被完全覆盖，删掉那段审计判定与相关说明。管理员给真实用户空间发积分照常计入，管理员给自己是代表所有者的团队发积分也不计（新口径比旧规则更一致）。

**共用判定**（给衍生站用）：`@saas/db` 导出

- `populationCtes(sql)`、`paymentExcluded(sql)`：postgres.js 片段，不计入的账号、代表所有者不计入的空间、付款人不计入的付款，每日汇总与 jobs 使用；
- `countedUser(userTable)`：Drizzle 条件，衍生站按站点分用户数时 `where(countedUser(user))`；
- `isCountedUser({ role, testAccount })`：内存判定，外部统计发送与后台显示使用。

三者的规则由同一个单元测试对拍。衍生站文档写明「统计用户一律用这三个之一」。

查询方式：每条统计查询先用 CTE 取出被排除的用户集合（管理员与测试账号，通常几十个）和由它们代表的空间集合，再 `not in` 反连接；不逐行子查询。`user` 表按主键和全表扫描即可，暂不加索引；实现时用 10 万用户、200 万流水的夹具测 90 天整段重算耗时，超过 1 秒再加部分索引 `where test_account`。

### 3. 夜间按「不计入名单」的摘要判定哪些天要重算

不在标记动作里登记任何东西。夜间汇总自己算出当前不计入的账号集合（测试标记 + 管理员），和上次写入时的摘要比较，不同就按新口径重算。后台按钮、MCP、迁移补标、管理员自动提升、直接改库，全都不用各自登记，也不需要「从哪天起」。

摘要存在每一行汇总里：`metrics_daily` 加一列 `population_digest text`。某天 D 的期望摘要 = 对「注册时间早于 D 结束、当前不计入」的账号 ID 排序拼接后取 md5（UTC）。一行在以下任一情况下视为过期：版本低于 4，或 `population_digest` 与期望摘要不同（含为空）。

为什么按天存、只算「当天以前注册的」账号：

- 标记一个旧账号，只有他注册日及以后各天的期望摘要变了，正好就是要重算的范围，不需要单独记 from_day。
- 新注册的示例邮箱账号（自动标记）只改变注册当天及以后的摘要，不会让 90 天全部过期。如果整站只存一个摘要，生产上每天有验收账号注册就天天整段过期，近 90 天每晚都要整段重算；按天存只重算真正变了的天。
- 哪天已按当前名单算过、哪天还没有，看每行的摘要即可，不需要另一处状态；概况也据此逐日判断能不能比（决策 5）。

管理员身份按「当前身份」算整段历史：升为管理员后，他注册以来的数据全部不计；取消管理员后全部恢复计入。两种变化都改变摘要，自动触发重算。

已知限制：接手了比自己注册更早建的团队后再被标记，团队在他注册前的付款、发放不会被重算（与所有权转让同一限制）；最近 35 天每晚整段重算，不受影响。

### 4. 夜间任务：扩大可重算列，补算同时看版本与摘要

- **可重算列**：除每月订阅收入 `mrr_by_currency`、付费空间 `paid_workspaces`、快照空间数 `snapshot_workspaces`（无法回溯的快照）和 `data_through`、`computed_at` 外，全部列都改为可重算。这样旧日期的注册数、用户总数、空间数、积分消耗、每日赠送也随重算更新（现在不会）。
- **每轮流程**：近 35 天整段重算（写入当时的期望摘要）→ 近 90 天里其余过期的行一次补完，最早优先，每轮上限 `METRICS_BACKFILL_CAP = 90 − 35 = 55` 天，正好是 35 天以前的全部剩余天。标记一个 90 天前注册的账号，当晚近 90 天全部重算完。每轮都补完，名单连续几晚都在变、汇总日逐日向前时，也不会有中段一直轮不到，不需要另记前进位置。实测（10 万用户、200 万积分流水、本地 PostgreSQL 17）：补 55 天 0.68 秒，含补算的整轮约 1.7 秒。
- **会被清理的内容**：文字回复 `text_*`、图片视频 `media_*`、超额吸收 `overage_absorbed / by_model` 依赖对话、消息、媒体任务，删空间、删号后这些内容按保留期删除，再算只会变少。这几列只在这一天过期（版本旧或名单摘要变了）时重写；没过期的天即使在近 35 天整段重算里也保留原值，内容清理不会抹掉真实用户的历史生成量，已结算预扣也不会因关联消息被删从原模型挪到 `unknown`。超额总数来自不删的预扣，仍随「按模型」一起保留，两者才对得上。漏斗的激活人数不取较大值：近 35 个注册日，以及近 90 天补算范围内核实标记对不上（过期要补算）的注册日，每晚按现有数据重算并覆盖，范围不扩大，内容清理后可能变少；其余注册日（含近 90 天以前名单变了的）保留历史值，名单不符时核实标记为空、概况按缺值处理。留存人数在名单摘要与人群人数都没变时保留原值，变了才按现有数据重算覆盖。不建按用户的激活事实表。已知限制：名单变了必须重算的天，已清理的内容补不回来，这几列按剩下的内容算（写进口径说明与升级说明）。
- **付费转化的分母**：新列 `snapshot_workspaces` 与 `paid_workspaces` 在同一次汇总里写下，此后不随重算改；`total_workspaces` 随名单重算。指标页的付费转化 = `paid_workspaces / snapshot_workspaces`，两数永远同口径。迁移用原 `total_workspaces` 回填旧行（升级前从没重算过，两者本就是同一次写入）；旧版本任务写的行此列为空，重算前先用它当时的 `total_workspaces` 补上。补缺的历史天没有快照，记 0，转化为空。新任务写快照时同时写 `snapshot_paid_workspaces`（同一次快照的付费空间数），迁移用原 `paid_workspaces` 回填；读取时只有 `paid_workspaces` 等于它才算比率，旧版本任务覆写过付费空间数的那天比率为空。
- **金额类列**：积分消耗 `credits_consumed`、超额吸收 `overage_absorbed` 扩成 `bigint`（与已有的 `daily_grant_credits`、`credits_granted` 一致），聚合按 `bigint` 精确求和，以文本读出后用 JavaScript `BigInt` 原样写回，不经双精度（按模型的超额也一样）。读侧不变，后台与 MCP 读出时转成数字，单日合计超过 2^53 − 1 后末位可能不准（口径文档写明）。每笔明细仍是原来的整数上限，只是一天合计可以超过 32 位。旧版本代码读写这两列实测照常，但改列类型按模板规则属于收缩，见决策 10。
- **算与写同一快照**：期望摘要和指标在同一个可重复读事务里算，写入的摘要就是算这些数时的名单；事务开头照旧锁表，重叠的轮次串行。
- **任务中途失败**：事务回滚，行的摘要不变，下一轮仍过期、照样重算，不会漏日子。
- **任务运行中又有新标记**：本轮快照里看不到，写入的是旧名单的摘要；下一轮期望摘要变了，再重算。
- **滚动部署时旧版本任务写回**：旧代码写的行版本为 3（或补缺行时摘要为空），新代码下一轮按过期重算（与 #708 同一机制）。
- **每轮上限**（`docs/bulk-jobs.md`）：这个任务只写自己的汇总表，仍按「只写入自身状态」声明 `{ kind: 'none' }`；`apps/jobs/src/bulk-job-registry.ts` 的说明写明「版本较旧或不计入名单变化的天」与每轮 55 天。
- **代价**：摘要每天一条聚合，被排除的账号通常几十个，90 天一次查询。
- 漏斗（近 180 个注册日）与留存（近 12 个注册周）本来每晚整段重算，加上人群过滤即可。

### 5. 指标版本 4 与较上期

`METRICS_VERSION = 4`。升级后近 90 天的行都过期（版本旧、摘要为空），下一轮汇总全部补完。

概况「较上期」：两段的每一天都必须是当前版本、且行上的名单摘要等于现算的期望摘要，才给涨跌，否则返回空。只有首个用户注册以前、又没有汇总行的天按 0 算；首条汇总日只用于显示覆盖范围，不当成上线日，首条之前、首个用户注册之后缺的天按缺值处理。只看版本不够：标记一个旧账号后、下一轮重算前，或上一段落在近 90 天以外不再重算时，两段口径不同。付款人数从付款记录现算，但涨跌与其他数字用同一完整性条件，不完整时也为空。90 天区间的上一段是第 91–180 天，不在重算范围内，所以升级后（以及之后标记一个那么早注册的账号后）最多 90 天里 90 天区间不显示涨跌，而不是拿剔除后的本期比没剔除的上期。

漏斗与付费转化：分子（激活、付款人数）和分母（注册数）必须出自同一个快照、同一份名单。刷新漏斗时只在行的名单摘要等于本次快照的期望摘要、且行上的注册数等于本次算出的人群人数时，才写核实标记 `funnel_digest`（`<名单摘要>:<注册、激活、付款、截止时间的校验值>`）；否则记空。概况逐日核对这个标记与当前名单、行上的数字都对得上，且整段截止时间相同，才给漏斗后两步、付费转化与转化走势的那一段，否则返回空。旧任务交错写入、中途失败或第 91–180 天保留的旧注册数，都对不上标记，按缺值处理。MCP 工具说明同步写清。

### 6. 注册时自动标记，事件发送时再查

- 自动标记在 `databaseHooks.user.create.before` 里设置 `testAccount: true`，和建用户同一条 insert；判定为邮箱 `@` 之后的域名（小写）等于或是下列任一项的子域：内置 `example.com`、`example.net`、`example.org`，以 `.test`、`.example` 结尾的域名，以及配置 `admin.testEmailDomains`（`template.config.ts`，默认 `[]`）。不包含 `.invalid`：删号后的邮箱用它。
- `sign_up`：jobs 发送时读用户的标记和角色，不计入就不发。标记和建用户同一条 insert，入队又在 `bootstrapAdmin` 之后，所以测试账号和注册即成为管理员的账号第一次就不发。邮箱验证后才提升的管理员，提升前可能已发出 `sign_up`，已发出的不撤回。
- `payment_success`：发送时按付款人口径（决策 2）查标记，不计入就不发，不占投递位。
- 后台代建账号同样走 `user.create.before`，自动标记一样生效。

### 7. 已有账号补标与配置域名变化

- 迁移里把内置示例域名的已有账号标上（只依赖固定规则，不读配置）；名单变了，夜间自动重算。
- 迁移与注册时用同一条域名规范化规则（去首尾空白、转小写、去一个尾点，`normalizeEmailDomain`），用同一组邮箱对拍。
- 配置里的测试域名迁移读不到。各站升级后：用 MCP `users.search { emailDomain: "<域名>" }` 找出账号（与注册时自动标记同一规则：域名相等或是子域，不匹配姓名和只是前缀相同的域名），翻完所有页、核对每个地址，再 `users.set_test_account` 批量标记（每次最多 100 个）。`q` 是模糊搜索，会命中姓名和前缀相同的其他域名，不用来按域名找。以后改了配置域名也一样：配置只影响新注册，已有账号用同样的两步补，删掉某个域名不会自动取消已有标记。
- 已注销但没标的账号：用户列表和 MCP 都能按 ID 找到已注销账号，照常标记；标记保留在 `user` 行上。

### 8. 后台页面与动作

- 用户列表：原「封禁状态」列改名「状态」，在正常 / 已封禁旁加「测试账号」徽标（手机卡片同样）；筛选区加「测试账号：全部 / 只看测试账号 / 排除测试账号」，沿用 `DataTable` 现有的筛选控件，URL 参数 `test=only|exclude`，导出表格按同一筛选。
- 用户详情：加「测试账号」一块，放标记或移除按钮，用 `@saas/ui` 的确认对话框；管理员账号改为显示一行说明，不显示按钮。
- 写入口走 `adminAction`，动作名 `user.test_account.set`，登记 `stepUp: 'never'`（只影响统计、可逆），审计 `meta: { before, after }`，不含邮箱。ID 先统一成小写再查询、去重和比较（MCP 的 UUID 校验接受大写）。
- 加锁顺序：后台写操作包装在事务开头把操作者与本批目标放在一起按 ID 从小到大加锁（操作者共享锁，目标与「操作者也是目标」时为更新锁），handler 不另外加锁。两个管理员互相标记、同一管理员并行提交含自己的两批时不会死锁；不加重试。
- 概况页脚注明「不含测试账号和管理员」。
- 不新增页面、不改布局，免设计稿；文案已交 Neon 复审，定稿以 `apps/web/messages-admin` 为准。确认框写「近 90 天的统计会在一天内更新，更早的数据不变」：每日汇总在 UTC 03:00 跑，一轮补完，不写「今晚」。

### 9. 管理员 MCP

| 工具 | Scope | 变化 | 确认 |
|---|---|---|---|
| `users.search` | `admin:read` | 每行加 `testAccount`、`countedInMetrics`；输入加 `testAccount?: boolean` 筛选与 `emailDomain?: string`（邮箱域名相等或是子域） | — |
| `users.get` | `admin:read` | 用户加 `testAccount`、`countedInMetrics` | — |
| `users.set_test_account` | `admin:write` | 新增：`{ userIds: uuid[1..100], testAccount: boolean, dryRun? }`，返回每个账号的新旧值；任一 ID 不存在整批不写 | 直接执行（只影响统计、可逆），不走管理员确认；`dryRun` 预览 |
| `metrics.summary`、`metrics.dashboard` | `admin:read` | 返回结构不变（`paidConversion` 走势的点可为 `null`）；说明改为第 4 版口径（测试账号、管理员不计；发出积分旧规则并入；较上期与漏斗按当前名单逐日核实），删掉第 3 版自我发放的描述 | — |

`docs/admin-mcp.md` 工具表同 PR 更新。总控台只读 `metrics.dashboard` 的现有字段，结构不变，不用改。

### 10. 迁移、锁与运行环境

- 发布用的迁移器（`drizzle-kit migrate`，Workers 与自托管都是）把所有待跑迁移放进同一个事务，锁一直持有到提交；拆成两个迁移文件也不会分开提交，所以保留一个迁移 0033。
- 迁移按顺序：`SET lock_timeout = '5s'`、`SET statement_timeout = '10s'`；先改只有后台读写的 `metrics_daily`（两列扩成 `bigint` 会重写这张小表，加 `snapshot_workspaces`、`snapshot_paid_workspaces`、`funnel_digest`、`population_digest`，并用 `total_workspaces`、`paid_workspaces` 回填两列快照）与 `metrics_cohort_weekly`（加 `population_digest`）；最后才动登录要用的 `user`：加 `test_account boolean not null default false`（只改目录），按内置示例域名补标已有账号。
- 影响：从改 `user` 起到提交，`user` 持有独占锁，登录、注册、会话校验等读写都要等待；`metrics_daily` 期间概况读不到。本地实测（PostgreSQL 17，其中 1% 为示例域名）：1 万用户整段约 0.05 秒，10 万用户约 0.2–0.3 秒，期间读 `user` 最长等约 0.26 秒。任一语句等锁超过 5 秒或执行超过 10 秒，整个事务回滚（包括同批的其他迁移），可原样重跑。
- 改列类型（`integer` → `bigint`）按发版检查属于收缩：语句带 `-- template-contract` 注释，升级说明声明 `requiresDeployed: 0.18.0` 与 `breaking: true` 并写清原因；发版检查不为扩列开例外。
- 加列由 drizzle 生成，补标是追加的手写语句。本 change 单线实施，迁移随分支提交。
- Workers 与自托管都只用 PostgreSQL 的列和查询，没有运行环境差异。
- 不新增定时任务、轮询或公开页查库；摘要只在每晚已有的汇总里算，无真实用户时数据库照常缩容到零。

## Risks / Trade-offs

- [管理员按当前身份算历史，身份来回变会改历史] → 这是有意的口径；名单变化都会触发重算，审计里有角色变化记录。
- [每轮补算上限从 31 天提到 55 天] → 实测补 55 天 0.68 秒，一轮补完近 90 天；换来名单持续变动时不再有中段轮不到。
- [内容清理后必须重算的天补不回生成量] → 只在名单变了或版本旧时重写这几列，没过期的天保留原值；补不回的部分写进口径说明与升级说明的已知问题。
- [迁移期间登录要等待] → 加列与补标在同一事务，`user` 独占到提交；10 万用户实测约 0.3 秒，语句上限 10 秒，失败整体回滚可重跑，升级说明如实写。
- [所有权转让后旧付款跟着新所有者走] → 沿用现有付款人口径的已知限制，写进口径说明；最近 35 天下一轮自动纠正。
- [每月订阅收入、付费空间历史含测试账号] → 快照无法回算，只从升级日起按新口径；口径说明与升级说明写明。目前各站没有订阅，不受影响。
- [90 天区间的较上期在升级后约 90 天内不显示] → 宁可不显示也不拿不同口径相比；说明里写清。
- [`returned: false` 若被 Better Auth 某条路径漏掉] → 守卫测试覆盖注册响应、`get-session`、Cookie 缓存与 `/update-user`。
- [外部统计里已经发出的测试事件] → 不撤回；升级说明提醒外部统计里升级日以前的数据含测试。

## Migration Plan

1. 先确认已部署 0.18.0，再部署含迁移的新版本：迁移加列、扩列、补标内置示例域名。切换完成后按升级说明补查切换期间旧网页注册的示例邮箱账号。
2. 当晚每日汇总把近 90 天全部重算完。
3. 各站在后台或 MCP 标记自己人账号（固定的线上核对账号、主人小号、配置域名下的已有账号）；下一轮汇总近 90 天全部生效。
4. 核对：注册总数 = 未标记且非管理员的账号数；多站分开的数之和等于总数；订单数、积分流水条数与升级前一致。
5. 回滚：回退应用版本即可，两列留着不影响旧代码（旧代码不读它们）；旧代码会把近 35 天写回版本 3 的旧口径，再次升级后自动改回。
