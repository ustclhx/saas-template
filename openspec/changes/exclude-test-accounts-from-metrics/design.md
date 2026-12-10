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
- 标记、取消、管理员身份变化后，最晚次日的后台数字就是新口径，不漏日子。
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
- `returned: false`：不出现在 `get-session`、会话 Cookie 缓存和 KV 会话缓存里。实现时用测试核对三处；应用自己的 loader 只按字段挑选用户列，不整行回传，守卫测试检查普通用户能拿到的会话与资料接口都没有这个键。
- 删号流程不动这一列，删号后标记保留。

备选：单独一张 `user_test_account` 表。不改 Better Auth 的表，但每条统计查询都要多一次反连接，衍生站写判定也更麻烦；注册时还得在另一条语句里写，不能和建用户同一条 insert。选一列。

### 2. 「计入统计」与归属规则，只写在 `packages/db/src/metrics.ts`

**计入的用户**：`test_account = false`，且当前 `role` 不含 `admin`。已删号账号按同一规则（没标就计入，和现在一样）。

**空间的代表所有者**：个人空间 = ID 等于空间 ID 的用户（删号后成员行没了也能判定）；团队空间 = 当前最早加入的所有者（`member.created_at, id`，和现有 `netPayers`、付款事件归因同一规则）；没有所有者的空间计入。

**一笔数据归谁**：表里有操作用户（`user_id` 非空）就归这个用户；只有空间的归空间的代表所有者；付款归付款人（一次性购买 = 下单用户，订阅付款 = 代表所有者，即 `netPayers` 的 payer）。退款跟原付款走。

逐项指标（`git grep` 全部读取点后列出；`metrics.summary` 读 `readAdminMetrics`，`metrics.dashboard` 与总控台读 `readAdminDashboard`，都只读下表各列加付款人现算）：

| 指标（列） | 数据来源 | 归属判定 |
|---|---|---|
| 注册 `registrations`、用户总数 `total_users` | `user.created_at` | 用户本人 |
| 空间数 `total_workspaces` | `organization.created_at / deleted_at` | 代表所有者 |
| 付费空间 `paid_workspaces`、每月订阅收入 `mrr_by_currency` | `subscription` × `plan_price` | 代表所有者；当天快照，历史不回算 |
| 积分消耗 `credits_consumed` | `credit_ledger` type=consume | `user_id`（消耗行都有），为空时代表所有者 |
| 每日赠送 `daily_grant_count / credits` | `credit_ledger` grant, ref_type=daily | 代表所有者（个人空间即本人） |
| 发出积分 `credits_granted` | `credit_ledger` grant/adjust, delta>0 | `user_id` 为空（发放行都为空）时代表所有者 |
| 超额吸收 `overage_absorbed / by_model` | `credit_hold`（captured） | `credit_hold.user_id` |
| 文字回复 `text_completed / failed / aborted` | `ai_message` → `ai_conversation` | `ai_conversation.user_id` |
| 图片视频 `media_succeeded / failed` | `ai_task` | `ai_task.user_id` |
| 收入 `revenue_one_time / subscription` | `payment` | 付款人 |
| 退款 `refunds_one_time / subscription` | `payment_refund`、对账差额 | 原付款的付款人 |
| 付款人数 `paying_users`、概况现算的付款人数与按桶人数 | `netPayers` | 付款人本身须计入 |
| 漏斗 `cohort_activated / cohort_paid` | 注册人群 + `ai_task` / `ai_agent_turn` / `ai_message` / `netPayers` | 人群只含计入用户；激活看本人活动；付费看本人是付款人 |
| 留存 `metrics_cohort_weekly` | 注册人群 + 四类活动 | 人群只含计入用户 |
| 指标页付费转化 | `paid_workspaces / total_workspaces` | 两列都已按上面规则 |

混用情况（测试用例覆盖）：

