## MODIFIED Requirements

### Requirement: 敏感操作实时校验会话
以下操作 MUST 直接以数据库为准校验会话有效性与用户封禁状态，不得使用任何缓存：修改密码 / 邮箱 / 两步验证、删除账号、计费操作、成员与角色管理、创建 API Key、访问 `/admin`。

#### Scenario: 被封禁后立即访问后台
- **WHEN** 管理员封禁某用户，该用户在 10 秒内用旧会话访问 `/admin` 或发起结账
- **THEN** 请求被拒绝

#### Scenario: 普通页面的吊销延迟
- **WHEN** 用户修改密码后，旧会话访问应用页面或普通 Better Auth 接口
- **THEN** 应用页面按数据库立即拒绝；仍带有效签名 Cookie 缓存的普通 Better Auth 接口最迟在 Cookie 缓存时长（约五分钟）后拒绝

## ADDED Requirements

### Requirement: 会话缓存以数据库为准
KV 中的会话副本 SHALL 在数据库中仍有对应会话时才被采信；数据库中没有时 MUST 按未命中处理并删除副本，数据库不可达时 MUST NOT 放行。已从数据库删除的会话 MUST NOT 因 KV 副本被续期。只有 KV 命中会话副本时才查库，未携带会话的请求 MUST NOT 因此增加查库。

#### Scenario: 删号时清缓存失败
- **WHEN** 账号删除后清 KV 失败，KV 中仍有该会话副本，之后有人带着旧会话访问取会话等 Better Auth 接口，包括跨过续期点时
- **THEN** 请求取不到会话，副本的到期时间不被延长

#### Scenario: 封号或撤销全部会话时清缓存失败
- **WHEN** 管理员封号或用户撤销全部会话后清 KV 失败，被撤销的会话副本仍在 KV 中
- **THEN** 这些副本取不到会话、跨过续期点也不被续长，会话列表、改用户名、列出空间等只看缓存的接口同样拒绝

#### Scenario: 数据库短暂不可达
- **WHEN** 数据库不可达时，Cookie 缓存已过期或请求跳过 Cookie 缓存的用户请求取会话
- **THEN** 返回服务端错误，不给出会话，不清 Cookie，KV 副本保留，数据库恢复后照常

#### Scenario: 访客请求
- **WHEN** 未携带会话 Cookie 的访客请求取会话
- **THEN** 不产生任何查库
