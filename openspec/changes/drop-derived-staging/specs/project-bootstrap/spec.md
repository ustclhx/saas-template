## ADDED Requirements

### Requirement: 新项目默认不带预发
以 Cloudflare 为目标新建的项目 SHALL 不带预发环境：web 与 jobs 的 Wrangler 配置只有顶层（本地开发）与 `production` 两段，不包含预发发布工作流、预发密钥检查脚本与命令、预发部署脚本、预发冒烟用例与测试项目，也不包含只服务预发的 runbook。生成的项目 SHALL 在不带预发的情况下通过 `pnpm check`、`pnpm typecheck`、`pnpm test` 与构建。`.template-base.json` 的生成参数 SHALL 记录该项目不带预发。新建项目的交互问答与文档 MUST NOT 把开启预发列为可选项；生成器只为同步已有带预发的项目接受开启预发的参数。

#### Scenario: 新建 Cloudflare 项目
- **WHEN** 以 `--name acme --domain acme.example` 新建 Cloudflare 项目
- **THEN** 两份 wrangler 配置都没有 `env.staging`，副本中没有 `.github/workflows/deploy-staging.yml`、`scripts/staging/check-secrets.mjs`、`apps/web/e2e/staging/` 与 `deploy:staging`、`staging:check-secrets` 命令，`.template-base.json` 的参数记录不带预发，`pnpm check` 通过

#### Scenario: 新项目的上线说明
- **WHEN** 打开新项目的 `PROJECT_SETUP.md` 与 `docs/create-project.md`
- **THEN** 只出现正式环境的资源、密钥与 GitHub `production` environment，并指向本地演示与「正式环境首次上线核对」清单（首次正式发布在测试阶段进行，核对完再切上线），不出现预发地址、预发密钥或 `--env staging`

#### Scenario: 为已有带预发项目重新生成
- **WHEN** template-sync 以「带预发」参数调用生成器
- **THEN** 生成结果与本 change 之前相同，包含预发配置、工作流与脚本

## MODIFIED Requirements

### Requirement: 基础设施与密钥清单
脚本 SHALL 根据所选功能输出需要创建的 Cloudflare 资源、外部服务账号与密钥列表，并为本地开发生成根目录 `.env.example` 与 app 认证用 `.dev.vars.example`；这些模板 SHALL 只包含键名、占位符或非敏感默认值，不包含模板仓库本地配置的真实值。Cloudflare 目标的清单 SHALL 区分由部署资源解析自动查找或创建的资源（KV、R2 桶、队列）与仍需人工提供的资源（Hyperdrive 的数据库连接、自定义域名、Turnstile 站点），并给出运行资源解析计划的命令。不带预发的项目，清单 SHALL 只列正式环境，资源计划命令使用 `--env production`，并写明首次正式发布前需在本机显式创建正式资源。

#### Scenario: 关闭视频功能
- **WHEN** 创建时关闭图片与视频功能
- **THEN** 输出的清单中不包含媒体服务商密钥与 Workflow 相关资源

#### Scenario: Cloudflare 项目的资源清单
- **WHEN** 以 Cloudflare 为目标新建项目
- **THEN** 清单把 KV、R2 桶与队列列为可自动解析，把 Hyperdrive 列为需提供连接串，给出 `--env production` 的只读资源计划命令与首次显式创建的命令；生成的 wrangler 配置中 production 的资源 ID 为可识别的占位值

### Requirement: staging 地址不沿用生产域名
带预发的项目，生成器 MUST NOT 把生产域名写入 staging 的 APP_URL，默认 SHALL 写入 `https://staging.<域名>` 并由清单提示替换。不带预发的项目不生成 staging 地址。

#### Scenario: 生成后的 staging 地址
- **WHEN** 以「带预发」参数和 `--domain acme.example` 生成
- **THEN** staging 的 APP_URL 为 `https://staging.acme.example`，生产为 `https://acme.example`

#### Scenario: 新项目没有 staging 地址
- **WHEN** 以 `--domain acme.example` 新建项目
- **THEN** 配置中只有生产 APP_URL `https://acme.example`，没有任何 `staging.` 地址
