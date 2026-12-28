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
