## ADDED Requirements

### Requirement: 人机验证动作名核对
每个人机验证入口 SHALL 有固定的动作名，前端渲染 Turnstile 小组件时传入，服务端核对 siteverify 返回的 `action`。返回的 `action` 与该入口的动作名不同或缺失时 MUST 按令牌被拒处理（403 `TURNSTILE_FAILED`），接口不执行。只有服务端配置的是 Cloudflare 官方始终通过的测试 secret、且响应不含 `action` 时 SHALL 不核对。该要求适用于认证入口、等候名单与订阅表单，以及 studio 匿名举报。

#### Scenario: 生产环境动作名一致
- **WHEN** 使用生产 secret，用户在注册页完成人机验证并提交注册，siteverify 返回 `success: true` 且 `action` 为 `sign-up`
- **THEN** 注册正常执行

#### Scenario: 拿别的入口的令牌
- **WHEN** 使用生产 secret，请求注册接口带的令牌是在登录页签发的（siteverify 返回 `action` 为 `sign-in`）
- **THEN** 返回 403 `TURNSTILE_FAILED`，不创建用户

#### Scenario: 生产环境响应不含动作名
- **WHEN** 使用生产 secret，siteverify 返回 `success: true` 但没有 `action`（即使响应自称是测试 key 结果）
- **THEN** 返回 403 `TURNSTILE_FAILED`，接口不执行

#### Scenario: 测试 secret
- **WHEN** 本地或 staging 使用官方始终通过的测试 secret，siteverify 返回 `success: true` 且不含 `action`
- **THEN** 放行，与核对前行为相同

#### Scenario: 表单之间不能互用令牌
- **WHEN** 使用生产 secret，等候名单提交带的令牌 `action` 为 `newsletter`
- **THEN** 返回 403 `TURNSTILE_FAILED`，不写入等候名单
