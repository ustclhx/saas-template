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

发版时按第 1 批迁移 `0032_admin_charts_metrics` 补齐四字段。

## 部署顺序

无

## 验证

打开 `/admin/billing/subscriptions?q=<空间编号>`，筛选框显示该编号，列表只含该空间的订阅。

## 回滚

只回退代码；旧代码只认 `workspaceId`，回滚后带 `q` 的地址同样不加筛选。

## 已知问题

无
