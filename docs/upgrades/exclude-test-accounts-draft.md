---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。 -->

## 概要

后台统计不再算自己人：标为测试账号的账号和管理员账号，不计入后台概况、`metrics.summary`、`metrics.dashboard` 的任何数字（注册、用户总数、空间数、付费、收入、退款、积分、生成、漏斗、留存），也不再触发服务端 `sign_up`、`payment_success` 统计事件。订单、退款、积分流水、用户列表与对账不变。

- 以示例邮箱（`example.com`、`example.net`、`example.org` 及子域，`.test`、`.example` 结尾）注册的账号自动标为测试账号，已有的由迁移补标。
- 用户列表显示并可筛选测试账号；用户详情可标记或取消；MCP 新增 `users.set_test_account`，`users.search` 与 `users.get` 返回 `testAccount`、`countedInMetrics`。
- 标记、取消或管理员身份变化后，每日汇总自动重算近 90 天，两轮内补完。重算同时更新以往各天的注册数、用户总数、空间数、积分消耗等原来不会更新的列。
- 上一版「积分发出不计管理员给自己个人空间的发放」的单独规则被「管理员一律不计」取代：管理员个人空间与管理员拥有的团队空间收到的发放都不计。

口径全文见 `docs/analytics.md`「后台统计口径」。

## 必须执行的动作

无

## 配置变更

`template.config.ts` 新增可选项 `admin.testEmailDomains`（默认 `[]`）：列出自己用来测试的邮箱域名，之后以这些域名及其子域注册的账号自动标为测试账号。只影响新注册，已有账号按「部署顺序」第 2 步补标。

## 数据库变更

### 0033_exclude_test_accounts

- 类别：扩展
- 兼容上一版本代码：是
- 锁表与耗时：`user` 与 `metrics_daily` 各加一列，只改表定义，需短暂的独占锁（等锁最多 5 秒，超时则迁移失败、可重跑）；补标示例邮箱账号扫描一次 `user` 表，单条语句最多 30 秒，只锁命中的行。
- 回滚：只回退代码，两列保留不影响旧代码。

`user.test_account` 为测试账号标记；`metrics_daily.population_digest` 记录算这一行时的不计入名单。

## 部署顺序

1. 照常部署，迁移随发布执行。
2. 标记自己人的账号：固定的线上核对账号、自己的小号，以及测试域名下的已有账号。后台用户页逐个标，或用 MCP 先 `users.search { q: "@<域名>" }`，再 `users.set_test_account`（每次最多 100 个，可先 `dryRun`）。管理员不用标。
3. 等两轮每日汇总（UTC 03:00）：第一轮更新近 35 天，第二轮补完近 90 天。

自己写了统计用户查询的衍生项目（例如按站点分用户数），改用 `@saas/db` 的 `countedUser()`，否则各站之和对不上用户总数。

## 验证

1. 用户总数：两轮汇总之后，后台的用户总数（最新汇总行的 `total_users`）等于汇总日结束前注册、未标记且不是管理员的账号数；多站分开统计时各站之和等于总数。
2. 取消一个账号的标记，下一轮汇总后注册数与用户总数恢复计入它。
3. 标记前后，订单、退款与积分流水的条数和金额不变。
4. 近 90 个汇总日都已按新口径算过，`recomputed` 应等于 `total`：

   ```sql
   with latest as (select max(day) as d from metrics_daily)
   select count(*) filter (where metrics_version >= 4 and population_digest is not null) as recomputed, count(*) as total
   from metrics_daily, latest where day between latest.d - 89 and latest.d;
   ```

## 回滚

只回退代码。回退后旧任务会把近 35 天按旧口径写回；再次升级后这些行会被重新算过。

## 已知问题

- 每月订阅收入与付费空间数是每天的快照，升级前的历史仍含测试账号。
- 90 天区间的新注册、收入、付费转化、积分用掉在升级后约 90 天内不显示较上期：上一段的旧数据不重算，不拿不同口径相比。
- 已经发到外部统计的测试事件不撤回，升级日以前的外部统计仍含测试。
- 空间转让后，转让前的付款与发放按新所有者统计；转让不触发重算，只有近 35 天自动跟着改。
