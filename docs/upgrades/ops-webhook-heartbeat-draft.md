---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: true
---

<!--
升级说明草稿（运营通知通用 HTTPS webhook 与每日心跳）。发版时由协调者改名为 <version>.md，补齐版本号、previous 与日期，
并把索引表中本草稿的「待发布」一行改为正式版本行。自己登记过 operations.webhookUrl / operations.webhookSecret 的衍生项目
必须删除重复登记，因此标为不兼容。
-->

## 概要

运营通知新增第三个渠道「通用 HTTPS webhook」，并每天发一条心跳。

1. **通用 webhook**：后台「设置 → 运营通知」新增 Webhook 地址与可选密钥（管理员 MCP 的 `settings.set` 同样可写，键为
   `operations.webhookUrl`、`operations.webhookSecret`）。有地址即投递；填了密钥时以 `Authorization: Bearer` 发送，
   接收端地址已含凭据时留空。请求为 `POST` JSON `{v, id, event, sourceId, …可选字段, text}`，带 `idempotency-key`；
   2xx 才算成功、不跟随跳转、5 秒超时；地址只允许公网 HTTPS 域名。契约见 [运营通知渠道](../runbooks/operations-notifications.md)。
2. **渠道互不影响、配置错误不再反复重试**：同一条通知依次尝试全部已配置渠道，一个渠道失败不影响其他渠道收到。任何渠道返回 4xx（408、429 除外）时记为 `OPERATIONS_<渠道>_REJECTED` 并按通知记下，
   其他渠道暂时失败而重试时不再请求这个渠道，全部试完只剩拒收就进死信；
   死信消费者的「死信」告警再次被同一渠道拒收时，死信已落库即确认，不再每分钟重投。
3. **每日心跳 `ops.heartbeat`**：每天 UTC 03:00（北京时间 11:00）经同一路径发到全部已配置渠道，带过去 24 小时成功数、失败数、
   当前死信条数与最近一次成功送达时间（成功数与最近送达都不计心跳自己），不含个人数据。挂在已有的每日维护触发器 `0 3 * * *` 上，**不新增 Cron 触发器**，
   衍生项目同步后无需改触发器配置。心跳本身投递失败只记死信、不连带发「死信」告警。

没有数据库迁移，没有新增密钥、环境变量或部署绑定。

## 必须执行的动作

1. 项目自己实现过通用 webhook 渠道、在 `packages/db/src/settings.project.ts` 登记过 `operations.webhookUrl` 或 `operations.webhookSecret` 的，
   同步时删除这两项登记（模板 `settings.ts` 已登记，重复登记会在加载设置定义时报错），并改用模板的 `apps/jobs/src/notifications/operations.ts`、
   `apps/jobs/src/queues/events-dead-letter.ts`、后台运营通知表单与对应测试，删掉项目自己的同类实现；项目自己加的事件类型与文案按模板写法并入。
   键名与校验规则和模板一致，数据库里已保存的地址与密钥无需重填。

## 配置变更

- 新增运行时设置 `operations.webhookUrl`（公网 HTTPS 地址，密钥类）与 `operations.webhookSecret`（可选，密钥类），默认为空。
  有地址即投递，密钥只在填了时以 Bearer 发送；地址为空时不投递，行为与之前相同。从「地址 + 密钥」换成自带凭据的地址时，
  在后台勾选「只清除 Webhook 密钥」（密钥输入框留空表示保留原值）。
- 已保存但不满足地址规则的旧地址（非公网域名、带端口等）读取时按设置的回落规则视为未配置、不投递，并记录
  `runtime_setting.invalid_stored_value`；后台提示该键，重新保存合规地址即可。自托管部署发送时另校验域名实际解析到的地址，
  解析到本机、内网等非公网地址时这条通知按渠道配置错误进死信，不重试。
- 后台文案新增 7 个键（`admin_https_webhook*`、`admin_clear_https_webhook*`），项目自有语言需补译。

## 数据库变更

无

## 部署顺序

无特殊顺序。部署后到后台填写 webhook 地址（需要时填密钥），第二天 UTC 03:00 后应收到第一条心跳。

## 验证

1. 后台「设置 → 运营通知」只填 Webhook 地址并保存，状态显示「已配置」；接收端收到下一条运营通知，请求不带 `Authorization` 头。
2. 把地址改成会返回 401 的地址，触发一条通知：日志出现 `operations.channel_rejected`，该通知进死信后不再每分钟重投。
3. UTC 03:00 后接收端收到 `event` 为 `ops.heartbeat` 的消息，字段含 `delivered24h`、`failed24h`、`deadLetters`、`lastDeliveredAt`。

## 回滚

回退代码即可。已保存的 webhook 设置留在数据库里不会被读取；需要时在回滚前清空。

## 已知问题

无
