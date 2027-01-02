# admin-mcp Specification

## Purpose
管理员通过个人 API 令牌经远程 MCP 端点读取后台数据、以 dryRun 预览并写入运行时设置与 AI 模型配置；每次调用以 via=mcp 记入审计，令牌可设有效期并随时吊销。

## Requirements

### Requirement: 管理员 API 令牌管理
平台管理员 SHALL 能在后台为自己创建、命名、查看与吊销 API 令牌。创建时 MUST 选择 scope（`admin:read`，可附加 `admin:write`）并设置过期时间（默认 90 天，最长 365 天）。令牌完整值 MUST 只在创建时显示一次，之后只显示前缀、名称、scope、过期时间与最近使用时间。数据库 MUST 只保存令牌哈希。创建与吊销 SHALL 写审计。管理员只能看到和吊销自己的令牌。已吊销或已过期的令牌 SHALL 在列表中置灰保留 30 天，之后不再显示（数据行保留）。

#### Scenario: 创建后刷新
- **WHEN** 管理员创建令牌后刷新页面
- **THEN** 只能看到令牌前缀与元数据，无法再次查看完整值

#### Scenario: 非管理员访问
- **WHEN** 普通用户访问令牌管理页或调用其接口
- **THEN** 返回与其他后台页面一致的 404

### Requirement: 令牌校验
MCP 端点 SHALL 对每次请求校验 `Authorization: Bearer` 令牌：哈希匹配、未吊销、未过期，且所属用户此刻仍是未封禁的平台管理员（实时查询，不缓存权限）。任一条件不满足 MUST 返回 401，不区分具体原因。成功使用 SHALL 更新最近使用时间（同一令牌每分钟最多写一次）。令牌 MUST NOT 能用于网页登录或其他 API。

#### Scenario: 管理员被降级
- **WHEN** 令牌所属用户被降为普通用户后再用该令牌调用 MCP
- **THEN** 返回 401

#### Scenario: 令牌已吊销
- **WHEN** 使用已吊销或已过期的令牌调用
- **THEN** 返回 401

### Requirement: MCP 端点协议
插件启用时，系统 SHALL 在 `/api/admin/mcp` 提供无会话的 MCP Streamable HTTP 端点，支持 initialize、tools/list、tools/call。端点 MUST 每令牌限流、限制请求体大小，响应 MUST 带 `Cache-Control: no-store` 与 `X-Robots-Tag: noindex`。错误 MUST 映射为 MCP 错误结果，不包含堆栈、SQL 或密钥。插件未启用时该路径 MUST 返回 404。

#### Scenario: 用 MCP 客户端连接
- **WHEN** 管理员在 Claude Code 中以 HTTP 传输与 Bearer 头添加该端点
- **THEN** 客户端完成 initialize 并列出工具

#### Scenario: 超出限流
- **WHEN** 同一令牌在一分钟内的请求超过限额
- **THEN** 返回 429，不执行工具

### Requirement: 工具与 scope
`admin:read` 令牌 SHALL 只能调用只读工具：运行时设置读取与列表、AI 模型列表、功能模型、用户搜索与详情、空间列表、订单列表、积分流水、审计列表、业务指标、待确认记录查询。写工具 `settings.set`、`models.update`、`credits.adjust`（空间积分增加或收回批次）与 `refunds.review`（审核已有退款申请）MUST 需要 `admin:write`。读工具返回的字段 MUST 不超出后台页面本来展示的范围（积分流水另返回所属批次 `grantId` 与应用写入的用途标识 `purpose`，没有时为 null），分页与后台列表一致。命中敏感操作清单的写工具调用 MUST 经管理员确认后才执行。系统 MUST NOT 提供删除或封禁用户、模拟登录、创建管理员令牌、退款审核以外的支付平台写操作的工具。

#### Scenario: 只读令牌调用写工具
- **WHEN** 只有 `admin:read` 的令牌调用 `settings.set`
- **THEN** 返回权限错误，设置不变，审计记录该次被拒的调用

#### Scenario: 调用退款审核
- **WHEN** 持有 `admin:write` 的令牌调用 `refunds.review` 以部分金额通过某退款申请
- **THEN** 返回 `needs_owner_confirm`，退款申请状态不变，直到管理员在后台确认

### Requirement: 写工具与 dryRun
`settings.set` SHALL 按设置定义校验后写入任意已登记的运行时设置，写入后清除该项缓存（与后台保存一致），返回新旧值。`models.update` SHALL 复用后台模型管理的校验，修改模型的启用状态、参数与定价。写入密钥类设置或修改定价时，两者 SHALL 返回 `needs_owner_confirm`，经管理员确认后才写入；其余改动直接写入。写工具 SHALL 支持 `dryRun: true`：校验并返回将写入的新旧值（密钥脱敏），但 MUST NOT 落库、清缓存或创建待确认记录。写工具 MUST 经与后台相同的 `adminAction` 包装与敏感操作清单执行。

#### Scenario: 先预览再写入
- **WHEN** agent 以 `dryRun: true` 调用 `settings.set` 修改普通设置，确认后再以 `dryRun: false` 调用
- **THEN** 第一次返回新旧值且数据库不变，第二次写入并返回相同的新旧值

