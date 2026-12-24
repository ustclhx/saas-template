# staging-deployment Delta

## MODIFIED Requirements

### Requirement: main 合并后自动部署 staging
main 分支的 CI 检查全部通过后，系统 SHALL 自动按「解析部署资源 → 数据库迁移 → 部署 jobs → 部署主 Worker → 部署前置 Worker」的顺序更新 staging；任一 staging 域名仍归主 Worker，或已归前置但不能逐个证明由前置处理时，SHALL 改为先部署前置 Worker、再部署主 Worker，且每个域名都由本次提交的前置处理之后才部署主 Worker；任一步失败 MUST 停止后续步骤并使流水线失败。资源解析在 staging 允许创建缺失的可自动创建资源，jobs 与主 Worker MUST 使用解析生成的部署配置构建和部署。手动触发的 staging 发布 MUST 同样要求被发布的 main 提交已通过 CI，只有仓库发布阶段为测试阶段，或上线后手动选择紧急修复并填写原因时可以不要求，并 MUST 在流水线摘要中记录绕过类型、原因与触发人。

#### Scenario: 正常发布
- **WHEN** 一个提交合并到 main 且 CI 检查通过
- **THEN** 资源解析成功后，staging 数据库应用该提交包含的全部迁移，随后 jobs-staging、web-staging、web-front-staging 依次部署该提交

#### Scenario: 资源解析失败
- **WHEN** staging 资源解析因缺少 Hyperdrive、名称冲突或令牌权限不足而失败
- **THEN** 不执行迁移，jobs、主 Worker 与前置 Worker 均不部署，staging 继续运行上一版本

#### Scenario: 迁移失败
- **WHEN** staging 迁移执行失败
- **THEN** jobs、主 Worker 与前置 Worker 均不部署，流水线标记失败，staging 继续运行上一版本

#### Scenario: CI 未通过
- **WHEN** main 上某个提交的 CI 检查失败
- **THEN** 不执行 staging 迁移与部署

#### Scenario: 上线后手动触发未通过 CI 的提交
- **WHEN** 发布阶段为上线后，维护者手动触发 staging 发布，该提交 CI 失败且未选择紧急修复
- **THEN** 流水线在迁移前失败

#### Scenario: 首次切换到前置 Worker
- **WHEN** staging 域名仍归主 Worker 时发布含前置 Worker 的提交
- **THEN** 前置 Worker 先部署并接管域名，验证通过后才部署不含闸门的主 Worker

#### Scenario: 主 Worker 未通过健康检查
- **WHEN** 日常发布中主 Worker 部署后健康检查未通过
- **THEN** 流水线失败，前置 Worker 不部署，预渲染页继续由上一版前置 Worker 返回

### Requirement: 部署后确认版本与可用性
前置与主 Worker 都部署后，流水线 SHALL 轮询 `GET /api/health`，直到返回 200、`db.status` 为 `up` 且 `version` 与 `front.version` 都等于本次提交标识；随后 SHALL 核对三个 Worker 的当前版本、staging 域名归前置 Worker、主 Worker 无公开地址；在限定时间内未满足 MUST 使流水线失败。

#### Scenario: 新版本生效
- **WHEN** web-front-staging 与 web-staging 部署完成且数据库可达
- **THEN** 健康检查在限定时间内返回本次提交标识，流水线进入冒烟测试

#### Scenario: 数据库不可达
- **WHEN** 部署完成但健康检查持续返回 503
- **THEN** 流水线在限定时间后失败，日志中不包含连接串或密钥

#### Scenario: 前置仍是旧版本
- **WHEN** 健康检查的 `version` 是本次提交，但 `front.version` 是上一提交
- **THEN** 流水线继续等待，超过时限则失败并指出是前置版本不一致

## ADDED Requirements

### Requirement: 核对主 Worker 运行位置
staging 部署前，流水线 SHALL 只读识别数据库所在地区，并与实测对照表核对主 Worker 配置的运行位置；不一致或对照表没有该地区时 MUST 在迁移前停止并给出实测办法。显式关闭运行位置时 SHALL 跳过该比较。部署后 SHALL 核对 Cloudflare 上的实际设置与配置一致，不一致 MUST 使流水线失败；实际执行机房与数据库往返耗时 SHALL 写入摘要，缺失或偏离时 SHALL 警告。日志 MUST NOT 包含数据库主机名。

#### Scenario: 数据库换了地区
- **WHEN** 数据库迁到另一地区，主 Worker 的运行位置没有更新
- **THEN** 流水线在迁移前失败，指出数据库地区与应核对的配置

#### Scenario: 线上设置与配置不同
- **WHEN** 部署后 Cloudflare 上主 Worker 的运行位置与配置不同
- **THEN** 流水线失败，并列出两者的值
