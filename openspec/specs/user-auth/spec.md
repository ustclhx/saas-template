# user-auth Specification

## Purpose

管理用户身份：支持哪些登录方式、会话何时有效与失效、平台级角色与封禁，以及认证入口的防滥用规则。

本规格同时定义未登录、会话失效和封禁后的访问限制，并要求敏感操作重新读取数据库中的有效会话与平台角色。

## Requirements

### Requirement: 可配置的登录方式
系统 SHALL 只启用模板配置中开启的登录方式（邮箱密码、邮箱验证码、魔法链接、各 OAuth 提供方）；未开启的方式 MUST 在界面上隐藏，其接口 MUST 拒绝请求。

#### Scenario: 关闭魔法链接
- **WHEN** 模板配置 `auth.magicLink=false`，客户端直接调用魔法链接发送接口
- **THEN** 接口返回错误，不发送邮件，登录页不显示魔法链接入口

#### Scenario: 同时开启验证码与魔法链接
- **WHEN** `auth.emailOtp=true` 且 `auth.magicLink=true`
- **THEN** 登录页同时提供两种方式，二者都能完成登录

### Requirement: 邮箱验证
是否强制验证邮箱 SHALL 由模板配置决定，默认不强制：不强制时，邮箱密码注册的账号无需验证即可登录，注册时不发送验证邮件，验证邮件只在用户主动发起（领取注册赠送积分、「个人资料与安全」页中验证）时发送；强制时，注册即发送验证邮件，未验证的账号 MUST NOT 能登录进入应用区。

#### Scenario: 默认不强制验证
- **WHEN** 使用默认配置，用户用邮箱密码注册后直接登录
- **THEN** 登录成功并进入应用区，且注册过程中没有发送验证邮件

#### Scenario: 主动发起验证
- **WHEN** 未验证的用户在「个人资料与安全」页或领取积分入口发起邮箱验证
- **THEN** 系统发送验证邮件，用户点击链接后账号变为已验证

#### Scenario: 强制验证时未验证登录
- **WHEN** 配置要求强制验证，用户未点击验证链接即尝试登录
- **THEN** 登录被拒绝，并提示重新发送验证邮件

#### Scenario: OAuth 返回已验证邮箱
- **WHEN** 用户通过 OAuth 注册且提供方返回邮箱已验证
- **THEN** 账号直接视为已验证

### Requirement: 敏感操作实时校验会话
以下操作 MUST 直接以数据库为准校验会话有效性与用户封禁状态，不得使用任何缓存：修改资料与偏好、修改密码 / 邮箱 / 两步验证、删除账号、计费操作、成员与角色管理、创建 API Key、访问 `/admin`。

#### Scenario: 被封禁后立即访问后台
- **WHEN** 管理员封禁某用户，该用户在 10 秒内用旧会话访问 `/admin` 或发起结账
- **THEN** 请求被拒绝

#### Scenario: 普通页面的吊销延迟
- **WHEN** 用户修改密码后，旧会话访问普通应用页面
- **THEN** 旧会话最迟在「Cookie 缓存时长 + 约 60 秒」后失效

#### Scenario: 退出后复用退出前的 Cookie
- **WHEN** 用户退出登录后，有人用退出前复制的完整 Cookie 访问应用页面或发起写入
- **THEN** 退出已删除数据库会话并清掉浏览器 Cookie，应用页面回到登录页，所有受登录保护的写入都被立即拒绝：Better Auth 接口（改资料、改密码等）与全局语言保存返回 401，删除登录账号、删除团队账户、领取注册积分等经会话中间件的入口转到登录页；默认的 `get-session` 在签名会话缓存有效期（5 分钟）内仍可能返回旧会话信息，不作为「旧会话被拒」的判定入口

### Requirement: 平台角色
用户 SHALL 具有平台角色 `user` 或 `admin`；只有 `admin` 能访问 `/admin` 下的页面和接口，其他用户访问时 MUST 返回 404 或 403，且不暴露后台是否存在的细节。

#### Scenario: 普通用户访问后台
- **WHEN** 角色为 `user` 的已登录用户请求 `/admin`
- **THEN** 返回 404 或 403

### Requirement: 认证入口防刷
注册、登录、发送验证码、找回密码 SHALL 在启用 Turnstile 时校验其令牌，并 SHALL 按 IP 与邮箱维度限流；校验验证码、用验证码验证邮箱、用验证码或令牌重置密码的接口 SHALL 同样按 IP 与邮箱维度限流（不要求 Turnstile）。超过限流时 MUST 返回 429 且不执行发送邮件、校验验证码等副作用。应用未使用的验证码独立校验接口 MUST 被禁用。同一验证码的错误尝试次数上限 MUST 在并发请求下仍然有效。

#### Scenario: Turnstile 令牌缺失
- **WHEN** 启用 Turnstile 时，注册请求不带令牌或令牌无效
- **THEN** 请求被拒绝，不创建用户

#### Scenario: 频繁发送验证码
- **WHEN** 同一邮箱在短时间内连续请求发送验证码超过限额
- **THEN** 后续请求返回 429，不再发送邮件

#### Scenario: 并发爆破重置验证码
- **WHEN** 攻击者为受害者邮箱触发找回密码后，从多个 IP 并发提交大量错误验证码
- **THEN** 超过限流的请求返回 429，累计有效尝试不超过验证码的尝试上限，验证码随后失效

#### Scenario: 独立校验接口已禁用
- **WHEN** 请求 `/api/auth/email-otp/check-verification-otp`
- **THEN** 返回 404，不读取或修改验证码

### Requirement: 认证邮件异步发送
验证、验证码、重置密码、邀请邮件 SHALL 通过队列异步发送；发送失败 SHALL 由队列重试，用户请求本身 MUST NOT 因邮件服务暂时不可用而失败。

#### Scenario: 邮件服务暂时不可用
- **WHEN** 用户请求重置密码时邮件服务返回 5xx
- **THEN** 用户请求成功返回，邮件在队列重试后送达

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