- 测试账号建的团队里有真实成员：真实成员的生成、消耗按本人计入；团队的付款、发放、空间数按代表所有者（测试账号）不计。
- 真实用户的团队里有测试成员：测试成员的生成、消耗不计；付款、空间数计入。
- 多个所有者：只看最早加入的那位，与付款人口径一致。
- 所有权转让：代表所有者换人后，该空间历史上的付款、发放按新所有者判定（沿用现有付款人口径的已知限制）。转让本身不登记重算，最近 35 天在下一轮自然纠正，更早的不改。
- 管理员给自己个人空间发积分：代表所有者是管理员，不计——#708 的规则被完全覆盖，删掉那段审计判定与相关说明。管理员给真实用户空间发积分照常计入，管理员给自己是代表所有者的团队发积分也不计（新口径比旧规则更一致）。

**共用判定**（给衍生站用）：`@saas/db` 导出

- `metricsExcludedUsers(sql)`：postgres.js 片段 `select id from "user" where …`，每日汇总与 jobs 使用；
- `countedUser(userTable)`：Drizzle 条件，衍生站按站点分用户数时 `where(countedUser(user))`；
- `isCountedUser({ role, testAccount })`：内存判定，外部统计发送与后台显示使用。

三者的规则由同一个单元测试对拍。衍生站文档写明「统计用户一律用这三个之一」。

查询方式：每条统计查询先用 CTE 取出被排除的用户集合（管理员与测试账号，通常几十个）和由它们代表的空间集合，再 `not in` 反连接；不逐行子查询。`user` 表按主键和全表扫描即可，暂不加索引；实现时用 10 万用户、200 万流水的夹具测 90 天整段重算耗时，超过 1 秒再加部分索引 `where test_account`。

### 3. 标记、取消与管理员身份变化由数据库触发器登记重算

新表 `metrics_recompute_request (id bigint generated always as identity primary key, from_day date not null, created_at timestamptz default now())`。`user` 表上 `after update of test_account, role` 的行级触发器，在新旧值的「是否计入」结果不同时插入一行：`from_day = least(用户注册日, 该用户当前为所有者的空间中最早的创建日)`（UTC 日；后者覆盖「接手了更早建的团队」的情况）。

为什么用触发器：改角色有一条路是直接改库，应用层钩子拦不到；触发器让后台按钮、MCP、管理员自动提升、手工 SQL、迁移补标都走同一条登记路径，不会漏。登记只是插一行，不在标记的事务里做任何统计。

管理员身份按「当前身份」算整段历史：升为管理员后，他注册以来的数据全部不计；取消管理员后全部恢复计入。两种变化都登记重算。新注册时自动提升（`user.create.after` 里的 `bootstrapAdmin`）同样会登记一行，从当天开始，落在每晚本来就重算的 35 天里，不增加成本。

### 4. 夜间任务消费登记、扩大可重算列

- **可重算列**：除每月订阅收入 `mrr_by_currency`、付费空间 `paid_workspaces`（无法回溯的快照）和 `data_through`、`computed_at` 外，全部列都改为可重算。这样旧日期的注册数、用户总数、空间数、积分消耗、每日赠送、超额吸收、文字回复也随重算更新（现在不会）。
- **消费登记**：每轮在现有「近 35 天整段重算」的同一个可重复读事务里，锁表后读出全部登记行（记下读到的 ID），取最早的 `from_day`，截到最多往前 90 天：重算区间 = `[min(登记最早日, 汇总日−34), 汇总日]`，区间不超过 90 天。算完写回后，按读到的 ID 删除这些登记行，同一事务提交。
- **连续多次标记**：登记行逐条追加，取最早一天；同一晚只重算一次。
- **任务中途失败**：整段在一个事务里，失败回滚，登记行还在，下一轮照样处理；不会出现「登记删了、数字没改」。
- **任务运行中又有新标记**：新登记行在本轮快照之后提交，不在读到的 ID 里，不会被删，下一轮处理；本轮算的数也不含这次标记，不会错。按 ID 删除，不会与并发插入冲突。
- **滚动部署时旧版本任务写回**：旧代码不认识登记表，不会删登记；它把近 35 天写成版本 3 的旧口径，下一轮新代码的 35 天整段重算和「版本低于 4 的行」补算会再改回来（与 #708 同一机制）。
- **每轮上限**（`docs/bulk-jobs.md`）：这个任务只写自己的汇总表和登记表，仍按「只写入自身状态」声明 `{ kind: 'none' }`，在 `apps/jobs/src/bulk-job-registry.ts` 的说明里写明：每轮重算最多 90 天、消费本轮读到的全部登记行；版本补算仍每轮最多 31 天、最早优先。登记行数没有上限的风险：每次标记一行，批量标记由 MCP 每次最多 100 个账号控制，删除按主键。
- 漏斗（近 180 个注册日）与留存（近 12 个注册周）本来每晚整段重算，加上人群过滤即可，不需登记。

