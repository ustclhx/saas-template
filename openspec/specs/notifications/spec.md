# notifications Specification

## Purpose

向用户提供站内通知（任务完成、账单事件、邀请等），并把需要运营者关注的事件推送到外部即时通讯渠道。
通知中心按收件用户隔离列表与未读状态，运营渠道的推送与重试独立于原业务流程，保证渠道故障不影响业务提交。

## Requirements

### Requirement: 站内通知中心
用户 SHALL 能在应用内看到自己的通知列表与未读数，点击通知跳转到相关页面，并能将单条或全部标记为已读；用户 MUST 只能看到发给自己的通知。

#### Scenario: 任务完成通知
- **WHEN** 用户的视频任务完成
- **THEN** 通知图标显示未读数加一，点击通知打开任务详情并将其标记为已读

#### Scenario: 全部标记已读
- **WHEN** 用户点击「全部已读」
- **THEN** 未读数归零

### Requirement: 内部运营通知
在配置了通知渠道时，系统 SHALL 把新付款、新退款申请、回调处理失败、积分对账失败等事件推送到运营者的 Telegram、Discord 或通用 HTTPS webhook；推送失败 MUST NOT 影响触发它的业务流程。渠道配置错误（4xx，408、429 除外）MUST NOT 被反复重试。系统 SHALL 每天经同一路径发送一条不含个人数据的心跳（`ops.heartbeat`），心跳本身投递失败 MUST NOT 连带发送死信告警。

#### Scenario: 新退款申请
- **WHEN** 用户提交退款申请且配置了 Discord 渠道
- **THEN** 运营频道收到包含空间与金额的消息

#### Scenario: 通用 webhook 地址已含凭据
- **WHEN** 只配置了通用 webhook 地址、密钥留空
- **THEN** 通知照常投递，请求不带 Authorization 头

#### Scenario: 每日心跳
- **WHEN** 每天 UTC 03:00 的维护任务运行
- **THEN** 已配置的渠道收到 `ops.heartbeat`，带过去 24 小时成功数、失败数、死信条数与最近一次送达时间

#### Scenario: 推送渠道不可用
- **WHEN** Telegram 接口超时
- **THEN** 退款申请仍然提交成功，推送稍后重试
