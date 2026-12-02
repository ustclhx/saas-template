## Why

增长官 bot 读每个站的数据要用五样东西：管理员 MCP 只读令牌、Plausible 站点（含目标与自定义属性）、pvuv.ai 站点、
Google Search Console 与 Bing Webmaster 的已验证资源，以及一份记录这些标识的清单。现在它们都靠手工在各个后台点出来，
新站上线时容易漏，衍生项目之间的做法也不一致。主人 2026-12-02 同意把这一步做成建站流程里的自动步骤，
其中只读管理员令牌可以自动签发，不需要每次确认。

## What Changes

- 新增总命令 `pnpm growth:provision`（实现时可调整名字），把下面五步串起来。命令可以重复执行，默认只输出计划，
  加 `--apply` 才真正写入。每一步可以用 `--only` / `--skip` 单独运行或跳过。某一步缺凭据时，计划中写明缺哪一项，
  这一步记为「阻塞」，其他步骤照常执行。
  1. **管理员 MCP 只读令牌**：直连目标环境数据库，以引导管理员的身份签发只含 `admin:read` 的令牌，同一事务写审计。
     令牌不打印，直接写进本机 macOS 钥匙串。支持轮换：签新令牌，用新令牌调用 `ping` 验证，成功后吊销旧令牌。
  2. **Plausible 社区版**：经 SSH 在 stats 服务器上执行 `bin/plausible rpc`，调用核对过的 v3.2.1 核心函数，
     幂等地创建生产与 staging site、`docs/analytics.md` §4 列出的目标和自定义属性。
  3. **pvuv.ai**：调用 `POST /v1/sites`，按域名建站或取回已有站点。
  4. **GSC 与 Bing**：Google 通过 Site Verification API 取得 DNS TXT 值，用 Cloudflare API 写入 TXT 记录，验证后通过
     Search Console API 添加 `sc-domain:` 资源并提交站点地图。Bing 通过 Webmaster API 添加站点、验证、提交站点地图。
     最后串上已有的 IndexNow 提交。
  5. **标识清单**：输出一份 JSON 和 Markdown 清单，只列标识（端点、钥匙串条目名、site id、资源名），不含任何密钥，
     执行模式下同时写进项目仓库的 `docs/growth-sources.md`，随 PR 提交，增长官按这个文件取数。
- 模板新增可选的 pvuv.ai 接入：配置项 `PVUV_SITE` / `PVUV_SITES`，预渲染场景另有 `analytics.pvuvSite(s)`。
  配置后才加载脚本，并同时放行 CSP，排除应用区路径，多站时按访问域名选择 site。不配置时页面输出和 CSP 与现在逐字节相同。
  xuanxue 现在用的是项目自有实现，改用模板实现的方式写在迁移任务里。
- 管理员令牌的签发与校验逻辑抽成不依赖 web 运行时的纯模块，后台页面和命令行共用；后台的行为不变。
- 文档：`docs/analytics.md`（新站开通改为命令）、`docs/admin-mcp.md`（命令行签发与轮换）、`docs/third-party.md`
  （pvuv、Google、Bing 登记行）、`docs/create-project.md` 与 `PROJECT_SETUP.md`（GSC / Bing 手工步骤改为命令），
  以及新的 runbook `docs/runbooks/growth-provision.md`（凭据清单与钥匙串条目）。

## Capabilities

### New Capabilities

- `growth-provisioning`：新站增长数据源接入命令的行为契约，包括计划与执行模式、单步运行与跳过、缺凭据隔离、幂等、
  密钥不外泄、钥匙串存放、令牌轮换和标识清单。

### Modified Capabilities

- `product-analytics`：增加可选的 pvuv.ai 页面统计。按环境和访问域名选择 site，不进入应用区，未配置时不加载。
- `web-security-headers`：只在配置了 pvuv 时，CSP 才放行 pvuv 的脚本来源与上报端点。
- `admin-mcp`：除后台页面外，平台运维可以用命令行为引导管理员签发只读令牌，审计和期限规则与后台相同。
- `project-bootstrap`：`PROJECT_SETUP.md` 中 GSC / Bing 的手工验证步骤改为运行接入命令，并列出所需凭据。

## Impact

- 新增：`scripts/growth/`（总命令、各步骤模块、钥匙串封装、Node test）、根 `package.json` 脚本 `growth:provision`、
  `plugins/admin-mcp/src/token-core.ts`（令牌纯逻辑）、`docs/runbooks/growth-provision.md`。
- 修改：`plugins/admin-mcp/src/web/tokens.ts`（改为调用纯模块）、`apps/web/src/features/analytics/`（pvuv 头部脚本与事件转发）、
  `apps/web/src/security-headers.ts`、`packages/config`（pvuv 配置与解析）、`scripts/production/check-wrangler-envs.mjs`
  （pvuv 映射格式与串扰检查）、`scripts/staging/check-site-isolation.mjs`（pvuv 注入核对）、`scripts/create-project.mjs`（清单文案）。
- 外部系统：自建 Plausible 实例（经 SSH 写 site、目标与属性），pvuv.ai，Google Site Verification / Search Console API，
  Bing Webmaster API，Cloudflare DNS API。各系统的凭据由主人一次性提供并存进本机钥匙串。CI 不调用这些接口。
- 不变：`add-deploy-autoprovision` 的部署资源解析和部署流水线。本命令在部署成功之后由维护者在本机执行，不并进流水线，
  也不新增数据库迁移。
- 衍生项目：通过 template-sync 采纳。xuanxue-saas 的两站（arcanumber.com、ganjiday.com）补齐步骤单列一组任务。