### 5. 指标版本 4 与较上期

`METRICS_VERSION = 4`。升级后旧行由版本补算按新口径重写（每轮 31 天）；迁移同时插入一行近 90 天的登记，第一晚就把 90 天全部重算完。

概况「较上期」：两段都必须是版本 4 的行才给涨跌（现在收入要求版本 ≥2，其余只要求有行）。90 天区间的上一段是第 91–180 天，不在重算范围内，所以升级后最多 90 天里 90 天区间不显示涨跌，而不是拿剔除后的本期比没剔除的上期。MCP 工具说明同步写清。

### 6. 注册时自动标记，事件发送时再查

- 自动标记在 `databaseHooks.user.create.before` 里设置 `testAccount: true`，和建用户同一条 insert；判定为邮箱 `@` 之后的域名（小写）等于或是下列任一项的子域：内置 `example.com`、`example.net`、`example.org`，以 `.test`、`.example` 结尾的域名，以及配置 `admin.testEmailDomains`（`template.config.ts`，默认 `[]`）。不包含 `.invalid`：删号后的邮箱用它。
- `sign_up`：jobs 发送时读用户的标记和角色，不计入就不发。标记和建用户同一条 insert，入队又在 `bootstrapAdmin` 之后，所以测试账号和注册即成为管理员的账号第一次就不发。邮箱验证后才提升的管理员，提升前可能已发出 `sign_up`，已发出的不撤回。
- `payment_success`：发送时按付款人口径（决策 2）查标记，不计入就不发，不占投递位。
- 后台代建账号同样走 `user.create.before`，自动标记一样生效。

### 7. 已有账号补标与配置域名变化

- 迁移里把内置示例域名的已有账号标上（只依赖固定规则，不读配置），并因触发器自动登记重算。
- 配置里的测试域名迁移读不到。各站升级后：用 MCP `users.search { q: "@<域名>" }` 找出账号，再 `users.set_test_account` 批量标记（每次最多 100 个）。以后改了配置域名也一样：配置只影响新注册，已有账号用同样的两步补，删掉某个域名不会自动取消已有标记。
- 已注销但没标的账号：用户列表和 MCP 都能按 ID 找到已注销账号，照常标记；标记保留在 `user` 行上。

### 8. 后台页面与动作

- 用户列表：在现有「状态」列里加「测试」徽标；筛选区加一项「测试账号：全部 / 只看测试账号 / 排除测试账号」，沿用 `DataTable` 现有的筛选控件，URL 参数 `test=only|exclude`。
- 用户详情：按钮区加「标为测试账号 / 取消测试标记」，沿用封禁按钮所用的确认对话框组件；管理员账号显示一行「管理员不计入统计」，不显示按钮。
- 写入口走 `adminAction`，动作名 `user.test_account.set`，登记 `stepUp: 'never'`（只影响统计、可逆），审计 `meta: { before, after }`，不含邮箱。
- 不新增页面、不改布局，免设计稿；文案实现时交 Neon 复审。初稿：

