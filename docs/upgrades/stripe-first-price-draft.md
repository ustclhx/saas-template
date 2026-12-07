---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。 -->

## 概要

PATCH，兼容。`billing:sync-stripe-live` 首次给某个套餐建价时，Stripe 上还没有商品 `saas_plan_<plan.id>`，脚本先按这个商品找已建价格，Stripe 回「找不到商品」，同步整体失败，只打印 `Live Stripe sync failed`，商品和价格都没建。本版起：

- 按商品找已建价格时商品不存在，视为没有已建价格，接着建商品再建价格（测试模式 `billing:sync` 走同一段代码）。
- 同步中某一步 Stripe 请求失败时，报错写明目录项、本地 `plan_price` 编号、失败的步骤（查已映射价格、按查找键或商品找已建价格、查商品、建商品、建价格）、商品或价格编号和 Stripe 错误码；仍不打印 Stripe 返回的说明文字。

## 必须执行的动作

无

## 配置变更

无

## 数据库变更

无

## 部署顺序

无

## 验证

首次在 Stripe live 建价的项目：演练后带写入确认运行 `billing:sync-stripe-live`，商品与价格一次建好并回写 `plan_price`。之前为绕过此问题已按脚本的商品编号在 Stripe 后台手工建过商品的，重跑沿用该商品，不用改。

## 回滚

只回退代码。

## 已知问题

无
