---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!--
升级说明草稿（缓存读写连续失败告警）。发版时由协调者改名为 <version>.md，补齐版本号、previous 与日期，
并把索引表中本草稿的「待发布」一行改为正式版本行。
-->

## 概要

PATCH，兼容。新增运营通知 `cache.failing`：web 与 jobs 的缓存（Cloudflare KV `CACHE`；自托管 Valkey 的 `auth`、`settings`）同一类操作（读；写含删除）最近 10 分钟内 5 次失败、期间没有成功时，发到后台配置的运营通知渠道，每类每渠道每天一条。内容只有操作类型与日期、次数和时间窗，不带键名或令牌。一部分缓存写删失败原本只记日志、请求照常返回，现在持续故障时会有人知道。说明见 `docs/runbooks/operations-notifications.md`「缓存读写连续失败」。

## 必须执行的动作

无

## 配置变更

无。沿用已有的运营通知渠道（后台 **设置 → 运营通知**）与 events 队列，不新增绑定或密钥。

## 数据库变更

无

## 部署顺序

先部署 jobs（认识新事件），再部署 web。

## 验证

无需专门验证。要验证时保留全部绑定（Cloudflare 启动时要求 `CACHE` 绑定存在，自托管启动时要连上 Valkey，断开会让服务起不来、绕过监控）：
在已启动的隔离测试环境里，把缓存操作换成连续失败的替身（例如测试代码里包一层总是抛错的 `KeyValueStore`），
连续触发 5 次同类缓存操作，确认渠道收到一条「Cache operations failing repeatedly (KV / Valkey)」，且再失败不会重复发送。

## 回滚

只回退代码。

## 已知问题

计数按进程各自算，流量很低时可能要更久才凑满 5 次连续失败。
