## ADDED Requirements

### Requirement: 同日处理失败提醒去重
系统 SHALL 在发送前按事件、投递 ID、UTC 日期和渠道原子认领处理失败提醒。

#### Scenario: 同一投递重试跨日
- **WHEN** 一条通知同日串行或并发多次处理失败并在下一日仍失败
- **THEN** 每个渠道每个 UTC 日最多送达一条失败提醒

#### Scenario: 告警发送失败
- **WHEN** 告警发送暂时失败
- **THEN** 确认未送达时允许同日重试，发送结果不确定时保留认领
