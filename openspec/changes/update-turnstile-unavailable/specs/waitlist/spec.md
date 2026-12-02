## MODIFIED Requirements

### Requirement: 加入等候名单
`features.waitlist=true` 时，访客 SHALL 能提交邮箱加入等候名单；同一邮箱重复提交 MUST NOT 产生重复记录，提交 SHALL 受人机验证与限流保护。人机验证服务不可用时 MUST 拒绝提交，并返回可与验证失败区分的错误码 `TURNSTILE_UNAVAILABLE`。

#### Scenario: 重复提交
- **WHEN** 同一邮箱提交两次
- **THEN** 名单中只有一条记录，第二次也返回成功提示

#### Scenario: 功能关闭
- **WHEN** `features.waitlist=false`，客户端调用加入接口
- **THEN** 返回 404

#### Scenario: 验证服务不可用
- **WHEN** 启用人机验证时访客提交邮箱，验证服务超时、连接失败或返回非 2xx
- **THEN** 返回 503 `TURNSTILE_UNAVAILABLE`，名单不新增记录

#### Scenario: 令牌被拒
- **WHEN** 启用人机验证时访客提交的令牌被验证服务拒绝
- **THEN** 返回 403 `TURNSTILE_FAILED`，名单不新增记录
