## MODIFIED Requirements

### Requirement: 生产发布由 tag 触发并只发布已验证的提交
生产发布 SHALL 只由推送到 main 历史上提交的版本 tag 触发（回滚与紧急修复可对版本 tag 手动触发），并 MUST 经 GitHub `production` environment 审批后才获得生产凭据。仓库带预发发布流水线时（模板与保留预发的项目），被发布的提交 MUST 已成功完成 staging 发布；不带预发的项目不要求 staging 发布。被发布的提交 MUST 已在 main 上通过 CI；只有以下两种情况可以不要求 CI 通过：仓库发布阶段为测试阶段，或发布阶段为上线后、手动触发并选择紧急修复且填写原因。不满足条件时流水线 MUST 在执行任何迁移前失败。每次不要求 CI 的发布 MUST 在流水线摘要中记录绕过类型、原因与触发人。

#### Scenario: 已验证提交发布
- **WHEN** 对一个已通过 CI 的 main 提交推送版本 tag（仓库带预发时该提交 staging 发布也已成功），并由审批人批准
- **THEN** 流水线开始生产迁移与部署

#### Scenario: 未在 staging 验证的提交
- **WHEN** 仓库带预发发布流水线，版本 tag 指向的提交没有成功的 staging 发布记录，或不在 main 历史上
- **THEN** 流水线失败，生产数据库与 Worker 均不变

#### Scenario: 不带预发的项目
- **WHEN** 仓库没有预发发布流水线，版本 tag 指向 main 上已通过 CI 的提交，并由审批人批准
- **THEN** 流水线不查询 staging 记录，直接开始生产迁移与部署

#### Scenario: 不带预发的项目发布不在 main 上的提交
- **WHEN** 仓库没有预发发布流水线，版本 tag 指向的提交不在 main 历史上
- **THEN** 流水线在迁移前失败

#### Scenario: 未获审批
- **WHEN** 版本 tag 已推送但 production environment 审批未通过
- **THEN** 流水线不获取生产凭据，也不执行迁移或部署

#### Scenario: 上线后 CI 失败的提交
- **WHEN** 发布阶段为上线后，版本 tag 指向的提交 CI 失败，且不是手动触发的紧急修复
- **THEN** 流水线在迁移前失败

#### Scenario: 上线后紧急修复
- **WHEN** 发布阶段为上线后，维护者对 CI 未完成的提交手动触发生产发布，选择紧急修复并填写原因
- **THEN** 流水线不要求 CI，仍要求审批（仓库带预发时仍要求 staging 发布成功），并在摘要中记录绕过原因与触发人

#### Scenario: 测试阶段发布
- **WHEN** 发布阶段为测试阶段，版本 tag 指向的提交 CI 未通过（仓库带预发时 staging 发布成功）
- **THEN** 流水线继续，并在摘要中记录本次未要求 CI

### Requirement: 生产与 staging 凭据和资源隔离
生产 MUST 使用独立的 Neon 项目、Hyperdrive、KV、Queues、Workflows、R2 与限流命名空间；仓库带预发时 MUST NOT 复用 staging 的数据库、资源 ID 或 secrets。生产迁移凭据 MUST 只存在于 `production` environment，PR 流水线与 staging 流水线（如有）MUST NOT 获得。

#### Scenario: PR 流水线
- **WHEN** 一个 PR 或 main → staging 发布运行
- **THEN** 其作业环境中不存在生产数据库凭据，也无法部署生产 Worker

#### Scenario: 不带预发项目的 PR 流水线
- **WHEN** 不带预发的项目运行 PR 或 main CI
- **THEN** 其作业环境中不存在生产数据库凭据，也无法部署生产 Worker
