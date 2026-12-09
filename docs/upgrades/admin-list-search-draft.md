---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: true
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。本草稿只写列表筛选参数的变化；第 1 批（#683）的其余内容与迁移发版时一并补齐。 -->

## 概要

MINOR，破坏性（admin-charts-console 第 1 批，#683）。后台账务的订阅、一次性购买、Webhook 事件三个列表，地址里的筛选参数由 `workspaceId` 改为搜索框 `q`：

- `q` 填空间编号时，搜索结果包含该空间的记录（编号精确匹配）；同一个框也能按本地编号、支付平台订单号精确搜索，按付款人邮箱包含搜索。
- 旧地址 `?workspaceId=<空间编号>` 不再生效：参数被忽略，打开的是不加筛选的全部记录。不做兼容。
- 积分调整页 `/admin/credits?workspaceId=` 与操作记录页的 `workspaceId` 筛选不变。

## 必须执行的动作

1. 项目代码里跳到 `/admin/billing/subscriptions`、`/admin/billing/purchases`、`/admin/billing/webhooks` 并带 `workspaceId` 的链接改成 `q`（类型检查会报出 `search={{ workspaceId }}` 的写法）；文档、运维手册和收藏的地址同样改为 `?q=<空间编号>`。

## 配置变更

无

## 数据库变更

### 0032_admin_charts_metrics

- 类别：扩展
- 兼容上一版本代码：是
- 锁表与耗时：metrics_daily 加带默认值的列（只改表定义，瞬间完成）；新建表 metrics_cohort_weekly；四个索引在迁移事务内非并发创建，各扫一遍 payment、payment_refund、credit_ledger 全表，持 ShareLock 到迁移提交，期间对应表的写入等待；10 万到 36.5 万行样本每个约 0.1 秒。lock_timeout 5 秒、每条语句 30 秒，超时则整个迁移回滚、可重跑。
- 回滚：只回退代码；旧代码不读也不写新列和新表，照常运行。

后台概况的数据（admin-charts-console 第 1 批）：metrics_daily 加一次性与订阅收入、退款、付款人数、发出积分、漏斗与版本等列和 funnel_through；新表 metrics_cohort_weekly 存周留存；索引 payment(paid_at)、payment_refund(created_at)、payment(updated_at) WHERE refunded_amount > 0、credit_ledger(type, created_at)。每日汇总任务每天整段重算最近 35 天并分批补近 90 天历史（见 docs/bulk-jobs.md）。

## 部署顺序

无

## 验证

打开 `/admin/billing/subscriptions?q=<空间编号>`，筛选框显示该编号，列表只含该空间的订阅。

## 回滚

只回退代码；旧代码只认 `workspaceId`，回滚后带 `q` 的地址同样不加筛选。

## 已知问题

无
