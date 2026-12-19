## ADDED Requirements

### Requirement: 预发的适用范围
本规范中的 staging 发布 SHALL 只适用于模板仓库自身以及保留预发的已有衍生项目。模板仓库 MUST 保留预发发布工作流，模板发版门槛继续要求发版提交的 staging 发布成功。新生成的衍生项目不带预发，其发布前验证由本地演示与正式环境首次上线核对承担。

#### Scenario: 模板仓库缺少预发工作流
- **WHEN** 模板仓库的合并请求删除 `.github/workflows/deploy-staging.yml`
- **THEN** `pnpm check` 中的工作流守卫失败，提示模板必须保留预发

#### Scenario: 新衍生项目
- **WHEN** 新生成的衍生项目合并到 main
- **THEN** 不触发任何 staging 发布，main CI 通过后可直接按正式发布流程打 tag
