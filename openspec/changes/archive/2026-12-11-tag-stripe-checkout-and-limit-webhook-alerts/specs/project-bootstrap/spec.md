## ADDED Requirements

### Requirement: 生成 Stripe 结账项目标识
生成器 SHALL 从项目名称生成合法的 Stripe 结账项目标识。

#### Scenario: 项目名称长于标识长度
- **WHEN** 使用超过 16 个字符的项目名称生成项目
- **THEN** 根模板配置包含由前缀和完整名称短哈希组成、至多 16 个字符的标识
