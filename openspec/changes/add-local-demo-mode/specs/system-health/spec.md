# system-health Delta

## ADDED Requirements

### Requirement: 健康接口标明预告定价页
`GET /api/health` 的 `pricing.pages` 在预告模式下 SHALL 列出各语言定价页，并在每一项标明 `preview: true`；收费模式下 MUST NOT 带这个键。

#### Scenario: 预告模式
- **WHEN** 关闭计费并打开预告，请求 health
- **THEN** `pricing.pages` 的每一项都有 `preview: true`

#### Scenario: 收费模式
- **WHEN** 启用计费，请求 health
- **THEN** `pricing.pages` 的内容与引入预告之前相同
