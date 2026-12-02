## ADDED Requirements

### Requirement: 人机验证服务不可用时的错误语义
认证入口校验 Turnstile 令牌时，对 Cloudflare 校验服务的等待 MUST 有上限（8 秒）。只有校验服务明确返回通过时才 SHALL 继续执行接口；其余情况一律拒绝，不创建用户、不发送邮件、不消费验证码。服务超时、网络错误、非 2xx、响应无法解析、服务内部错误或我方密钥无效时 MUST 返回 503 `TURNSTILE_UNAVAILABLE`；令牌被拒时 MUST 返回 403 `TURNSTILE_FAILED`。前端 SHALL 按错误码显示不同提示，日志 MUST NOT 含令牌、密钥或 IP。

#### Scenario: 校验服务超时
- **WHEN** 启用 Turnstile 时用户提交注册，校验服务超过等待上限仍未响应
- **THEN** 请求在上限后不久返回 503 `TURNSTILE_UNAVAILABLE`，不创建用户，并记录一条含耗时与原因的告警日志

#### Scenario: 校验服务网络错误
- **WHEN** 启用 Turnstile 时用户请求发送登录验证码，到校验服务的连接失败
- **THEN** 返回 503 `TURNSTILE_UNAVAILABLE`，不发送邮件，并记录一条含原因的告警日志

#### Scenario: 校验服务返回非 2xx
- **WHEN** 启用 Turnstile 时用户请求找回密码，校验服务返回 HTTP 500
- **THEN** 返回 503 `TURNSTILE_UNAVAILABLE`，不发送邮件，告警日志带上该 HTTP 状态

#### Scenario: 令牌被拒
- **WHEN** 启用 Turnstile 时用户提交登录，校验服务返回 `success: false` 且错误码为 `invalid-input-response` 或 `timeout-or-duplicate`
- **THEN** 返回 403 `TURNSTILE_FAILED`，不建立会话，提示用户重新完成人机验证

#### Scenario: 校验服务内部错误
- **WHEN** 校验服务返回 `success: false` 且错误码含 `internal-error`
- **THEN** 返回 503 `TURNSTILE_UNAVAILABLE`，接口不执行

#### Scenario: 我方密钥无效
- **WHEN** 校验服务返回的错误码含 `invalid-input-secret` 或 `missing-input-secret`
- **THEN** 返回 503 `TURNSTILE_UNAVAILABLE`，接口不执行，并记录一条只含错误码的 error 级别日志

#### Scenario: 无法判定时不放行
- **WHEN** 校验服务返回 2xx 但响应体不是 JSON，或 `success` 不是布尔值 `true`
- **THEN** 请求被拒绝，接口不执行

#### Scenario: 服务不可用时用新令牌重试
- **WHEN** 用户在注册页看到「验证服务暂时不可用，请稍后重试」后再次提交，此时校验服务已恢复
- **THEN** 这次提交使用重新获取的令牌，注册成功

#### Scenario: 日志不含敏感信息
- **WHEN** 任一校验失败分支记录日志
- **THEN** 日志不含令牌、Turnstile 密钥或客户端 IP
