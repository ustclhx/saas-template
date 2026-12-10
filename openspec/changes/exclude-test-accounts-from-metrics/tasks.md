# Tasks

前提：先实现并开合并请求，模板 0.18.0（含 #708，指标版本 3）发布后才合并。

## 1. 标记字段与共用判定

- [x] 1.1 `packages/db/src/schema/auth.ts` 加 `testAccount`（`test_account boolean not null default false`），`metrics_daily` 加 `populationDigest`（`population_digest text`）；迁移 `lock_timeout`、加两列、按内置示例域名补标已有账号。验证：迁移在测试库上执行通过，补标语句只命中内置示例域名
- [x] 1.2 `packages/db/src/metrics.ts` 导出 `populationCtes(sql)`、`countedUser(userTable)`、`isCountedUser({ role, testAccount })` 与代表所有者、付款人片段；`netPayers` 只返回计入的付款人。验证：单元测试三种判定对同一组账号（普通、标记、管理员、逗号角色列表、已注销）结果一致；`countPayingUsers` 集成测试含测试付款人
- [x] 1.3 `packages/config` 加 `admin.testEmailDomains`（默认 `[]`，域名格式校验）与内置示例域名规则（不含 `.invalid`）；`template.config.ts` 与配置文档同步。验证：单元测试子域命中、大小写、`deleted+x@invalid` 不命中、本地部分含 test 不命中
- [x] 1.4 `packages/auth`：`user.additionalFields` 声明 `testAccount`（`input: false`、`returned: false`）；`user.create.before` 按 1.3 的规则设置标记（后台代建同样生效）。验证：集成测试注册示例邮箱被标记；请求体带 `testAccount: true` 不生效；`/update-user` 改不了；注册响应、`get-session` 响应、Cookie 缓存都没有这个键；删号后标记保留

## 2. 每日汇总

- [x] 2.1 `METRICS_VERSION` 升到 4；每日汇总全部查询（注册、用户总数、空间数、快照、积分消耗、每日赠送、超额、文字、媒体、收入、退款、付款人数、发出积分、漏斗、留存）按 design 决策 2 的表加归属过滤；删掉 #708 的自我发放审计判定与注释。验证：`apps/jobs/test/metrics-daily*.test.ts` 加混合用例（测试账号的团队有真实成员、真实团队有测试成员、多个所有者、管理员给自己与给他人发积分、已注销标记账号），原自我发放用例改为由管理员规则覆盖仍通过
- [x] 2.2 可重算列扩到除 `mrr_by_currency`、`paid_workspaces`、`data_through`、`computed_at` 外的全部列（整段重算、补算、补缺行三条路径一致）。验证：测试旧日期的注册数、用户总数、积分消耗在重算后更新，快照列不变
- [x] 2.3 每天的期望摘要（当天结束前注册、当前不计入的账号 ID 排序后取 md5）与指标同一快照计算并写入 `population_digest`；补算候选改为「版本低于 4 或摘要不同」，最早优先、每轮 55 天（35 天以前的全部剩余天）。验证：测试标记旧账号后一轮补完；直接 SQL 改角色同样触发；新示例账号注册不让注册日以前的行过期；中途抛错后下一轮仍重算；旧版本写回的行下一轮被改回
- [x] 2.4 `apps/jobs/src/bulk-job-registry.ts` 的 metrics-daily 说明补上补算对象含「不计入名单变化的天」，上限每轮 55 天。验证：`bulk-jobs.guard.unit.test.ts` 通过
- [x] 2.5 用 10 万用户、200 万流水夹具测 90 天整段重算耗时并记入证据库；超过 1 秒再加部分索引。验证：耗时记录链接写进 PR 说明

## 3. 后台读取与页面

