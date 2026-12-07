---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。 -->

## 概要

PATCH，兼容。

- **付款回跳页自动确认到账**：以前回跳页只有一句静态说明，付款通知处理慢时用户看不到结果，容易重复付款。现在页面每 3 秒按这一笔的编号查一次是否入账：到账时显示「已收到付款，账户已更新」；45 秒仍未到账时改为说明「请不要重复付款，离开本页也会自动更新，一小时后仍未更新发邮件给客服」，后台继续查到 10 分钟。Stripe 成功回跳地址带上结账编号占位 `{CHECKOUT_SESSION_ID}`；积分包按购买记录查，Stripe 订阅按一天内已处理的结账通知找到订阅，PayPal 订阅按回跳带的订阅编号查；都只看本空间，只返回是否到账。新增服务函数 `getCheckoutReceipt`。
- **Stripe 结账幂等键前缀改为 `v4:`**（成功回跳地址变了），发布与回滚各用自己版本的键。
- **开收款前的只读核对 `pnpm billing:check-stripe-webhook`**：核对 Stripe 通知端点唯一、API 版本与代码锁定的 `STRIPE_API_VERSION` 一致、事件齐全，并逐项探测网站要读的资源（含 Invoices 读）。端点按账户默认版本建会让所有付款通知被拒收，受限密钥缺 Invoices 读会让订阅入账失败，两者都能提前发现。
- `docs/05-billing.md` 生产清单补上受限密钥的权限表（含 Invoices 读），以及跑核对脚本这一步；§2 事件表补上 `checkout.session.async_payment_succeeded`。
- 新增文案键 `billing_return_checking`、`billing_return_received`、`billing_return_slow`（中英文），项目自有语言需补译。

## 必须执行的动作

无

## 配置变更

无

## 数据库变更

无

## 部署顺序

无

## 验证

测试模式买一次积分包：回跳页几秒内显示已到账；把通知处理停掉再买一次，45 秒后显示「不用重复付款」的说明。正式开收款前跑一次 `pnpm billing:check-stripe-webhook`，输出 OK。

## 回滚

只回退代码。

## 已知问题

无
