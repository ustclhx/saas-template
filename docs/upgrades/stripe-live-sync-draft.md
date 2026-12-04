---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!--
升级说明草稿（Stripe live 价格映射脚本）。发版时由协调者改名为 <version>.md，补齐版本号、previous 与日期，
并把索引表中本草稿的「待发布」一行改为正式版本行。
-->

## 概要

PATCH，兼容。新增 `pnpm billing:sync-stripe-live`：按目录在 Stripe live 账户创建 Product / Price 并写回 `plan_price`（移植自 xuanxue-saas，去掉其多币种本地化商品）。以前模板只有测试模式的 `billing:sync`，上线时只能在 Stripe 后台手工建价格再写回 ID。默认只演练，写入需要 `BILLING_SYNC_CONFIRM=stripe-live`、live 密钥，并核对目标库名。

## 必须执行的动作

无。上线前要建 Stripe live 价格时，按 `docs/05-billing.md`「Stripe live 价格映射」先演练、经使用者确认后写入。自己移植过 xuanxue 版本的项目，以自己的为准。

## 配置变更

无新增环境变量或密钥；脚本运行时临时注入的变量见文档。

## 数据库变更

无迁移。写入时更新 `plan_price` 的平台价格 ID 与启用状态（与 `billing:sync` 相同）。

## 部署顺序

与部署无关，上线前单独执行。

## 验证

- `node --test packages/billing/scripts/sync-stripe-live.test.mjs`（随 `pnpm check` 运行）：默认演练、写入才要求 live 密钥、库名确认、演练清单与目录元组。
- 对本地库演练一次，输出与 `plan_price` 一致。

## 回滚

脚本不随部署运行，删除即可；已在 live 账户创建的对象需在 Stripe 后台归档。

## 已知问题

- 只处理 Stripe；PayPal live 订阅价格不在范围内。
