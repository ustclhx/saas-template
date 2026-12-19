## ADDED Requirements

### Requirement: 同步不删除已有项目的预发
基准记录中没有预发参数的项目 SHALL 按「带预发」重新生成基准副本与目标副本，使同步结果保留并更新其预发配置、工作流与脚本；记录为不带预发的项目两份副本都不带预发。同步 MUST NOT 因模板改为新项目默认不带预发而删除已有项目的预发文件。基准推断 SHALL 根据副本中是否存在预发发布工作流还原该参数。

#### Scenario: 老项目同步这一版
- **WHEN** 基准记录没有预发参数、带预发的项目同步到包含本 change 的模板版本
- **THEN** 同步分支上 `env.staging`、`deploy-staging.yml` 与预发脚本仍在，模板对这些文件的更新按三方合并采纳

#### Scenario: 新项目同步后续版本
- **WHEN** 记录为不带预发的项目同步到更新的模板版本
- **THEN** 同步不引入任何预发配置、工作流或脚本

#### Scenario: 推断带预发的旧副本
- **WHEN** 对含 `.github/workflows/deploy-staging.yml` 的无记录副本运行基准推断
- **THEN** 还原的参数为带预发
