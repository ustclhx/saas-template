---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。 -->

## 概要

PATCH，兼容。

- **付款回跳页自动确认到账**：以前回跳页只有一句静态说明，付款通知处理慢时用户看不到结果，容易重复付款。现在页面每 3 秒按这一笔的编号查一次是否入账（标签页隐藏时暂停，回到前台立即查一次）：到账时显示「已收到付款，账户已更新」；45 秒仍未到账时改为说明「请不要重复付款，离开本页也会自动更新，一小时后仍未更新发邮件给客服」，后台继续查到 10 分钟。Stripe 成功回跳地址带上结账编号占位 `{CHECKOUT_SESSION_ID}`；积分包按购买记录查；Stripe 只按结账编号，订阅从一天内已处理的结账通知找到（新增部分索引 `webhook_event_stripe_checkout_session_idx`，轮询不扫全表）；PayPal 订阅按回跳带的订阅编号查；都只看本空间，只返回是否到账。新增服务函数 `getCheckoutReceipt`。
- **Stripe 结账幂等键前缀改为 `v4:`**（成功回跳地址变了），发布与回滚各用自己版本的键。
- **开收款前的只读核对 `pnpm billing:check-stripe-webhook`**：核对 Stripe 通知端点唯一、API 版本与代码锁定的 `STRIPE_API_VERSION` 一致、事件齐全，并逐项探测网站要读的资源（含 Invoices、Prices 读）。端点按账户默认版本建会让所有付款通知被拒收，受限密钥缺 Invoices 读会让订阅入账失败，两者都能提前发现。
- `docs/05-billing.md` 生产清单补上受限密钥的权限表（含 Invoices 读），以及跑核对脚本这一步；§2 事件表补上 `checkout.session.async_payment_succeeded`。
- 新增文案键 `billing_return_checking`、`billing_return_received`、`billing_return_slow`（中英文），项目自有语言需补译。

## 必须执行的动作

无

## 配置变更

无

## 数据库变更

### 0031_stripe_checkout_session_index

- 类别：扩展
- 兼容上一版本代码：是
- 锁表与耗时：drizzle 迁移在事务内执行，不能并发建索引；`CREATE INDEX` 期间阻塞 `webhook_event` 的写入（读不受影响）。该表每笔付款事件一行、通常很小，构建只扫描一次、数秒内完成，期间到达的付款通知短暂等待，失败的由 Stripe 重投。锁等待上限 5 秒，单条语句上限 30 秒；超时则迁移失败、部署停止，表很大的项目改在低峰期执行。
- 回滚：回退应用代码，保留索引（迁移标了 `rollback-safe`，旧代码不依赖它）。

在 `webhook_event` 上新增部分表达式索引 `webhook_event_stripe_checkout_session_idx`（结账编号 + 接收时间），供付款回跳页按结账编号找订阅。

## 部署顺序

无

## 验证

测试模式买一次积分包：回跳页几秒内显示已到账；把通知处理停掉再买一次，45 秒后显示「不用重复付款」的说明。正式开收款前跑一次 `pnpm billing:check-stripe-webhook`，输出 OK。

## 回滚

只回退代码。

## 已知问题

无
