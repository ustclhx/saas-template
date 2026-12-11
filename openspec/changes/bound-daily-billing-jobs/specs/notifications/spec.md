## MODIFIED Requirements

### Requirement: 内部运营通知
在配置了通知渠道时，系统 SHALL 把新付款、新退款申请、回调处理失败、积分对账失败、每日计费任务没跑完、支付平台查不到订阅、到期取消待核对等事件推送到运营者的 Telegram、Discord 或通用 HTTPS webhook；推送失败 MUST NOT 影响触发它的业务流程。渠道配置错误（4xx，408、429 除外）MUST NOT 被反复重试。系统 SHALL 每天经同一路径发送一条不含个人数据的心跳（`ops.heartbeat`），心跳本身投递失败 MUST NOT 连带发送死信告警。每日计费相关的告警 SHALL 写明发生了什么、有什么影响、要做什么，同一来源每个渠道每个 UTC 日最多送达一条。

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

#### Scenario: 每日计费告警重复入队
- **WHEN** 同一天同一来源的每日计费告警被多次放进队列
- **THEN** 每个渠道只送达一条
