---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。 -->

## 概要

新增同部署多站点的分站统计后端能力，单站项目默认留空、行为零变化。

- **通用多站配置**：`template.config.ts` 新增可选顶层字段 `sites`（默认 `{}` 为单站，多站声明至少 2 个站点），按 Host 自动解析归属站点，注册与空间创建在多站模式下自动写入 `user.site` 与 `organization.site`。
- **分站每日汇总**：新增纯扩展分站汇总表 `metrics_daily_site` 与 `metrics_cohort_weekly_site`，不修改原 `metrics_daily` / `metrics_cohort_weekly` 主键。单站项目跳过分站表；多站项目按站点独立计算与补算（含 35 天重算、90 天补算、180 天漏斗刷新、12 周留存），未归属历史数据单独记入 `__unassigned__`。
- **后台与管理员 MCP 分站查询**：新增只读工具 `sites.list` 与 `metrics.dashboard_by_site`（单次可重复读快照返回全部已配置站点、部署合计与去重待处理）；`metrics.dashboard`、`metrics.summary`、`ops.pending`、`orders.list`、`users.search`、`workspaces.list`、`audit.list`、`studio.works.list` 与 `credits.adjust` 支持可选 `site` 参数并回显实际查询范围，防旧上游静默忽略参数。

## 必须执行的动作

无

## 配置变更

无必填配置变更。没有新增密钥、环境变量、部署绑定或定时触发器。

同部署多站项目可在 `template.config.ts` 顶层填写可选的 `sites` 字段（至少声明 2 个站点，包含各自裸主机名 `hosts` 与展示名 `name` / `names`）；单站项目省略即可。站点键须匹配 `/^[a-z0-9][a-z0-9-]{0,31}$/`，且禁止使用保留键 `'all'`、`'default'`（Studio 历史作品保留键）与 `'__unassigned__'`；启用顶层多站时，若显式填写 `plugins.studio.sites`，其键同样须为顶层 `sites` 的子集且不得使用 `'default'`。

## 数据库变更

### 0035_split_multisite_stats

- 类别：扩展
- 兼容上一版本代码：是
- 锁表与耗时：新建 `metrics_daily_site`、`metrics_cohort_weekly_site` 两张空表与新表索引，再以 `ADD COLUMN IF NOT EXISTS` 为 `"user"` 与 `organization` 增加可空列 `site`，不改写已有行。加列短暂锁表，拿不到锁 5 秒放弃并整体回滚，可重跑；正常 1 秒内完成，与衍生项目已存在的 `site` 列兼容
- 回滚：只回退代码，保留新表与新列；原 `metrics_daily`、`metrics_cohort_weekly` 主键与数据未改动，旧代码不读也不写新表

## 部署顺序

按「迁移 → jobs → web」顺序部署；单站项目也可照常部署。避开 UTC 02:55–03:20，避免打断正在运行的每日汇总任务。

同部署多站项目上线后，可在下一次 UTC 03:00 自动汇总或受控补跑一轮每日汇总后，完成：
- 近 35 个 UTC 日的可重算列整段重算与汇总日快照采集；
- 35 天以前、近 90 个 UTC 日内的 `metrics_daily_site` 流量补算（每作用域每轮最早优先最多补 55 天，一轮即可补完）；
- 近 180 天的注册漏斗刷新，以及近 12 个 ISO 注册周（含正在进行的注册周；仅已完整结束的活动周写留存格）的 `metrics_cohort_weekly_site` 留存补算。

### 可选：迁移历史 Studio 默认站点作品

启用顶层多站 `sites` 后，主站（`APP_URL` 对应站点）的画廊、作品详情、站点地图、公开媒体与举报读路径已自动兼容历史 `studio_work.site = 'default'` 公开作品，`studioSiteOrigin('default')` 亦解析为主站域名，无需停服或强制迁移。如需将历史作品行统一归入主站键（例如 `alpha`），可在上线后按需执行一次：

```sql
update studio_work
set site = '<主站站点键>'
where site = 'default';
```

## 验证

