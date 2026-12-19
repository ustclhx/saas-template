## MODIFIED Requirements

### Requirement: 插件绑定一致性检查
`pnpm check` SHALL 检查启用插件声明的 Cloudflare 绑定在 web 与 jobs 的 wrangler 配置各环境中都存在且种类一致，并 MUST 在 wrangler 引用了未启用插件的类时失败。检查范围为顶层、`env.production` 与配置中实际存在的其他环境；配置没有 `env.staging` 时 MUST NOT 因此报缺少绑定。

#### Scenario: 缺少绑定
- **WHEN** 启用插件需要某 Durable Object 绑定，而 wrangler 的 production 环境缺少它
- **THEN** `pnpm check` 失败并指出文件、环境与绑定名

#### Scenario: 引用未启用插件
- **WHEN** wrangler 仍保留已停用插件的 Workflow 绑定
- **THEN** `pnpm check` 失败并提示删除该绑定

#### Scenario: 不带预发的配置
- **WHEN** web 与 jobs 的 wrangler 配置没有 `env.staging`，顶层与 production 都声明了启用插件需要的绑定
- **THEN** 插件绑定检查通过
