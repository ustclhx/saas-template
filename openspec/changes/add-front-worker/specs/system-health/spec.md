# system-health Delta

## MODIFIED Requirements

### Requirement: 健康检查端点
系统 SHALL 提供无需认证的 GET /api/health，包含数据库耗时与构建期确定的版本。Cloudflare 保留数据库可达时 200、不可达时 503，CI 完整 SHA、本地短 SHA/无 Git 回退包版本的兼容行为；Node 本地/CI/镜像均 MUST 使用完整 git SHA，必需依赖不可用返回 503。所有响应 MUST 脱敏且包含 version。Cloudflare 响应 SHALL 另含主 Worker 版本 ID（`workerVersionId`，来自 version_metadata 绑定）；请求经前置 Worker 转来时 SHALL 另含 `front`，只有前置的构建版本 `version` 与 Worker 版本 ID `workerVersionId`；没有经过前置时 `front` SHALL 为 `null`。访客传入的前置版本头 MUST 被前置 Worker 覆盖。响应 SHALL 另含 `pricing.pages`。响应 MUST NOT 包含版本 tag、时间等其他元数据。（O2）

#### Scenario: 数据库正常
- **WHEN** 探活请求 Cloudflare health 且数据库可达
- **THEN** 返回 200，包含 db.latencyMs 与 version

#### Scenario: 确认域名由前置处理
- **WHEN** 健康请求经前置 Worker 到达，包括主 Worker 返回任何状态、转发主 Worker 失败，或前置自己跳转
- **THEN** 响应带 `x-front-commit` 头，值只有前置的构建提交，并覆盖访客、主 Worker 或项目钩子给出的同名值；响应为 `cache-control: no-store`

#### Scenario: 前置自身出错
- **WHEN** 健康请求经前置 Worker 到达，前置自己出错并返回 500，例如项目闸门抛错
- **THEN** 响应不带 `x-front-commit`，并为 `cache-control: no-store`，发布流程据此先修前置

#### Scenario: 数据库不可达
- **WHEN** 数据库连接失败或超过 5 秒探测上限
- **THEN** 返回 503 并标明数据库不可用，不泄露连接串或主机名

#### Scenario: 区分部署版本
- **WHEN** CI 以完整 commit SHA 构建并部署 web
- **THEN** health 无论 200 或 503 的 version 都等于该完整 SHA

#### Scenario: Node 本地完整版本
- **WHEN** 在本地 Git checkout 构建 Node web 或从归档显式提供合法完整 APP_VERSION
- **THEN** health version 为完整 40 位 SHA，不能回退短 SHA 或包版本

#### Scenario: 经前置 Worker 访问
- **WHEN** 访客带伪造的前置版本头请求 Cloudflare health
- **THEN** 响应的 `front` 为实际前置 Worker 的版本，不含伪造值

#### Scenario: 没有经过前置 Worker
- **WHEN** 本地开发或尚未切换的环境直接请求主 Worker 的 health
- **THEN** `front` 为 `null`

#### Scenario: 列出定价页地址
- **WHEN** 请求 health，数据库可达或不可达
- **THEN** `pricing.pages` 列出请求所用域名下各语言定价页的地址与语言；没有定价页（关闭计费且没开预告价格，或关闭营销页）时为空数组，发布后检查据此写明跳过

#### Scenario: 自托管
- **WHEN** 请求 Node 目标的 health
- **THEN** 响应不含 `front`
