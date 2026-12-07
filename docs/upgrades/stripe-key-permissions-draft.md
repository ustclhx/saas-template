---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。 -->

## 概要

PATCH，兼容。`docs/05-billing.md` 生产清单的 Stripe 受限密钥权限表补全，并在 `pnpm check` 里与代码自动核对：

- 表里分开列出 Subscriptions 写（订阅回调与每日对账读订阅，取消、恢复、立即换套餐，删号时取消订阅）与 Subscription schedules 写（周期末降级、月付↔年付切换；取消和立即换套餐时也会释放已有计划），客户门户写照旧，并写明缺各项权限时哪些操作失败：缺 Subscriptions 写，取消、恢复、立即换套餐和删号时取消订阅失败；缺 Subscription schedules 写，周期末换档（降级、月付↔年付）失败，已有计划的订阅取消和立即换套餐也会失败；缺客户门户写，账单页打不开门户。每日订阅对账只需 Subscriptions 读。价格同步脚本另需 Products 写、Prices 写；设了 `billing.statementSuffix` 且可能新建订阅商品时还需 Account 读。
- 新增检查 `packages/billing/scripts/stripe-key-permissions.test.mjs`（`pnpm check` 运行，只改文档时也会跑）：用语法树找出计费包对 Stripe 客户端的真实调用（含别名，不算注释），按作用域解析客户端与解构出的资源，按所在函数分成网站运行和价格同步两类，并检查网站代码不引用同步专用函数，与清单逐方法双向核对，再核对权限表逐项登记、级别够用、没有多余行，开收款前核对脚本要用的 Webhook Endpoints 读也在表里。
- `billing:check-stripe-webhook` 探测订阅计划失败时提示加 Subscription schedules 读。

## 必须执行的动作

无

## 配置变更

无

## 数据库变更

无

## 部署顺序

无

## 验证

`pnpm check` 里的权限表核对通过。用受限密钥（`rk_live_`）收款的项目按权限表逐项核对正式收款密钥，特别是 Subscriptions 写、Subscription schedules 写和客户门户写（0.16.0 升级说明的动作 1 只点名了 Customers 写）；正式开收款前 `pnpm billing:check-stripe-webhook` 输出 OK（它只能探测读权限，写权限按表核对）。官方说明：[受限 API 密钥](https://docs.stripe.com/keys/restricted-api-keys)，2026-12-07 核对。

## 回滚

只回退代码。

## 已知问题

无
