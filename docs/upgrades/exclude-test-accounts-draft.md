---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: true
requiresDeployed: 0.18.0
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。 -->

## 概要

后台统计不再算自己人：标为测试账号的账号和管理员账号，不计入后台概况、`metrics.summary`、`metrics.dashboard` 的任何数字（注册、用户总数、空间数、付费、收入、退款、积分、生成、漏斗、留存），也不再触发服务端 `sign_up`、`payment_success` 统计事件。订单、退款、积分流水、用户列表与对账不变。

- 以示例邮箱（`example.com`、`example.net`、`example.org` 及子域，`.test`、`.example` 结尾）注册的账号自动标为测试账号，已有的由迁移补标。
- 用户列表显示并可筛选测试账号；用户详情可标记或取消；MCP 新增 `users.set_test_account`，`users.search` 与 `users.get` 返回 `testAccount`、`countedInMetrics`，`users.search` 新增 `emailDomain` 按邮箱域名（相等或子域）找账号。
- 标记、取消或管理员身份变化后，下一轮每日汇总（UTC 03:00）一次重算完近 90 天。重算同时更新以往各天的注册数、用户总数、空间数、积分消耗等原来不会更新的列；文字回复、生成次数与超额只在那一天的名单变了时重写，内容清理不会抹掉以往的数字。
- 概况「较上期」（含付款人数）、漏斗和付费转化只在首个用户注册以来每天都有汇总、并按现在的名单核实过时显示，缺天或名单刚变、还没重算时显示「—」。
- 指标页的付费转化改用同一天快照里的空间数当分母，不会再超过 100%；付费空间数被旧版本任务覆写过的那天，付费转化显示为空。
- **不兼容（breaking）**：迁移把 `metrics_daily` 的积分消耗、超额两列从 `integer` 改成 `bigint`。改列类型按模板规则算收缩迁移，所以本版标为不兼容，须先部署 0.18.0。旧版本代码读写这两列实测照常，回滚只回退代码即可。
- 上一版「积分发出不计管理员给自己个人空间的发放」的单独规则被「管理员一律不计」取代：管理员个人空间与管理员拥有的团队空间收到的发放都不计。

口径全文见 `docs/analytics.md`「后台统计口径」。

## 必须执行的动作

无

## 配置变更

`template.config.ts` 新增可选项 `admin.testEmailDomains`（默认 `[]`）：列出自己用来测试的邮箱域名，之后以这些域名及其子域注册的账号自动标为测试账号。只影响新注册，已有账号按「部署顺序」第 2 步补标。

## 数据库变更

### 0033_exclude_test_accounts

- 类别：收缩
- 兼容上一版本代码：是
- 锁表与耗时：迁移器把这次所有待跑的迁移放在同一个事务里，锁一直持有到提交。先改 `metrics_daily`（两列扩成 `bigint` 会重写这张小表）和 `metrics_cohort_weekly`，最后给 `user` 加列并补标示例邮箱账号；从改 `user` 起到提交，**期间登录、注册和会话校验会等待**，后台概况也读不到。本地实测：1 万用户整段约 0.05 秒，10 万用户约 0.3 秒。任一语句等锁超过 5 秒或执行超过 10 秒，整个事务回滚（同批的其他迁移也一起回滚），数据库保持升级前的样子，可原样重跑。用户很多的站，选访问少的时段部署。
- 回滚：只回退代码，新列与加宽的列保留，旧代码照常读写：新列可空或带默认值，旧代码不读也不写；积分消耗、超额两列扩成 `bigint` 后，旧代码读出时照样转成数字，写入的值本来就在 32 位以内。

`user.test_account` 为测试账号标记；`metrics_daily.population_digest`、`metrics_cohort_weekly.population_digest` 记录算这一行时的不计入名单；`metrics_daily.funnel_digest` 记录漏斗按哪份名单核实过；`metrics_daily.snapshot_workspaces`、`snapshot_paid_workspaces` 记录同一次快照的空间数与付费空间数，迁移时用原来的 `total_workspaces`、`paid_workspaces` 填上；两列只由新任务在快照时一起写，旧版本任务覆写 `paid_workspaces` 后两者对不上，那天的付费转化为空。

迁移改列类型（`integer` → `bigint`）按模板规则属于收缩，语句带 `-- template-contract` 注释，本版声明 `requiresDeployed: 0.18.0`、`breaking: true`。

## 部署顺序

