## MODIFIED Requirements

### Requirement: 举报
访客与登录用户 SHALL 能在作品页举报作品（选择原因，可附说明）。未登录举报 MUST 通过人机验证；人机验证服务不可用时 MUST 拒绝举报并返回可与验证失败区分的错误码 `TURNSTILE_UNAVAILABLE`。同一举报人（登录用户或匿名网络标识）对同一作品 MUST 只计一次；举报接口 SHALL 限流。匿名网络标识 MUST 以不可逆方式存储。

#### Scenario: 重复举报
- **WHEN** 同一访客对同一作品举报两次
- **THEN** 第二次返回成功但不增加举报数

#### Scenario: 匿名举报未通过验证
- **WHEN** 未登录访客提交举报但人机验证失败
- **THEN** 举报被拒绝

#### Scenario: 匿名举报时验证服务不可用
- **WHEN** 未登录访客提交举报，人机验证服务超时、连接失败或返回非 2xx
- **THEN** 返回 503 `TURNSTILE_UNAVAILABLE`，举报不计数，对话框提示验证服务暂时不可用并换新令牌供重试
