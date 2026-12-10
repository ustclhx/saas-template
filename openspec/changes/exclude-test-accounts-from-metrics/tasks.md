# Tasks

前提：模板 0.18.0 已发布（含 #708，指标版本 3）后再开始实施。

## 1. 标记字段、登记表与共用判定

- [ ] 1.1 `packages/db/src/schema/auth.ts` 加 `testAccount`（`test_account boolean not null default false`）；`packages/db/src/schema/metrics.ts` 加 `metricsRecomputeRequest` 表；手写迁移：`lock_timeout`、加列、建表、触发器函数与 `after update of test_account, role` 行级触发器（只在「是否计入」变化时插入，`from_day` 取注册日与其所有空间最早创建日的较早者）、按内置示例域名补标已有账号、插入一行近 90 天登记。验证：集成测试改角色、改标记、改其他列分别检查登记行；迁移在空库与已有数据的库上各跑一次
- [ ] 1.2 `packages/db/src/metrics.ts` 导出 `metricsExcludedUsers(sql)`、`countedUser(userTable)`、`isCountedUser({ role, testAccount })` 与代表所有者、付款人片段；`netPayers` 只返回计入的付款人。验证：单元测试三种判定对同一组账号（普通、标记、管理员、逗号角色列表、已注销）结果一致；`countPayingUsers` 集成测试含测试付款人
- [ ] 1.3 `packages/config` 加 `admin.testEmailDomains`（默认 `[]`，域名格式校验）与内置示例域名规则（不含 `.invalid`）；`template.config.ts` 与配置文档同步。验证：单元测试子域命中、大小写、`deleted+x@invalid` 不命中、本地部分含 test 不命中
- [ ] 1.4 `packages/auth`：`user.additionalFields` 声明 `testAccount`（`input: false`、`returned: false`）；`user.create.before` 按 1.3 的规则设置标记（后台代建同样生效）。验证：集成测试注册示例邮箱被标记；请求体带 `testAccount: true` 不生效；`/update-user` 改不了；`get-session` 响应、Cookie 缓存、KV 会话缓存都没有这个键；删号后标记保留

## 2. 每日汇总

- [ ] 2.1 `METRICS_VERSION` 升到 4；每日汇总全部查询（注册、用户总数、空间数、快照、积分消耗、每日赠送、超额、文字、媒体、收入、退款、付款人数、发出积分、漏斗、留存）按 design 决策 2 的表加归属过滤；删掉 #708 的自我发放审计判定与注释。验证：`apps/jobs/test/metrics-daily*.test.ts` 加混合用例（测试账号的团队有真实成员、真实团队有测试成员、多个所有者、管理员给自己与给他人发积分、已注销标记账号），原自我发放用例改为由管理员规则覆盖仍通过
- [ ] 2.2 可重算列扩到除 `mrr_by_currency`、`paid_workspaces`、`data_through`、`computed_at` 外的全部列（整段重算、补算、补缺行三条路径一致）。验证：测试旧日期的注册数、用户总数、积分消耗在重算后更新，快照列不变
- [ ] 2.3 每轮在近 35 天整段重算的同一事务里读登记、把区间扩到最早登记日（最多 90 天）、按读到的 ID 删除登记。验证：测试一晚多次标记取最早日；中途抛错后登记仍在、下一轮重算；运行中插入的新登记不被删；旧版本写回版本 3 的行下一轮被改回
- [ ] 2.4 `apps/jobs/src/bulk-job-registry.ts` 的 metrics-daily 说明写明每轮最多重算 90 天、消费本轮读到的登记、补算仍每轮 31 天。验证：`bulk-jobs.guard.unit.test.ts` 通过
- [ ] 2.5 用 10 万用户、200 万流水夹具测 90 天整段重算耗时并记入证据库；超过 1 秒再加部分索引。验证：耗时记录链接写进 PR 说明

## 3. 后台读取与页面

- [ ] 3.1 `dashboard.server.ts` 的较上期改为两段都须版本 4 才给涨跌；`metrics.ts` 无需改读取，确认付费转化随列更新。验证：`apps/web/test/admin-dashboard.test.ts` 加版本 3 行使涨跌为 null 的用例
- [ ] 3.2 `actions.registry.ts` 登记 `user.test_account.set`（`stepUp: 'never'`）；`users.ts` 列表与详情返回 `testAccount`、`countedInMetrics`，列表支持 `test=only|exclude`；`users.functions.ts` 加经 `adminAction` 的标记入口，审计前后值。验证：`apps/web/test/admin-users.test.ts` 覆盖标记、取消、审计、筛选、已注销账号、非管理员调用被拒
- [ ] 3.3 用户列表「状态」列加「测试」徽标与筛选项，详情页加标记按钮与确认框，管理员显示「管理员不计入统计」；只用 `@saas/ui` 现有组件；中英文案按 design 决策 8 写入 `messages-admin`，交 Neon 复审并在 PR 说明记录。验证：组件测试用 `m.<键>()`；端到端用 `adminMessage('<键>')` 补用户页标记流程（随常规 CI 跑）

## 4. 管理员 MCP

- [ ] 4.1 `users.search` 加 `testAccount` 筛选与返回字段，`users.get` 加返回字段；新增 `users.set_test_account`（`admin:write`，1–100 个 ID，`dryRun`，任一不存在整批不写，逐个审计，直接执行）；`metrics.summary`、`metrics.dashboard` 说明改为第 4 版口径并删掉第 3 版自我发放描述。验证：`apps/web/test/admin-mcp-business.test.ts` 覆盖筛选、批量、dryRun、不存在 ID、只读令牌被拒
- [ ] 4.2 `docs/admin-mcp.md` 工具表同步上述三个工具与两条指标说明。验证：`git grep` 不再有「给自己个人空间」的现行说明

## 5. 外部统计

- [ ] 5.1 `apps/jobs/src/notifications/analytics.ts`：`sign_up` 按注册账号、`payment_success` 按付款人用 `isCountedUser` 判定，不计入时在占投递位之前返回。验证：`apps/jobs/test/server-analytics.test.ts` 覆盖示例邮箱注册、注册即成管理员、测试账号付款、团队付款人是测试账号，均不发送且不写 `analytics_delivery`

## 6. 文档与升级说明

- [ ] 6.1 指标口径说明（后台概况与指标的文档、`docs/analytics.md` 服务端事件一节）写入「谁计入、数据归谁、快照不回算、所有权转让限制、90 天较上期」；衍生站说明写明统计用户一律用共用判定。验证：`git grep` 按旧说法（「自我发放」「给自己个人空间」「第 3 版」）检查无残留现行描述
- [ ] 6.2 升级说明草稿 `docs/upgrades/exclude-test-accounts-draft.md`：迁移做什么、当晚重算、各站要标的账号与配置域名补标两步、外部统计历史不撤回、订阅快照不回算、核对方法（三条验收）；`exclude-self-grants-draft.md` 注明其规则已被本次替换。验证：草稿按 `docs/upgrades/_template.md` 结构

## 7. 验收

- [ ] 7.1 集成测试对应三条验收：标记后用户总数 = 未标记且非管理员账号数，按 `signup_host` 用共用判定分站计数之和等于总数；取消标记后下一轮汇总数字恢复；标记前后订单、退款、积分流水条数不变。验证：`pnpm test` 通过
- [ ] 7.2 `pnpm check`、`pnpm typecheck`、`pnpm check:deps`、`pnpm test` 全部通过，PR 说明列出结果与未完成的线上验收（各站标记与核对由同步后执行）