- [x] 3.1 `dashboard.server.ts` 的较上期改为两段都须版本 4 才给涨跌；`metrics.ts` 无需改读取，确认付费转化随列更新。验证：`apps/web/test/admin-dashboard.test.ts` 加版本 3 行使涨跌为 null 的用例
- [x] 3.2 `actions.registry.ts` 登记 `user.test_account.set`（`stepUp: 'never'`）；`users.ts` 列表与详情返回 `testAccount`、`countedInMetrics`，列表支持 `test=only|exclude`；`users.functions.ts` 加经 `adminAction` 的标记入口，审计前后值。验证：`apps/web/test/admin-users.test.ts` 覆盖标记、取消、审计、筛选、已注销账号、非管理员调用被拒
- [x] 3.3 用户列表「状态」列加「测试账号」徽标与筛选项，详情页加标记按钮与确认框，管理员显示「管理员不计入统计」；只用 `@saas/ui` 现有组件；中英文案按 design 决策 8 写入 `messages-admin`，交 Neon 复审并在 PR 说明记录。验证：组件测试用 `m.<键>()`；端到端用 `adminMessage('<键>')` 补用户页标记流程（随常规 CI 跑）

## 4. 管理员 MCP

- [x] 4.1 `users.search` 加 `testAccount` 筛选与返回字段，`users.get` 加返回字段；新增 `users.set_test_account`（`admin:write`，1–100 个 ID，`dryRun`，任一不存在整批不写，逐个审计，直接执行）；`metrics.summary`、`metrics.dashboard` 说明改为第 4 版口径并删掉第 3 版自我发放描述。验证：`apps/web/test/admin-mcp-business.test.ts` 覆盖筛选、批量、dryRun、不存在 ID、只读令牌被拒
- [x] 4.2 `docs/admin-mcp.md` 工具表同步上述三个工具与两条指标说明。验证：`git grep` 不再有「给自己个人空间」的现行说明

## 5. 外部统计

- [x] 5.1 `apps/jobs/src/notifications/analytics.ts`：`sign_up` 按注册账号、`payment_success` 按付款人用 `isCountedUser` 判定，不计入时在占投递位之前返回。验证：`apps/jobs/test/server-analytics.test.ts` 覆盖示例邮箱注册、注册即成管理员、测试账号付款、团队付款人是测试账号，均不发送且不写 `analytics_delivery`

## 6. 文档与升级说明

- [x] 6.1 指标口径说明（后台概况与指标的文档、`docs/analytics.md` 服务端事件一节）写入「谁计入、数据归谁、快照不回算、所有权转让限制、90 天较上期」；衍生站说明写明统计用户一律用共用判定。验证：`git grep` 按旧说法（「自我发放」「给自己个人空间」「第 3 版」）检查无残留现行描述
- [x] 6.2 升级说明草稿 `docs/upgrades/exclude-test-accounts-draft.md`：迁移做什么、当晚重算、各站要标的账号与配置域名补标两步、外部统计历史不撤回、订阅快照不回算、核对方法（三条验收），并写明取代 #708 的单独规则（`exclude-self-grants-draft.md` 随 0.18.0 发布，不改）。验证：草稿按 `docs/upgrades/_template.md` 结构

## 7. 验收

- [x] 7.1 集成测试对应三条验收：标记后用户总数 = 未标记且非管理员账号数，按 `signup_host` 用共用判定分站计数之和等于总数；取消标记后下一轮汇总数字恢复；标记前后订单、退款、积分流水条数不变。验证：`pnpm test` 通过
- [x] 7.2 `pnpm check`、`pnpm typecheck`、`pnpm check:deps`、`pnpm test` 全部通过，PR 说明列出结果与未完成的线上验收（各站标记与核对由同步后执行）

## 8. 审查第一轮（#711）

