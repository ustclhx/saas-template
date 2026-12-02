## ADDED Requirements

### Requirement: 按配置放行页面统计来源
CSP SHALL 只在部署启用 pvuv 页面统计时，放行 pvuv 的脚本来源与上报端点；未启用时策略 MUST NOT 包含 pvuv 的任何域名。

#### Scenario: 启用 pvuv
- **WHEN** 部署配置了 pvuv site
- **THEN** CSP 的脚本来源包含 pvuv 脚本域名，连接来源包含 pvuv 上报域名

#### Scenario: 未启用 pvuv
- **WHEN** 部署没有配置 pvuv site
- **THEN** CSP 与未引入该功能时相同
