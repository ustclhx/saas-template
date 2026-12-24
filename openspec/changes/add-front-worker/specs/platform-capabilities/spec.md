# platform-capabilities Delta

## MODIFIED Requirements

### Requirement: 应用请求标识
系统 SHALL 为每个请求生成应用 requestId 并贯穿响应与结构化日志；Cloudflare 上 SHALL 由前置 Worker 生成并覆盖访客传入的值，主 Worker 沿用该合法 UUID，缺失或非法时自行生成；cf-ray 存在时仅作为附加关联字段，不存在时功能正常。（H3）

#### Scenario: 没有 Cloudflare 头
- **WHEN** Node 收到不含 cf-ray 的请求
- **THEN** 响应和关联日志具有同一应用生成的 requestId

#### Scenario: 访客伪造请求编号
- **WHEN** 访客带自选的 `x-request-id` 请求动态页面
- **THEN** 响应与主 Worker 日志使用同一个由前置新生成的编号，不出现访客传入的值
