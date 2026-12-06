---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。 -->

## 概要

PATCH，兼容。修 v0.15.0 每日心跳 `ops.heartbeat`（#628）同一天可能发两次：心跳没有走发送前认领，先发送、成功后才写送达记录，
同一天的两份消息被并发处理时（队列重投、重跑）各发一次。现在心跳与付款失败、缓存告警一样，发送前按「日期 + 渠道」原子认领
（`apps/jobs/src/notifications/operations.ts` 的按日去重），每个渠道每个 UTC 日只发一次；发送结果无法确认（超时、断线、5xx）时当天不再补发。

## 必须执行的动作

无

## 配置变更

无

## 数据库变更

无

## 部署顺序

无

## 验证

`apps/jobs/test/operations-heartbeat.test.ts`：同一天两份心跳并发只发一次、两个渠道并发各发一次、次日照发。

## 回滚

只回退代码。

## 已知问题

无