1. 确认已部署 0.18.0（更早的版本先升到 0.18.0），再照常部署，迁移随发布执行。迁移只把两列整数加宽，0.18.0 的代码在部署切换期间读写照常。
2. 标记自己人的账号：固定的线上核对账号、自己的小号，以及测试域名下的已有账号。后台用户页逐个标，或用 MCP 先 `users.search { emailDomain: "<域名>" }`（域名相等或是子域，不带 `@`），按 `offset` 翻完所有页，逐个核对返回的邮箱地址确实是自己人，再 `users.set_test_account`（每次最多 100 个，可先 `dryRun`；预览只显示新旧标记，不能替你发现名单选错）。不要用 `q` 按域名找：它是模糊搜索，会命中姓名里的文字和前缀相同的别人的域名。管理员不用标。
3. 新网页全部切换完成后，补查切换期间旧网页注册的示例邮箱账号（旧网页不会自动标记）。先记下补查时段：从迁移补标结束（迁移完成的时间）到最后一个旧网页实例退出服务。对 `example.com`、`example.net`、`example.org`、`test`、`example` 和 `admin.testEmailDomains` 里的每个域名，用 MCP `users.search { emailDomain: "<域名>", testAccount: false }`，结果按创建时间从新到旧，只挑创建时间落在这个时段内的账号，再逐个核对地址，确认后用 `users.set_test_account` 标记。时段以外没被标记的账号可能是有意不标或人工取消过标记的，不要改。
4. 等下一轮每日汇总（UTC 03:00）：近 90 天一次补完。

自己写了统计用户查询的衍生项目（例如按站点分用户数），改用 `@saas/db` 的 `countedUser()`，否则各站之和对不上用户总数。

## 验证

1. 用户总数：下一轮汇总之后，后台的用户总数（最新汇总行的 `total_users`）等于汇总日结束前注册、未标记且不是管理员的账号数；多站分开统计时各站之和等于总数。
2. 取消一个账号的标记，下一轮汇总后注册数与用户总数恢复计入它。
3. 标记前后，订单、退款与积分流水的条数和金额不变。
4. 近 90 个汇总日（新站从第一个用户注册那天起）每天都有行、都按现在的名单算过：`missing`（缺行的天）与 `stale`（版本旧或名单变了还没重算的天）都应为 0，不为 0 时后两列列出是哪几天。标记或取消账号后、下一轮汇总前，`stale` 不为 0 是正常的。

   ```sql
   -- 升级核验：metrics-population-check（指标版本 4）
   with x as (
     select id, created_at from "user"
     where test_account or (coalesce(role, '') like '%admin%' and 'admin' = any(
       select btrim(r, E' \t\n\x0b\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff')
       from unnest(string_to_array(role, ',')) r))
   ), bounds as (
     select (now() at time zone 'UTC')::date - 1 as last,
       (select min(created_at at time zone 'UTC')::date from "user") as first_user
   ), expected as (
     -- 还没有用户的站不生成日期，结果全为 0
     select g::date as day,
       md5(coalesce((select string_agg(x.id::text, ',' order by x.id) from x
         where x.created_at < (g::date + 1)::timestamp at time zone 'UTC'), '')) as digest
     from bounds b, generate_series(greatest(b.last - 89, b.first_user), b.last, interval '1 day') g
     where b.first_user is not null
   )
   select count(*) as total,
     count(*) filter (where m.day is null) as missing,
     count(*) filter (where m.day is not null
       and (m.metrics_version < 4 or m.population_digest is distinct from e.digest)) as stale,
     string_agg(e.day::text, ' ' order by e.day) filter (where m.day is null) as missing_days,
     string_agg(e.day::text, ' ' order by e.day) filter (where m.day is not null
       and (m.metrics_version < 4 or m.population_digest is distinct from e.digest)) as stale_days
   from expected e left join metrics_daily m on m.day = e.day;
   ```

## 回滚

只回退代码，新列与加宽的列保留，旧代码照常读写。回退后旧任务会把近 35 天按旧口径写回，旧网页注册的示例邮箱账号也不会自动标记；再次升级后这些行会被重新算过。回退期间旧网页注册的示例邮箱账号单独补查：时段从旧网页恢复服务到再次全部切到新网页为止，不沿用首次部署的时段；做法同「部署顺序」第 3 步，按创建时间只挑这个时段内的账号，再核对地址后标记。首次切换结束到回退开始之间注册、后来被人工取消标记的账号不在这个时段内，不会被误标。

## 已知问题

- 每月订阅收入与付费空间数是每天的快照，升级前的历史仍含测试账号。
- 积分消耗、超额在数据库里按整数精确存储；后台页面与 MCP 读出时转成 JavaScript 数字，单日合计超过 9,007,199,254,740,991（2^53 − 1）后末位可能不准。
- 90 天区间的新注册、收入、付费转化、积分用掉在升级后约 90 天内不显示较上期：上一段的旧数据不重算，不拿不同口径相比。以后标记一个注册超过 90 天的账号，同样会让 90 天区间暂时不显示较上期。
- 文字回复、图片视频生成次数与超额吸收依赖对话和生成记录，这些内容在删空间、删号后按保留期清理。名单没变的天保留原来的数字；但如果某天因为标记了账号必须重算，那天已清理的内容补不回来，数字会比原来少。
- 漏斗的激活人数：近 35 个注册日每晚按现有数据重算并覆盖，内容清理后可能比以前少；近 90 天内名单变了的注册日同样重算；其余注册日保留历史值。留存人数只在名单变了时重算，已清理的部分补不回来。
- 已经发到外部统计的测试事件不撤回，升级日以前的外部统计仍含测试。
- 空间转让后，转让前的付款与发放按新所有者统计；转让不触发重算，只有近 35 天自动跟着改。
