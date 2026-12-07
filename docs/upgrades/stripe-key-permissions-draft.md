---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。 -->

## 概要

PATCH，兼容。`docs/05-billing.md` 生产清单的 Stripe 受限密钥权限表补全并改为自动核对：

- 表里分开列出 Subscriptions 写（订阅回调与对账读订阅，取消、恢复、立即换套餐，删号时取消订阅）与 Subscription schedules 写（周期末降级、月付↔年付切换），客户门户写照旧列出。0.16.0 升级说明「必须执行的动作」第 1 条只点名了 Customers 写，其余各项要按这张表逐项核对。
- 新增测试 `packages/billing/src/stripe/key-permissions.test.ts`：扫描 `packages/billing/src/stripe/` 里实际调用的 Stripe 接口，核对权限表登记了每一项且级别够用、没有多余行；只在价格同步脚本里用的接口（建价、改价、建商品、读账户）由表下方那句「另需 Products 写、Prices 写」说明。代码新增 Stripe 调用而权限表没跟上时测试失败。

## 必须执行的动作

1. 用受限密钥（`rk_live_`）收款的项目：按 `docs/05-billing.md` 生产清单的权限表逐项核对正式收款密钥，特别是 Subscriptions 写、Subscription schedules 写（后台没有单独这一项时随 Subscriptions）和客户门户写；缺了的话买订阅后的回调、取消、恢复、换套餐、对账和打开客户门户会失败。官方说明：[受限 API 密钥](https://docs.stripe.com/keys/restricted-api-keys)，2026-12-07 核对。（适用：billing-enabled=true; billing=stripe）

## 配置变更

无

## 数据库变更

无

## 部署顺序

无

## 验证

`pnpm --filter @saas/billing test` 里的权限表核对通过；正式开收款前 `pnpm billing:check-stripe-webhook` 输出 OK（它只能探测读权限，写权限按表核对）。

## 回滚

只回退代码。

## 已知问题

无
