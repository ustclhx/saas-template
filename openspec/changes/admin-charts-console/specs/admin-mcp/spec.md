## MODIFIED Requirements

### Requirement: 工具与 scope
`admin:read` 令牌 SHALL 只能调用只读工具：运行时设置读取与列表、AI 模型列表、功能模型、用户搜索与详情、空间列表、订单列表、积分流水、审计列表、业务指标、概况数据（与后台概况同一份，不含个人信息）、待处理计数。订单列表 SHALL 支持按邮箱或编号搜索、按状态筛选、按时间或金额排序，每行带付款人邮箱与创建时间；新增参数均为可选，不传时行为与原来一致。写工具 `settings.set` 与 `models.update` MUST 需要 `admin:write`。读工具返回的字段 MUST 不超出后台页面本来展示的范围（积分流水另返回所属批次 `grantId` 与应用写入的用途标识 `purpose`，没有时为 null），分页与后台列表一致。系统 MUST NOT 提供退款、删除或封禁用户、积分调整、支付平台写操作、模拟登录的工具。

#### Scenario: 只读令牌调用写工具
- **WHEN** 只有 `admin:read` 的令牌调用 `settings.set`
- **THEN** 返回权限错误，设置不变，审计记录该次被拒的调用

#### Scenario: 读取概况数据
- **WHEN** `admin:read` 令牌调用 `metrics.dashboard` 并传 `range: 30`
- **THEN** 返回与后台概况近 30 天一致的数字、按天序列、漏斗、留存与数据截止时间，不含任何邮箱或用户编号

#### Scenario: 旧调用方式
- **WHEN** 调用方按原参数调用 `orders.list`
- **THEN** 返回的行与原来一致，只多出 `payerEmail` 与 `createdAt` 字段