#### Scenario: 非法取值
- **WHEN** `settings.set` 的值不符合该设置项的 schema
- **THEN** 返回校验错误，设置不变

#### Scenario: 写密钥类设置
- **WHEN** agent 以 `dryRun: false` 调用 `settings.set` 写入 `operations.telegramBotToken`
- **THEN** 返回 `needs_owner_confirm`，设置不变，直到令牌所属管理员在后台确认

#### Scenario: 只改模型启停
- **WHEN** agent 调用 `models.update` 只停用某模型
- **THEN** 直接写入并返回新旧值，不需要确认

### Requirement: 调用审计
每次 tools/call（包括只读与被拒绝的调用）SHALL 写一条审计：操作人为令牌所属管理员，`meta` 含 `via: 'mcp'`、令牌 id、工具名、参数摘要与结果（成功或错误码）。参数摘要中密钥类设置的值 MUST 脱敏。写工具的审计 MUST 与业务写入同事务，并与后台保存使用相同的新旧值格式。

#### Scenario: 后台查看 MCP 操作
- **WHEN** 管理员在后台审计页按动作筛选
- **THEN** 能看到 MCP 调用记录及其令牌、工具名与新旧值

### Requirement: 密钥不出端点
读取运行时设置时，被定义为密钥的设置项 SHALL 只返回「已设置 / 未设置」；任何工具 MUST NOT 返回令牌哈希、Provider API 密钥或 Worker 密钥。

#### Scenario: 读取运营通知令牌
- **WHEN** 调用 `settings.get` 读取 `operations.telegramBotToken`
- **THEN** 只返回是否已设置，不返回值

### Requirement: 插件提供的工具
已启用插件 SHALL 能向管理员 MCP 端点注册工具；插件工具 MUST 与内置工具遵循同样的 scope 划分（只读工具需 `admin:read`，写工具需 `admin:write`）、调用审计、`dryRun` 与敏感写入的确认执行规则，名称 MUST 以插件 id 为前缀且不与已有工具重名。插件未启用时其工具 MUST NOT 出现在工具列表中。

#### Scenario: studio 审核工具
- **WHEN** 启用 studio 的站点用 `admin:write` 令牌调用作品下架工具并附原因
- **THEN** 作品被下架，审计记录 `via=mcp`

#### Scenario: 只读令牌
- **WHEN** 只有 `admin:read` 的令牌调用作品下架工具
- **THEN** 返回权限错误，作品状态不变

#### Scenario: 插件未启用
- **WHEN** 项目未启用 studio
- **THEN** `tools/list` 中没有 studio 前缀的工具

### Requirement: 测试账号工具
`users.search` 与 `users.get` SHALL 返回每个账号的测试标记与是否计入统计，`users.search` SHALL 支持按测试标记筛选，并 SHALL 支持按邮箱域名找账号：只匹配域名等于它或是它子域的邮箱（与注册时自动标记同一规范化规则），MUST NOT 匹配姓名或只是前缀相同的其他域名。账号 ID 的大小写 MUST NOT 影响结果。`users.set_test_account` SHALL 需要 `admin:write`，一次标记或取消最多 100 个账号，支持 `dryRun` 预览，返回每个账号的新旧值；任一账号不存在时 MUST 整批不写。它只影响统计、可以撤回，SHALL 直接执行，不需要管理员确认；每个账号的变化 MUST 写审计。

#### Scenario: 按域名补标
- **WHEN** agent 用 `users.search` 按邮箱域名翻完全部结果、得到某测试域名及其子域下的 30 个账号，再用 `users.set_test_account` 标记
- **THEN** 30 个账号都被标记，审计有 30 条记录，当晚统计按新口径重算

#### Scenario: 前缀相同的域名
- **WHEN** agent 按 `lab.example` 找账号，库里另有 `a@mylab.example` 和姓名里含 `lab.example` 的账号
- **THEN** 这两个账号不在结果里

#### Scenario: 含不存在的账号
- **WHEN** 传入的 ID 里有一个不存在
- **THEN** 返回错误指出这个 ID，其余账号也不被修改

#### Scenario: 只读令牌
- **WHEN** 只有 `admin:read` 的令牌调用 `users.set_test_account`
- **THEN** 调用被拒绝

### Requirement: 工具与参数说明完整且与文档一致
每个注册的 MCP 工具 SHALL 提供完整的一句以上说明，每个输入参数 SHALL 在 `tools/list` 返回的 inputSchema 中带非空说明。`docs/admin-mcp.md` 的工具清单 MUST 与实际注册的工具在名称、所需 scope、参数名及是否可选上一致。新增或改动工具能力的变更 MUST 在同一 PR 中更新说明与文档；不一致时 CI SHALL 失败。

#### Scenario: 新增参数未写说明
- **WHEN** 开发者给工具新增一个输入参数但没有写说明
- **THEN** 类型检查失败

#### Scenario: 文档漏登记新工具
- **WHEN** 新注册了一个工具但 `docs/admin-mcp.md` 工具表中没有对应行
- **THEN** 守卫测试失败

#### Scenario: 客户端读取参数说明
- **WHEN** MCP 客户端调用 `tools/list`
- **THEN** 每个工具的每个参数都带有说明文字
