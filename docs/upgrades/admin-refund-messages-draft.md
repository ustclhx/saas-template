---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。 -->

## 概要

PATCH，兼容（#674）。后台退款审核页的结果提示改成人话：以前失败时直接显示服务端错误码（如 `BILLING_UNAVAILABLE`），成功时显示状态值（`approved`），重发邮件时显示一句写死的英文；现在按错误码给原因说明，未知码和支付平台不可用时说「更改可能已保存，请查看上方当前状态，稍后重试」，成功和卡片上的状态显示「已批准」等文字。重发邮件的服务端返回值改为 `email_queued`，由页面换成文字。

- 新增文案键 `admin_refund_status_*`、`admin_refund_action_done`、`admin_refund_email_queued`、`admin_refund_error_*`（中英文），删除 `admin_action_unavailable_the_decision_may_already_be_saved`；项目自有语言需补译。

## 必须执行的动作

无

## 配置变更

无

## 数据库变更

无

## 部署顺序

无

## 验证

后台退款审核页批准一笔退款：结果提示与卡片状态显示文字，不出现错误码或英文状态值。

## 回滚

只回退代码。

## 已知问题

无
