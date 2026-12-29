# project-bootstrap Delta

## ADDED Requirements

### Requirement: 生成前置 Worker 配置
生成器 SHALL 为 Cloudflare 项目写出前置 Worker 配置，前置名称由项目的 web Worker 名推出，自定义域名只写在前置配置中，前置的绑定指向同一环境的主 Worker。主 Worker 的运行位置 SHALL 写成占位值，由项目按数据库所在地填写，MUST NOT 沿用模板的地区；占位值 SHALL 通过合并前检查，并 MUST 在发布前被拦住。项目不带预发时 MUST NOT 留下预发前置配置。自托管项目 MUST NOT 带前置 Worker 的源码、配置、预算与部署步骤。模板同步 SHALL 保留项目已有的前置钩子、名称、域名、运行位置与预算值。

#### Scenario: 新建 Cloudflare 项目
- **WHEN** 以默认选项生成名为 acme 的 Cloudflare 项目
- **THEN** 生产主 Worker 为 `acme-web-production` 且无公开地址，生产前置为 `acme-web-front-production` 并持有项目域名，配置中没有预发前置

#### Scenario: 新项目未填写运行位置
- **WHEN** 新建的 Cloudflare 项目还没有按数据库所在地填写运行位置就发布
- **THEN** 发布在迁移前失败，并指出要填写的字段与对照表

#### Scenario: 新建自托管项目
- **WHEN** 生成自托管项目
- **THEN** 项目中没有前置 Worker 文件，类型检查、测试与 Node 构建通过

#### Scenario: 同步已有闸门的项目
- **WHEN** 已改动旧闸门文件的衍生项目同步到该版本
- **THEN** 同步结果把旧闸门列为须人工迁移的冲突，不静默丢弃项目规则

### Requirement: 生成限流计数 Worker 配置
生成器 SHALL 为项目写出限流计数 Worker 的配置，名称由项目的 web Worker 名推出，各环境互不相同，主 Worker 同一环境的计数绑定 MUST 指向它。生成的配置 MUST NOT 含需要人工分配或核对的限流编号。

#### Scenario: 同账号两个项目
- **WHEN** 以名称 `acme` 与 `globex` 分别生成项目
- **THEN** 两个项目的计数 Worker 名称不同，计数互不影响，`acme` 正式环境的主 Worker 绑定 `acme-web-limiter-production`

#### Scenario: 已有项目同步到该版本
- **WHEN** 使用模板默认限流绑定的项目同步到该版本
- **THEN** 旧的限流绑定被移除，新增计数 Worker 配置且主 Worker 的绑定指向它，主 Worker 写明的账号一并带过去

## REMOVED Requirements

### Requirement: 限流命名空间按项目分配
**Reason**: 平台原生限流绑定按运行实例各自计数，主 Worker 放到数据库旁边后拦不住，改为独立计数 Worker，不再有需要分配的命名空间编号。
**Migration**: 同步后删除 `ratelimits`；计数 Worker 随发布自动创建，不需要登记或核对号段。
