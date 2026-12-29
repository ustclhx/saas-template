# release-site-isolation Delta

## MODIFIED Requirements

### Requirement: 部署后站点归属门禁
staging 与生产部署后 SHALL 校验 sitemap（含子地图）、robots、`llms.txt`、canonical、hreflang、`og:url`、favicon 的地址都属于当前环境 APP_URL 且可访问；任一不符 MUST 使部署流程失败。必须存在的地址返回 404 时 SHALL 在总时限内重试，避免新文件还没传到所有机房就判失败；到时限仍是 404 MUST 失败。

#### Scenario: sitemap 指向他站
- **WHEN** `sitemap.xml` 的 `<loc>` 指向 `https://derived.example/sitemap/en.xml`
- **THEN** 门禁失败并指出该地址

#### Scenario: 子地图 404
- **WHEN** 站点地图索引列出的子地图在总时限内一直返回 404
- **THEN** 门禁失败

#### Scenario: favicon 缺失
- **WHEN** `/favicon.ico` 在总时限内一直返回 404
- **THEN** 门禁失败

#### Scenario: 静态文件刚换归属
- **WHEN** `/favicon.ico` 先返回 404，总时限内恢复为 200
- **THEN** 门禁通过

#### Scenario: 部署地址与配置不一致
- **WHEN** 被检查的地址与该环境配置的 APP_URL 不同源
- **THEN** 门禁失败

### Requirement: 静态配置检查
`pnpm check` SHALL 拒绝 staging 与生产共用 `APP_URL`、`PLAUSIBLE_DOMAIN` 或站点映射中任一 site 的配置，并拒绝同一环境的 web 与 jobs 站点变量（含站点映射）不一致的配置，以及无法解析的站点映射。配置中没有 `env.staging` 时，检查 MUST NOT 因缺少 staging 而失败，改为要求 `env.production` 的绑定名集合与顶层（本地开发）配置一致；生产禁用变量、限流计数绑定指向同环境的计数 Worker、不得声明平台原生限流绑定、Cron 档位等其余规则照常适用。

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

#### Scenario: 声明了平台原生限流绑定
- **WHEN** web 或 jobs 的任一环境声明 `ratelimits`
- **THEN** 检查失败，并指出改用统一的限流入口