1. 单站项目部署后，`sites.list` 返回 `multiSite: false`、`sites: []`，`metrics_daily_site` 保持 0 行。
2. 多站项目部署并跑通一轮每日汇总后，将下方 `active_sites` 中的示例站点键替换为当前 `template.config.ts` 已启用的全部站点键（保留 `'__unassigned__'`），在 UTC 窗口内执行对账查询核对近 90 个 UTC 日中 `metrics_daily_site` 与 `metrics_daily` 在注册数、积分消耗及各币种毛收入/退款上的差额，预期返回 0 行（全部对平）：

   ```sql
   with params as (
     select
       ((now() at time zone 'UTC')::date - interval '90 days')::date as since_day,
       -- 替换为当前 template.config.ts 中已启用的全部站点键，并保留 '__unassigned__'
       array['<site_1>', '<site_2>', '__unassigned__']::text[] as active_sites
   ),
   scoped_site as (
     select s.*
     from metrics_daily_site s
     cross join params p
     where s.day >= p.since_day
       and s.site = any(p.active_sites)
   ),
   site_sum as (
     select
       s.day,
       sum(s.registrations)::bigint as registrations,
       sum(s.credits_consumed)::bigint as credits_consumed,
       coalesce((
         select jsonb_object_agg(k, v) from (
           select kv.key as k, sum((kv.value)::numeric) as v
           from scoped_site s2, jsonb_each_text(s2.revenue_one_time) kv
           where s2.day = s.day group by kv.key
         ) t
       ), '{}'::jsonb) as revenue_one_time,
       coalesce((
         select jsonb_object_agg(k, v) from (
           select kv.key as k, sum((kv.value)::numeric) as v
           from scoped_site s2, jsonb_each_text(s2.revenue_subscription) kv
           where s2.day = s.day group by kv.key
         ) t
       ), '{}'::jsonb) as revenue_subscription,
       coalesce((
         select jsonb_object_agg(k, v) from (
           select kv.key as k, sum((kv.value)::numeric) as v
           from scoped_site s2, jsonb_each_text(s2.refunds_one_time) kv
           where s2.day = s.day group by kv.key
         ) t
       ), '{}'::jsonb) as refunds_one_time,
       coalesce((
         select jsonb_object_agg(k, v) from (
           select kv.key as k, sum((kv.value)::numeric) as v
           from scoped_site s2, jsonb_each_text(s2.refunds_subscription) kv
           where s2.day = s.day group by kv.key
         ) t
       ), '{}'::jsonb) as refunds_subscription
     from scoped_site s
     group by s.day
   )
   select
     coalesce(d.day, ss.day) as day,
     d.registrations as deploy_reg, ss.registrations as sites_reg,
     d.credits_consumed as deploy_credits, ss.credits_consumed as sites_credits,
     d.revenue_one_time as deploy_rev_ot, ss.revenue_one_time as sites_rev_ot,
     d.revenue_subscription as deploy_rev_sub, ss.revenue_subscription as sites_rev_sub,
     d.refunds_one_time as deploy_ref_ot, ss.refunds_one_time as sites_ref_ot,
     d.refunds_subscription as deploy_ref_sub, ss.refunds_subscription as sites_ref_sub
   from metrics_daily d
   full join site_sum ss on ss.day = d.day
   cross join params p
   where coalesce(d.day, ss.day) >= p.since_day
     and (
       d.registrations is distinct from ss.registrations
       or d.credits_consumed is distinct from ss.credits_consumed
       or d.revenue_one_time is distinct from ss.revenue_one_time
       or d.revenue_subscription is distinct from ss.revenue_subscription
       or d.refunds_one_time is distinct from ss.refunds_one_time
       or d.refunds_subscription is distinct from ss.refunds_subscription
     )
   order by coalesce(d.day, ss.day);
   ```

   核对口径说明：
   - **UTC 窗口与已启用站点**：`metrics_daily` 与 `metrics_daily_site` 均按 UTC 日聚合，查询按 `coalesce(d.day, ss.day)` 过滤、输出与排序（可检出仅存在分站侧的孤立差额行），且仅加总 `params.active_sites` 中当前已启用站点与 `__unassigned__`，避免已下线站点的旧行污染差额；
   - **快照不回溯**：`mrr_by_currency` 与 `paid_workspaces` 是每日快照，历史补算行记为空/0，仅从启用分站汇总后的汇总日起与 `metrics_daily` 对平；
   - **付款人数跨站去重**：若同一用户在同一区间跨多个站点付费，各分站 `paying_users` 之和可大于部署合计 `metrics_daily.paying_users`（部署合计跨站去重）；
   - **未归属行与旧快照语义**：未归属探测覆盖计入统计的账号、空间、积分流水/预扣超额、对话消息、媒体任务、付款以及 `payment_refund` 退款明细。若上线前已有未归属历史并生成过 `__unassigned__` 行，后续将全部源数据补标归站后重跑，旧 `__unassigned__` 行的**可重算列**（注册、流量、积分、毛收入、退款、漏斗与周留存）会被重算清零，且不会为无未归属数据的日期新建 `__unassigned__` 行；但旧行上曾经采集过的每日快照（`paid_workspaces` 与 `mrr_by_currency`）按快照不回溯规则予以保留，只要查询区间覆盖这些旧快照非零的日期，`unassignedHistory` 仍会返回 `true`。
3. 调用管理员 MCP 的 `sites.list` 与 `metrics.dashboard_by_site`，核对返回站点列表、`laggingSites` 为空、`partialCoverage` 为 `false`，且各分站与部署合计的 `dataThrough` 完全一致。

## 回滚

只回退 `web` 与 `jobs` 代码，不删表、不删列。旧代码照常读写原有的 `metrics_daily` 与 `metrics_cohort_weekly` 表，不影响线上业务与已有统计。

## 已知问题

- 历史分站当日快照（每月订阅收入与付费空间数）无法回溯倒推，补算历史行按既有规则记空/0，从首次开启分站汇总起每日采集。
- 若衍生项目曾在历史分站迁移中复制过账号并继承原 `created_at`，迁移日前的分站汇总如实反映该历史口径。