| 位置 | 中文 | English |
|---|---|---|
| 徽标 | 测试 | Test |
| 筛选名 | 测试账号 | Test accounts |
| 筛选项 | 全部 / 只看测试账号 / 排除测试账号 | All / Only test accounts / Hide test accounts |
| 按钮 | 标为测试账号 / 取消测试标记 | Mark as test account / Unmark test account |
| 确认（标记） | 这个账号从注册当天起不再计入后台统计，数字今晚更新。登录、积分和付款都不受影响。 | This account will be left out of admin stats from its sign-up date. Numbers update tonight. Sign-in, credits and payments are not affected. |
| 确认（取消） | 这个账号从注册当天起重新计入后台统计，数字今晚更新。 | This account will be counted in admin stats again from its sign-up date. Numbers update tonight. |
| 管理员说明 | 管理员不计入统计 | Admins are not counted in stats |

### 9. 管理员 MCP

| 工具 | Scope | 变化 | 确认 |
|---|---|---|---|
| `users.search` | `admin:read` | 每行加 `testAccount`、`countedInMetrics`；输入加 `testAccount?: boolean` 筛选 | — |
| `users.get` | `admin:read` | 用户加 `testAccount`、`countedInMetrics` | — |
| `users.set_test_account` | `admin:write` | 新增：`{ userIds: uuid[1..100], testAccount: boolean, dryRun? }`，返回每个账号的新旧值；任一 ID 不存在整批不写 | 直接执行（只影响统计、可逆），不走管理员确认；`dryRun` 预览 |
| `metrics.summary`、`metrics.dashboard` | `admin:read` | 返回结构不变；说明改为第 4 版口径（测试账号、管理员不计；发出积分旧规则并入），删掉第 3 版自我发放的描述 | — |

`docs/admin-mcp.md` 工具表同 PR 更新。总控台只读 `metrics.dashboard` 的现有字段，结构不变，不用改。

### 10. 迁移、锁与运行环境

- 迁移：`SET lock_timeout = '5s'`；`alter table "user" add column test_account boolean not null default false`（常量默认值，PostgreSQL 11 起只改目录，持有 ACCESS EXCLUSIVE 的时间很短）；建登记表、触发器函数与触发器；按内置域名 `update` 已有账号；插入一行 `from_day = 当天 − 89` 的登记。迁移含触发器，是手写 SQL：本 change 单线实施，迁移随分支提交；若改为并行实施，按 docs/09 §3 由协调者在 main 上生成并补手写部分。
- Workers 与自托管都只用 PostgreSQL 的列、表和触发器，没有运行环境差异。
- 不新增定时任务、轮询或公开页查库；登记表只在每晚已有的汇总里读一次，无真实用户时数据库照常缩容到零。

## Risks / Trade-offs

- [管理员按当前身份算历史，身份来回变会改历史] → 这是有意的口径；变化都会登记重算，审计里有角色变化记录。
- [所有权转让后旧付款跟着新所有者走] → 沿用现有付款人口径的已知限制，写进口径说明；最近 35 天下一轮自动纠正。
- [每月订阅收入、付费空间历史含测试账号] → 快照无法回算，只从升级日起按新口径；口径说明与升级说明写明。目前各站没有订阅，不受影响。
- [90 天区间的较上期在升级后约 90 天内不显示] → 宁可不显示也不拿不同口径相比；说明里写清。
- [`returned: false` 若被 Better Auth 某条路径漏掉] → 守卫测试覆盖 `get-session`、Cookie 缓存、KV 缓存与 `/update-user`。
- [外部统计里已经发出的测试事件] → 不撤回；升级说明提醒外部统计里升级日以前的数据含测试。

## Migration Plan

1. 部署含迁移的新版本：迁移加列、建登记表与触发器、补标内置示例域名、登记近 90 天重算。
2. 当晚每日汇总按版本 4 重算近 90 天；次日后台数字即新口径。
3. 各站在后台或 MCP 标记自己人账号（固定的线上核对账号、主人小号、配置域名下的已有账号）；每次标记当晚生效。
4. 核对：注册总数 = 未标记且非管理员的账号数；多站分开的数之和等于总数；订单数、积分流水条数与升级前一致。
5. 回滚：回退应用版本即可，列、表、触发器留着不影响旧代码（旧代码不读它们）；旧代码会把近 35 天写回版本 3 的旧口径，再次升级后自动改回。
