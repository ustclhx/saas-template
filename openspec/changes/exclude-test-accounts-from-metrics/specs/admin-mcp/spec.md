## ADDED Requirements

### Requirement: 测试账号工具
`users.search` 与 `users.get` SHALL 返回每个账号的测试标记与是否计入统计，`users.search` SHALL 支持按测试标记筛选。`users.set_test_account` SHALL 需要 `admin:write`，一次标记或取消最多 100 个账号，支持 `dryRun` 预览，返回每个账号的新旧值；任一账号不存在时 MUST 整批不写。它只影响统计、可以撤回，SHALL 直接执行，不需要管理员确认；每个账号的变化 MUST 写审计。

#### Scenario: 按域名补标
- **WHEN** agent 用 `users.search` 搜到某测试域名下的 30 个账号，再用 `users.set_test_account` 标记
- **THEN** 30 个账号都被标记，审计有 30 条记录，当晚统计按新口径重算

#### Scenario: 含不存在的账号
- **WHEN** 传入的 ID 里有一个不存在
- **THEN** 返回错误指出这个 ID，其余账号也不被修改

#### Scenario: 只读令牌
- **WHEN** 只有 `admin:read` 的令牌调用 `users.set_test_account`
- **THEN** 调用被拒绝
