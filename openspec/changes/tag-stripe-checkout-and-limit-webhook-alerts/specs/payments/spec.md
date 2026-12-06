## ADDED Requirements

### Requirement: Stripe 结账项目标识
启用计费的项目 SHALL 在根配置设置 2–16 位的小写字母、数字或连字符作为项目标识，首位为字母或数字。标识 SHALL 仅用于 Stripe 结账元数据。

#### Scenario: 创建 Stripe 结账
- **WHEN** 配置了项目标识并创建一次性或订阅结账
- **THEN** 同一次创建请求在会话元数据及对应付款或订阅的元数据中写入 `app`，同时保留原有三个关联编号

#### Scenario: 结账意图重试
- **WHEN** Stripe 结账以原结账意图重试
- **THEN** 同版本使用相同的幂等键和参数并复用该版本的会话，不同版本使用不同的键

#### Scenario: 旧版读取新结账
- **WHEN** 旧版解析带 `app` 的 Stripe 元数据
- **THEN** 空间、价格和用户编号的解析结果与无 `app` 时相同
