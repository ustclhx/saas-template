# 新站增长数据源接入

`pnpm growth:provision` 为已部署的站点签发管理员 MCP 只读令牌、接入 Plausible 和 pvuv、验证 Google Search Console（GSC）和 Bing Webmaster 站点并提交站点地图。它也可补交 IndexNow，并生成供增长官取数的标识清单。

建站顺序为 `create-project` → `deploy:resources`（Cloudflare）→ 首次部署 → `growth:provision`。首次部署成功后，在项目根目录、本机 macOS 图形界面会话中运行。所选环境须已迁移数据库，站点地图须可访问，启用了管理员 MCP 时其端点须能响应 `ping`。凭据放本机钥匙串。增长接入出错时，可修复后单独重跑，发布流水线照常运行。参见 [部署准备](../07-infrastructure.md#0-部署准备)。

## 先计划，再执行

```sh
pnpm growth:provision
pnpm growth:provision --apply
```

第一条查询现状和凭据有效性，列出拟执行动作。确认环境、项目名和动作后再运行第二条。已就绪的资源直接沿用，各步骤可以单独重跑。首次只部署了 staging 时，给两条命令都加 `--env staging`。**同一项目、同一环境请串行运行**，两次并发执行可能互相吊销刚签发的令牌。

| 参数 | 用途 |
|---|---|
| `--env production\|staging\|all` | 默认 `all`。管理员令牌和 Plausible 按环境处理。pvuv、GSC、Bing 和 IndexNow 只处理 production，单跑 staging 时这四步为「不适用」。 |
| `--apply` | 执行计划中的写入并更新项目数据源文档。 |
| `--only <步骤,...>` / `--skip <步骤,...>` | 只运行指定步骤或跳过指定步骤，二者互斥。 |
| `--rotate` | 强制轮换管理员 MCP 令牌。 |
| `--days <天>` | 只设置管理员令牌期限。默认 90 天，受 `min(365, maxTokenDays)` 上限约束。 |
| `--project <名称>` | 显式指定钥匙串条目后缀和清单文件名。 |
| `--manifest-dir <目录>` | 本机 JSON 和 Markdown 清单输出目录，默认已忽略的 `test-results/growth/`。 |
| `--app-url <HTTPS 地址>` | 覆盖单个环境的 `APP_URL`，须同时指定 `--env production` 或 `--env staging`。自托管项目用它传入已部署的站点地址。本仓库该环境已提交的 `APP_URL` 是公开 https 域名、且与 `--app-url` 的域名（去 `www`、不分大小写）不同时，视为在核对别的项目：输出给出提示，pvuv 只查 site ID、不建议写入本仓库配置，给了 `--write-config` 时 pvuv 报「阻塞」且不写任何文件，`manifest` 只写本机清单、不改写 `docs/growth-sources.md`。`APP_URL` 为空或 localhost 时不受影响。 |
| `--timezone <时区>` | 新建 Plausible 和 pvuv site 使用的时区，默认 `Etc/UTC`。 |
| `--write-config` | 与 `--apply` 一起使用时，把 pvuv 的公开 site ID 写入 web 的 production vars 和 `template.config.ts` 的 `analytics` 段。一律只写 `PVUV_SITES` 映射，单站也写成一项，在已有映射上合并；不写也不新建 `PVUV_SITE`，已有的兜底保留不动。不带 `--apply` 时不写文件，计划中列出将写入的文件、键、值和被保留的值。审阅配置差异后提交并重新部署。 |

可选步骤依次为 `admin-token`、`plausible`、`pvuv`、`gsc`、`bing`、`indexnow`、`manifest`。`manifest` 除非显式跳过，否则也会随单步运行。GSC 和 Bing 会先检查 Cloudflare 凭据，已验证的资源可以继续检查站点地图。其他步骤不受单步阻塞或失败影响。

命令从 `apps/web/wrangler.jsonc` 对应环境的 `APP_URL` 读取站点地址，从 `PLAUSIBLE_SITES` 的键读取生产访问域名，未配置映射时取 `APP_URL` 的主机名。Plausible site 取 `PLAUSIBLE_DOMAIN` 和 `PLAUSIBLE_SITES` 的值。

| 状态 | 含义 |
|---|---|
| `ok` | 已就绪 |
| `planned` | 计划中有待执行动作 |
| `done` | 本次已执行 |
| `blocked` | 缺少凭据或配置，输出会列出缺项及取得方式 |
| `failed` | 调用失败，查看状态码或服务商错误码 |
| `n/a` | 不适用 |

退出码 `0` 表示无失败也无阻塞，`1` 表示有失败，`2` 表示参数错误，`3` 表示有阻塞且无失败。「不适用」不计入退出码。

## 钥匙串与环境变量

项目名取值顺序为 `--project` → `GROWTH_PROJECT` → git `origin` 的仓库名 → 根 `package.json` 的 `name`。命令会打印名称及来源，供运行前核对。名称只允许小写字母、数字、`.`、`_` 和 `-`。例如，xuanxue-saas 的生产条目为 `growth-admin-mcp-xuanxue-saas` 和 `growth-db-xuanxue-saas`，模板的令牌条目为 `growth-admin-mcp-saas-template` 和 `growth-admin-mcp-saas-template-staging`。

在 macOS 登录钥匙串中按 `service` 存放 generic password 条目，每个条目名只保留一项。脚本读取时优先使用下表的环境变量。脚本写入的条目使用 `account=growth`。真实连接串、邮箱、令牌和 OAuth JSON 只在本机提供。

| 钥匙串条目名 | 环境变量覆盖 | 内容与来源 | 步骤 |
|---|---|---|---|
| `growth-admin-mcp-<项目名>` / `growth-admin-mcp-<项目名>-staging` | — | 命令生成的管理员 MCP 只读令牌。每个部署环境一个，多域名共用。 | `admin-token` 写入，增长官读取 |
| `growth-db-<项目名>` / `growth-db-<项目名>-staging` | `GROWTH_DATABASE_URL`（production）/ `GROWTH_DATABASE_URL_STAGING`（staging） | 维护者提供目标库 `app` 角色的非 pooled TLS 直连串。模板 production 可复用本机 `.env.production-neon` 的 `NEON_APP_URL`。[Neon 连接说明](https://neon.com/docs/connect/connect-from-any-app) | `admin-token` |
| `growth-admin-email` | `GROWTH_ADMIN_EMAIL` | 维护者提供的引导管理员邮箱。 | `admin-token` |
| `growth-plausible-owner-email` | `GROWTH_PLAUSIBLE_OWNER_EMAIL` | Plausible 实例属主邮箱。维护者还须有实例的 SSH 访问权。[Community Edition v3.2.1](https://github.com/plausible/community-edition/tree/v3.2.1) | `plausible` |
| `pvuv-provision-token` | `PVUV_PROVISION_TOKEN` | 全站点、具备建站能力的令牌（read, edit funnels, create sites）。[pvuv API](https://api.pvuv.ai/docs/api.md) | `pvuv` |
| `growth-google-oauth-client` | `GROWTH_GOOGLE_OAUTH_CLIENT` | 在 Google Cloud 创建的桌面应用 OAuth 客户端 JSON。[桌面应用 OAuth](https://developers.google.com/identity/protocols/oauth2/native-app) | `login google`、`gsc` |
| `growth-google-refresh-token` | `GROWTH_GOOGLE_REFRESH_TOKEN` | 站点所有者完成 `pnpm growth:provision login google` 授权后生成。 | `gsc` |
| `growth-google-account`（可选） | `GROWTH_GOOGLE_ACCOUNT` | 期望授权的 Google 账号邮箱（个人信息，不是密钥）。配置后 `login google` 只接受该账号，大小写不敏感。 | `login google` |
| `cloudflare-api-token` | `GROWTH_CLOUDFLARE_API_TOKEN` | 使用者提供的通用 Cloudflare API 令牌。目标 zone 需要 Zone Read 与 DNS Edit 权限。[Cloudflare 权限](https://developers.cloudflare.com/fundamentals/api/reference/permissions/) | `gsc`、`bing` |
| `bing-webmaster-api-key` | `BING_WEBMASTER_API_KEY` | 在 Bing Webmaster 的 Settings → API Access 生成。每个用户一个 key，作用于其所有站点。[Bing API 访问](https://learn.microsoft.com/en-us/bingwebmaster/getting-access) | `bing` |

以上官方文档于 2026-12-02 核对。`GROWTH_PLAUSIBLE_SSH`（默认 `plausible-ecs`）和 `GROWTH_PLAUSIBLE_DIR`（默认 `/opt/plausible/deploy`）由环境变量设置。可选的 `INDEXNOW_KEY` 也只从进程环境读取。

使用者提供的 Cloudflare 通用令牌权限多于 DNS 步骤所需。命令只用它查询 zone、列 DNS 记录、新增 TXT / CNAME 与校验令牌，不修改或删除已有记录。代码按白名单在每个请求发出前核对：新增记录的名称必须是该 zone 名或其子域名，且 zone 必须是本次经名称查到的；TXT 只能是 `google-site-verification=` 开头的验证值，值本身不能含引号（否则会写出多段 TXT）；CNAME 只能指向 `verify.bing.com` 且不开代理，记录名至少比 zone 多一级（不能写在 zone 顶点）；Bing 返回的验证记录名必须是「32 位十六进制.访问域名」。zone 状态不是 active 时，GSC 与 Bing 对该域名报阻塞，不写记录。所有 Cloudflare、Google、Bing 请求都不跟随重定向。 [查询 zone](https://developers.cloudflare.com/api/resources/zones/methods/list/) · [列记录](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/list/) · [创建记录](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/create/) · [校验令牌](https://developers.cloudflare.com/api/resources/user/subresources/tokens/methods/verify/)（2026-12-02 核对）

### Google 一次性授权

在 Google Cloud 项目启用 Site Verification API 和 Search Console API，创建「桌面应用」OAuth 客户端并保存 JSON。外部（External）应用的 OAuth 同意屏幕须发布为 **In production**，留在 Testing 时，本流程所需 scope 的刷新令牌会在 **7 天**后过期。使用 Google Workspace 时也可选组织内部（Internal）应用。 [Site Verification API](https://developers.google.com/site-verification/v1/webResource/getToken) · [Search Console API](https://developers.google.com/webmaster-tools/v1/sites/add) · [发布状态](https://support.google.com/cloud/answer/15549945?hl=en) · [刷新令牌有效期](https://developers.google.com/identity/protocols/oauth2#expiration)（2026-12-02 核对）

运行 `pnpm growth:provision login google`，以将拥有 GSC 资源的 Google 账号授权。命令使用 PKCE 和 `127.0.0.1` 回调，申请站点验证和 Search Console 权限并写入本机刷新令牌。刷新令牌失效时用同一命令重新授权。 [桌面应用 OAuth](https://developers.google.com/identity/protocols/oauth2/native-app)（2026-12-02 核对）

授权时另外申请 `openid email`，只用来确认是哪个账号授权的：命令从 ID token 读出邮箱（核对 aud、iss、有效期，并要求 `email_verified` 为 true）并打印在本机终端。本机其他进程可能抢先访问回调地址，主人也可能登录了多个 Google 账号，所以建议把期望账号存入 `growth-google-account`：配置后，授权账号不一致（大小写不敏感）时命令报错、不写入刷新令牌，并调用 Google 的吊销接口吊销刚签发的令牌（吊销失败只告警，此时到该账号的「第三方应用和服务」中手工移除此应用）；未配置时只打印邮箱并提示可以配置。邮箱不进入清单、`docs/growth-sources.md` 或日志文件。 [OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect) · [吊销令牌](https://developers.google.com/identity/protocols/oauth2/native-app)（2026-12-02 核对）

## 步骤与手工兜底

### 管理员 MCP

`admin-token` 在签发前检查目标库和钥匙串，并输出脱敏的数据库主机、端口和库名。**两个环境是否指向同一个数据库，只在同一次运行同时选了 production 和 staging 时检查**。单跑 `--env production` 时，执行前自行核对计划中的数据库主机和库名。钥匙串拒绝授权、锁定，或在 SSH 会话中读取失败时，步骤会阻塞。请在本机图形界面会话解锁并授权后重跑。

运行 `pnpm growth:provision --env production --only admin-token --rotate` 查看轮换计划，确认后加 `--apply`。自动签发不可用时，在目标环境的后台 `/admin/api-tokens` 手工创建只含 `admin:read` 的令牌并交给客户端。准备恢复自动管理时，先处理手工保存的同名钥匙串条目，命令会拒绝覆盖它。泄露或停用时，在同一后台按前缀吊销。 [签发与回滚流程](../admin-mcp.md#命令行签发与轮换)

### Plausible

`plausible` 经本机 SSH 连接自建 Community Edition，在 `bin/plausible rpc` 中查询及补建已配置的 site、目标和属性。实例升级前，先用计划模式核对 RPC 仍可读取现状。若 SSH 或 RPC 不可用，在实例后台按每个环境的 site ID 添加站点，再按 [Plausible 手工兜底](../analytics.md#新站开通) 补上 8 个目标和 5 个属性。 [v3.2.1 源码](https://github.com/plausible/analytics/tree/v3.2.1) · [添加站点](https://plausible.io/docs/add-website) · [目标](https://plausible.io/docs/goal-conversions) · [自定义属性](https://plausible.io/docs/custom-props/introduction)（2026-12-02 核对）

### pvuv

`pvuv` 按生产访问域名查站，复用已有 site，对缺失域名建站，并提示应填写的公开 site ID。令牌无效（401）或达到每个账号 100 个站点的上限时，步骤失败，输出服务商错误码。令牌范围不足（403）或域名已被其他 pvuv 账号登记时，步骤阻塞。`features.analytics` 为 `false` 时，这一步不适用。已有的 `PVUV_SITES` 格式错误时，步骤阻塞且不写，需要手工修正。自动接入失败时，在 pvuv 后台创建或选择对应站点，核对登记的域名，将站点提供的 ID 按单站或多站方式写入配置，再部署。 [模板配置](../analytics.md#8-pvuv-页面统计) · [pvuv API](https://api.pvuv.ai/docs/api.md) · [浏览器接入](https://api.pvuv.ai/docs/tracking.md)（2026-12-02 核对）

接入后，nightly 的 `pvuv-fjs-check` 每晚只读核对 `f.js` 的固定哈希（`scripts/check-pvuv-fjs.mjs`），pvuv 更新脚本时报警。报警含义、核对步骤、更新哈希的流程，以及 pvuv e2e 何时必须运行，见 [pvuv f.js 巡检](pvuv-fjs.md)。

#### 从项目自有实现迁移

xuanxue 等已有自有 pvuv 代码的项目，在同一个 PR 中先删除项目自有的加载器（内联脚本或 `f.js` 标签）、它的事件调用、自有的上报改写与 CSP 项，再启用模板变量。项目特有的带令牌路径或含地址的事件属性，加到 `pvuv-loader.ts` 的 `pvuvRewrite` 的 `tokenPaths`、`urlFields` 中。模板的实现在插入 `f.js` 前改写上报请求（`pvuv-rewrite.ts` 与 `pvuv-transport.ts` 与 xuanxue 的同名文件相同），并且不在敏感页加载脚本（[设计说明](../../openspec/changes/add-growth-autoprovision/design.md) 决策 7「敏感地址」）。两套同时存在会重复加载 `f.js`，`check-site-isolation` 发现同一页面有多个 `f.js` 来源时会报错，自有加载器也计入。

1. 运行 `pnpm growth:provision --env production --only pvuv`，确认每个域名查到的 site ID 与自有代码中的一致。
2. 运行 `pnpm growth:provision --env production --only pvuv --apply --write-config`，写入 `PVUV_SITES`。
3. 删除自有加载器、事件调用、CSP 项和对应测试，与配置改动放在同一个 PR。项目已有的 `scripts/check-pvuv-fjs.mjs`、它的测试和 nightly 的 `pvuv-fjs-check` job 与模板同名，保留一份，固定哈希取两边中较新的已复核值。
4. 部署后发布流水线的 `check-site-isolation` 会对 `APP_URL` 核对 site 和 `f.js` 来源数量。其余访问域名用 `curl -s https://<域名>/` 查看首页 `<head>`：只能有一个 `id="saas-pvuv"` 配置，不能再有其他加载 `pvuv.ai/f.js` 的脚本。

### Google Search Console

`gsc` 为每个注册域名建立 `sc-domain:<域名>` 资源并让授权账号成为所有者。同一 Cloudflare zone 的访问域名共用一个资源，各自提交 `https://<访问域名>/sitemap.xml`。新资源使用 DNS TXT 验证，命令最多等待 5 分钟让记录在公共 DNS 中可见。后续验证会复查该记录，请保留它。 [取得 TXT](https://developers.google.com/site-verification/v1/webResource/getToken) · [验证所有权](https://developers.google.com/site-verification/v1/webResource/insert) · [提交站点地图](https://developers.google.com/webmaster-tools/v1/sitemaps/submit)（2026-12-02 核对）

自动接入遇到阻塞时，以站点所有者账号登录 GSC，添加「网域」资源。在实际 DNS 服务商添加后台给出的 TXT，验证成功后在「站点地图」提交每个访问域名的 sitemap。非 Cloudflare DNS 按这个流程添加记录。 [手工验证](https://support.google.com/webmasters/answer/9008080?hl=en) · [站点地图报告](https://support.google.com/webmasters/answer/7451001?hl=en)（2026-12-02 核对）

### Bing Webmaster

`bing` 使用 JSON API。已验证站点只检查并补交 sitemap，新站先添加站点，再新增验证用 CNAME，等待公共 DNS 可见后验证并提交 sitemap。DNS 验证失败时，命令保留已新增的 CNAME。JSON 端点返回 404 时，步骤报阻塞。 [Bing API 协议](https://learn.microsoft.com/en-us/bingwebmaster/api-protocols) · [API 方法](https://learn.microsoft.com/en-us/dotnet/api/microsoft.bing.webmaster.api.interfaces.iwebmasterapi?view=bing-webmaster-dotnet)（2026-12-02 核对）

自动验证失败或 DNS 由其他服务商托管时，在 Bing Webmaster 后台使用「从 GSC 导入」选择已验证的 Google 站点。导入后站点已验证，再运行命令可补交缺少的 sitemap。也可在 Bing 手工添加 `https://<访问域名>/`，按后台提示验证，再在 Sitemaps 提交 `https://<访问域名>/sitemap.xml`。 [添加与验证站点](https://www.bing.com/webmasters/help/add-and-verify-site-12184f8b)（2026-12-02 核对）

### IndexNow

`indexnow` 对每个生产访问域名复用现有提交脚本，失败只告警。未设置 `INDEXNOW_KEY` 时为「不适用」。需要手工补交时，将密钥注入当前进程环境，在项目根目录运行 `node scripts/production/submit-indexnow.mjs https://example.com`。 [项目提交约定](../analytics.md#6-llmstxtindexnow-与答案页) · [IndexNow 文档](https://www.indexnow.org/documentation)（2026-12-02 核对）

## 清单与提交

每次运行的 `manifest` 步骤把清单写入已忽略的 `test-results/growth/<项目名>.json` 和 `test-results/growth/<项目名>.md`，并在终端显示 Markdown。令牌前缀与到期日只写在本机清单中。凭据和个人邮箱不进入清单。

`--apply` 时还会更新项目的 `docs/growth-sources.md`。它有按环境分组的 Markdown 表格，以及由 `<!-- growth-sources:json -->` 和 `<!-- /growth-sources:json -->` 包围的 JSON 代码块。公开文档的数据源标识只含端点、钥匙串条目名、site ID 与资源名。步骤只记状态码。部分步骤或环境运行时保留其余数据源标识，标识未变时不因生成时间改写。计划模式只写本机清单。

维护者审阅 `docs/growth-sources.md` 的差异，确认内容可公开，随项目 PR 提交。增长官按该文件的 JSON 取数。每个项目自行维护这份文档，template-sync 不同步，生成新项目时也不继承源项目的清单。
