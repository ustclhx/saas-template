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

PATCH，兼容。新增 `pnpm billing:sync-stripe-live`：按目录在 Stripe live 账户创建 Product / Price 并写回 `plan_price`（移植自 xuanxue-saas，去掉其多币种本地化商品）。以前模板只有测试模式的 `billing:sync`，上线时只能在 Stripe 后台手工建价格再写回 ID。默认只演练，写入需要 `BILLING_SYNC_CONFIRM=stripe-live`、live 密钥，并核对目标库名（连接串里库名有歧义直接拒绝，连上后再用 `current_database()` 核实）。每个目录项在库里必须有且仅有一条价格记录，否则写入前退出；重跑按查找键或商品与本地标识找回已建价格（含已归档、逐页查完），不多建；多个候选时停下并打印目录项、候选 Price ID 与手动选定的步骤；Stripe 已归档的价格不会被重新标为可售。输出统一遮挡连接信息。

## 必须执行的动作

无。上线前要建 Stripe live 价格时，按 `docs/05-billing.md`「Stripe live 价格映射」先演练、经使用者确认后写入。在 Stripe 后台手工建过价格、本地仍是占位的老项目，首次写入前先按该节「既有手工价格的首次接入」补齐本地映射与元数据，否则脚本会另建等价价格。自己移植过 xuanxue 版本的项目，以自己的为准。

## 配置变更

服务部署无需新增绑定或密钥。脚本运行时由执行人临时注入（不写进任何配置文件）：

- `BILLING_SYNC_DATABASE_CONFIRM`：目标库名，必须与连接串和实际连接的库一致；
- `BILLING_SYNC_CONFIRM=stripe-live`：设了才写入，否则只演练；
- `BILLING_SYNC_STATEMENT_PREFIX`（可选）：设了 `billing.statementSuffix` 时，给出在 Stripe 后台核对过的账户缩短前缀，演练预览新建订阅商品的最终卡账单描述；写入时与账户实际前缀不一致就在首次写请求前退出（见「订阅卡账单显示站名」升级说明）；
- 另需连接串 `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`，写入时还需 live 密钥 `STRIPE_SECRET_KEY`（`sk_live_` / `rk_live_`）。

## 数据库变更

无迁移。写入时更新 `plan_price` 的平台价格 ID 与启用状态（与 `billing:sync` 相同）。

## 部署顺序

与部署无关，上线前单独执行。

## 验证

- `node --test packages/billing/scripts/sync-stripe-live.test.mjs`（随 `pnpm check` 运行）：默认演练、写入才要求 live 密钥、库名歧义拒绝与实际库核实、演练清单（含历史占位）、目录缺失或重复时写入前退出、命令行输出不含连接串口令与主机、候选冲突提示。
- 对本地库演练一次，输出与 `plan_price` 一致。

## 回滚

脚本不随部署运行，删除即可。已经写入的：先停用本地销售入口（后台把对应 `plan_price` 设为停用），再到 Stripe 后台归档远端价格；保留历史 Price ID，已有付款、订阅与退款账务仍按它对账，不要删除或改写。

## 已知问题

- 只处理 Stripe；PayPal live 订阅价格不在范围内。