- [x] 8.1 较上期逐日核对版本与名单摘要；漏斗刷新写核实标记 `funnel_digest`，概况核对分子分母同一快照、同一名单，转化走势逐段核实。验证：`admin-dashboard.test.ts` 名单变了未重算、核实后数字被改两个用例
- [x] 8.2 `metrics_daily.snapshot_workspaces`：付费空间快照时的空间数，迁移用 `total_workspaces` 回填，指标页付费转化用它当分母。验证：`metrics-population.test.ts` 标记后快照空间数与付费空间数不变
- [x] 8.3 `workspaceOwner` 一处定义代表所有者，付款人、剔除条件、外部统计归因共用。验证：注销用户个人空间订阅仍计付款人；`server-analytics.test.ts` 个人空间无成员行、团队同时加入的多个所有者
- [x] 8.4 积分消耗、超额扩成 `bigint`，聚合不转 `int`。验证：一天合计超过 32 位照常写入、不拖累其他日子
- [x] 8.5 文字回复、媒体、超额只在过期时重写；漏斗激活与留存名单不变时只增不减。验证：内容清理后没过期的天保留、过期的天补不回
- [x] 8.6 迁移保留一个，`statement_timeout` 10 秒，域名按运行时规则规范化。验证：1 万、10 万用户实测持锁时间；迁移补标条件与 `isTestAccountEmail` 对拍
- [x] 8.7 `users.search` 加 `emailDomain`；升级说明、`docs/admin-mcp.md`、口径说明改用它。验证：`admin-users.test.ts` 相等或子域、不含前缀相同的域名与姓名
- [x] 8.8 每轮补算上限 55 天。验证：名单连续几晚都在变、汇总日逐日向前时每轮全部补完；10 万用户补 55 天实测 0.68 秒
- [x] 8.9 角色按 JavaScript `trim` 的空白字符归一；UUID 统一小写；后台写操作按 ID 统一加锁顺序。验证：三路对拍含制表符角色；大写 UUID 预览与写入；同一管理员并行提交含自己的批次不死锁

## 9. 审查第二轮（#711）

- [x] 9.1 较上期与漏斗核验从首个用户注册日起每天要有行，首条汇总日只用于显示；付款人数涨跌用同一完整性条件，MCP 说明与口径文档同步。验证：`admin-dashboard.test.ts` 首条汇总以前缺天、付款人数涨跌两个用例
- [x] 9.2 去掉激活「只增不减」：近 35 天及过期补算的注册日按现有数据重算覆盖；留存名单与人数不变时不动。验证：`metrics-population.test.ts` 近 35 天激活覆盖、内容清理用例
- [x] 9.3 `snapshot_paid_workspaces` 与 `snapshot_workspaces` 同一次快照写入，迁移回填；不相等时付费转化为空。验证：`admin-audit-metrics.test.ts` 快照用例
- [x] 9.4 撤掉发版检查的扩列例外，扩列按收缩处理，升级说明标 `breaking: true`、`requiresDeployed: 0.18.0`。验证：`node --test scripts/template-release.test.mjs`、`template-release lint-migrations`
- [x] 9.5 积分类聚合按 `bigint` 精确求和，不经双精度；口径文档写明数值范围。验证：`exactJson` 超过 2^53 往返用例
- [x] 9.6 升级核验 SQL 用转义写空白字符、空站点不生成日期；升级说明加切换完成后的补查步骤。验证：核验 SQL 与程序的不计入名单对拍

## 10. 审查第三轮（#711）

- [x] 10.1 激活只在近 35 天与近 90 天内过期补算的注册日覆盖，其余保留历史值。验证：「近 90 天以前」用例断言标记唯一激活者后激活不变
- [x] 10.2 升级说明补查时段分开写：首次部署为迁移补标结束到最后一个旧网页退出，回滚为旧网页恢复服务到再次全部切到新网页，都按创建时间筛选再核对地址
- [x] 10.3 核验 SQL 放到 `packages/db/sql/metrics-population-check.sql`，测试读它；升级说明保留可复制的一份，`scripts/check-upgrade-sql.mjs`（`pnpm check`）按首行标识核对两份逐字一致，草稿改名不影响
