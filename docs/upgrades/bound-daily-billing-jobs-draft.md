---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。 -->

## 概要

修复每日计费任务跑不完的问题。原来每天 UTC 04:00 的任务在账户多时会被 Cloudflare 的 15 分钟上限中断，而且没有告警。

- **积分对账一次查完**：不再逐个账户查，账户多也只要几秒。结果与原来一致，只告警、不改账。
- **订阅对账有时限**：整段最多 8 分钟、单次调用最多 20 秒，没处理完的第二天接着做。**行为变化**：本地已取消、最近一次平台快照也已终止的订阅不再每天读；本地已取消但平台快照还没终止的到期取消照旧每天读。
- **PayPal 到期取消不会重复发**：发送前先记录。超时、断线等结果不明时不再自动重发，第二天只核查，仍没取消就告警请人处理。平台已经续费、只是通知还没到的，只同步不取消。
- **没付款的下次扣款日不再延长账期**：已安排到期取消的 PayPal 订阅，平台的下次扣款日自己往后走时，原来会把到期时间一起推后，客户多得访问，到期取消也发不出去。现在收到新一期付款才往后走；用户恢复订阅后照常。升级前已被旧版本写入未付款日期的存量记录不会自动回正，已有 PayPal 订阅的站点须在发布前按下方 SQL 只读核对。
- **支付平台查不到的订阅单独告警**：真实用户的每天报；测试账号和管理员账号的合成一个数量，变化时才报；一半以上都查不到时提示可能是密钥或账户配错。本地订阅状态不变。
- **没跑完一定告警**：出错、到时限、被中断、没有触发，每天最多报一条。每天的运行情况记在新表 `billing_daily_run`。
- **支付模式填错或没填也会告警**：原来 Cloudflare 上 jobs 的 `PAYMENT_MODE` 填错时，所有定时任务和告警会一起停下，发布后的检查也发现不了。现在只有支付任务报错，不请求支付平台；心跳、每日记录、每小时检查和告警照常，当天就会收到没跑完的告警。自托管原来就是启动不报错、执行计费任务时才报错，这次不变；填错时看 jobs 日志里的 `billing.runtime_invalid`，`billing_daily_run` 当天一行是 `incomplete`。
- `reconciliation.failed` 的告警文字改写，说明影响和要做的事。它改为按日认领：同一条每个渠道每天最多一次，发送结果无法确认时当天不再补发。

规则全文见 `docs/05-billing.md`「每日对账」，告警的处理方法见 `docs/runbooks/operations-notifications.md`「每日计费告警」。

## 必须执行的动作

无

## 配置变更

无。没有新增密钥、环境变量、部署绑定或定时触发器。

运营通知新增五种事件：`billing.daily_incomplete`、`reconciliation.subscription_missing`、`reconciliation.provider_mismatch`、`reconciliation.test_subscriptions_missing`、`reconciliation.cancel_unconfirmed`。用通用 webhook 接收、且接收端按事件名放行的，建议加上它们，否则收不到。

## 数据库变更

### 0034_bound_daily_billing_jobs

- 类别：扩展
- 兼容上一版本代码：是
- 锁表与耗时：新建一张表，再给 `subscription` 加两个可空列，不改写已有行。加列要短暂锁住 `subscription`，拿不到锁 5 秒后放弃并整体回滚，可重跑；正常在 1 秒内
- 回滚：只回退代码，新表和新列保留，旧代码不读也不写

新表 `billing_daily_run` 每个 UTC 日一行；`subscription.reconcile_cancel_requested_at` 记录准备发到期取消的时间（先写再发，不代表一定发出），`subscription.remote_missing_at` 记录首次查不到的时间。

## 部署顺序

照常部署，迁移随发布执行。避开 UTC 03:55–04:20，部署会中断正在跑的每日任务。

衍生项目可能要做的（没有这些情况就不用做）：

- **自己写了支付适配器**：`getSubscription`、`cancelSubscription` 会收到可选的 `signal`，请传给底层请求。不传也能编译运行，但平台一直不响应时，那次调用停不下来。到期取消只对 PayPal 生效。
- **自己写了支付适配器、会发 `subscription.canceled` 事件**：事件新增必填的 `currentPeriodStart`，填平台快照的账期开始，没有就填 `null`；不补会类型检查不通过。
- **自己写了会取消订阅的任务**：不受影响，不传 `signal` 时行为与原来一样。
- **有线上核对账号或自己的小号**：确认已标为测试账号，否则它们在支付平台查不到的旧订阅会按真实用户每天告警。
- **已有 PayPal 订阅**：发布前用只读连接执行下方查询，找出已安排到期取消（`provider = 'paypal'` 且 `cancel_at_period_end = true`）、但本地 `subscription.current_period_end` 与最近一笔已核验付款的 `payment.period_end` 不一致的订阅。若有结果且未另行收款，对照 PayPal 后台记录人工核对与处理，确认无误再发布；无 PayPal 订阅的站点可跳过。

  ```sql
  select
    s.id,
    s.status,
    s.current_period_start,
    s.current_period_end,
    p.paid_at as latest_paid_at,
    p.period_end as latest_payment_period_end,
    p.status as latest_payment_status
  from subscription s
  left join lateral (
    select paid_at, period_end, status
    from payment
    where subscription_id = s.id
    order by paid_at desc, id desc
    limit 1
  ) p on true
  where s.provider = 'paypal'
    and s.cancel_at_period_end = true
    and s.current_period_end is distinct from p.period_end;
  ```

## 验证

1. 部署后第二天 UTC 04:20 以后查运行记录，状态应为 `completed`、三项都有结果、用时低于 10 分钟：

   ```sql
   select day, status, jobs, finished_at - started_at as took
   from billing_daily_run order by day desc limit 3
   ```

2. 首次部署当天（UTC 04:00 以后部署的）这张表有一行 `unmonitored`，不会告警。
3. 连续两天，第二天不应重复收到测试账号旧订阅的数量告警。

## 回滚

只回退代码，不删表、不删列。回退后恢复原来的行为：账户多时每日任务仍可能跑不完，结果不明的 PayPal 取消可能被重发。

## 已知问题

- 启用了计费、但线上还没设 `PAYMENT_MODE` 的站（例如还没开放收款），每日计费任务本来就无法开始，现在每天会收到一条没跑完的告警，设好支付模式后停止。
- 自托管的进程在每日任务运行中重启时，当天记为中断并告警，不补跑，第二天照常。
- 订阅很多、8 分钟走不完一轮的站，每天都会收到没跑完的告警；订阅会分几天轮流同步，到期取消始终最先处理。
