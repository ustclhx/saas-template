## MODIFIED Requirements

### Requirement: 静态配置检查
`pnpm check` SHALL 拒绝 staging 与生产共用 `APP_URL`、`PLAUSIBLE_DOMAIN` 或站点映射中任一 site 的配置，并拒绝同一环境的 web 与 jobs 站点变量（含站点映射）不一致的配置，以及无法解析的站点映射。配置中没有 `env.staging` 时，检查 MUST NOT 因缺少 staging 而失败，改为要求 `env.production` 的绑定名集合与顶层（本地开发）配置一致；生产禁用变量、必需限流绑定与 namespace 互异、Cron 档位等其余规则照常适用。

#### Scenario: staging 复用生产域名
- **WHEN** `env.staging.vars.APP_URL` 等于 `env.production.vars.APP_URL`
- **THEN** 检查失败

#### Scenario: staging 映射到生产 site
- **WHEN** staging 的站点映射中有一个 site 与生产的映射或默认 site 相同
- **THEN** 检查失败

#### Scenario: 映射格式错误
- **WHEN** 站点映射中某一项缺少 `=` 或域名为空
- **THEN** 检查失败

#### Scenario: 不带预发的配置
- **WHEN** web 与 jobs 的配置都只有顶层与 `env.production`，两者绑定名一致且没有生产禁用变量
- **THEN** 检查通过

#### Scenario: 不带预发时正式环境漏声明绑定
- **WHEN** 配置没有 `env.staging`，顶层声明了某个绑定（例如 `CF_VERSION_METADATA` 或某个队列）而 `env.production` 没有
- **THEN** 检查失败并指出 production 缺少的绑定名
