# runtime-config Delta

## ADDED Requirements

### Requirement: 预告价格与计费二选一
模板配置 MUST 拒绝同时启用 `billing.enabled` 与 `marketing.pricingPreview`，错误信息 SHALL 写明只能留一个。打开预告时，本地开发与两种目标的构建 MUST 在内容为空、缺少启用语言的文字、金额或币种无效、一次性价格与按月按年混写、同一语言里套餐重名时失败，并指出是哪一项。

#### Scenario: 同时打开
- **WHEN** 两个开关都为 `true`
- **THEN** 配置校验报错，说明二选一

#### Scenario: 打开了却没填内容
- **WHEN** 打开预告而项目自有文件没有任何一项
- **THEN** 构建失败，指出要填写的文件

#### Scenario: 没打开时不核对
- **WHEN** 预告关闭，内容文件为空或残缺
- **THEN** 构建照常
