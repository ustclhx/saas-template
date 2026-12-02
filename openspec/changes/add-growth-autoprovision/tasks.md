## 0. 分组、依赖与凭据

- 标记说明：〔本地〕表示不需要任何新凭据就能完成；〔凭据 0.x〕表示要等主人先提供该项凭据；〔staging〕/〔生产〕表示要对真实环境做验收。
- W1（第 1 组）先做，因为它定义了步骤接口、钥匙串封装和输出格式。W1 合并后，W2（Plausible）、W3（pvuv）、W4（搜索引擎）、W5（文档）并行。
  第 6 组由协调者在 W2–W5 合并后执行。第 7 组（xuanxue）在模板发版后、在 xuanxue 仓库中执行。
- 各组只修改自己的目录：W2 改 `scripts/growth/steps/plausible*`；W3 改 `apps/web/src/features/analytics/`、`security-headers.ts`、`packages/config`、`scripts/growth/steps/pvuv*` 和两个门禁脚本；
  W4 改 `scripts/growth/steps/{gsc,bing,indexnow}*`、`scripts/growth/google-oauth*`，以及 `scripts/deploy/cloudflare-api.mjs` 中新增的函数。
  根 `package.json` 的 `check` 测试列表只由 W1 修改，W1 改成 glob `scripts/growth/**/*.test.mjs`，之后各组不需要再改它。
- 主人要提供的凭据（条目名见 design 决策 11）：

- [ ] 0.1 目标环境数据库的 `app` 角色非 pooled 直连串，存入 `growth-db-<项目名>`（staging 为 `growth-db-<项目名>-staging`；项目名默认是 git 仓库名，如 `saas-template`、`xuanxue-saas`，见 design 决策 2）；引导管理员邮箱存入 `growth-admin-email`。模板 production 可以复用 `.env.production-neon` 中的 `NEON_APP_URL`。〔凭据〕
- [ ] 0.2 Plausible 实例属主邮箱存入 `growth-plausible-owner-email`，并确认本机 `ssh plausible-ecs` 可用（已有）。〔凭据〕
- [ ] 0.3 Google：在 GCP 新建项目，启用 Site Verification API 和 Google Search Console API；配置 OAuth 同意屏幕（用户类型选外部 External，保持测试 Testing 状态，把主人账号加为唯一的测试用户，授权 7 天过期，定期重跑 `login google` 续期；使用 Workspace 组织账号时可选内部 Internal；具备已验证域名上的首页与隐私权政策时可选发布为正式版）；创建「桌面应用」OAuth 客户端，把下载或手工组装的 JSON（顶层 `installed` 含 `client_id`、`client_secret`）存入 `growth-google-oauth-client`，步骤见 `docs/runbooks/growth-provision.md`「Google 一次性授权」；W4 合并后运行 `pnpm growth:provision login google`，以主人账号授权一次，生成 `growth-google-refresh-token`。〔凭据〕
- [ ] 0.4 Cloudflare：主人提供的通用 API 令牌已存入 `cloudflare-api-token`（环境变量 `GROWTH_CLOUDFLARE_API_TOKEN`；2026-12-02 协调者告知，替换原计划的 `growth-cloudflare-dns-token`）。令牌权限多于所需，命令只用 Zone Read 与 DNS Write，边界由 DNS 客户端白名单保证（design 决策 11）。W4 已用它做过只读冒烟（`tokens/verify`、查 zone、列记录）。〔凭据〕
- [ ] 0.5 Bing Webmaster：在 Settings → API Access 生成 API key，存入 `bing-webmaster-api-key`（协调者已在要）。〔凭据〕
- [ ] 0.6 pvuv：全站点、可建站的令牌已存入 `pvuv-provision-token`（协调者 2026-12-02 告知，已就绪，只需在 3.1 中确认可用）。〔凭据〕

## 1. 命令框架与管理员令牌（W1）

- [x] 1.1 新建 `scripts/growth/provision.mjs` 和根脚本 `growth:provision`，实现 design 决策 2、3、10：参数（`--env`、`--apply`、`--only` / `--skip`、`--rotate`、`--project`、`--manifest-dir`、`--app-url`）、步骤注册表与依赖、五种状态、退出码、目标站点推导（读取 wrangler `APP_URL` / `PLAUSIBLE_*`、`template.config.ts`、`packages/shared` 中的事件字典）、钥匙串封装（`security` 读取，写入走 `security -i` 的标准输入并读回核对，同名多条时报阻塞，环境变量优先）、`redact` 层，以及 JSON / Markdown 清单。各步骤先用占位实现，统一返回「不适用」。验证：Node test 覆盖参数校验、`--only` 与 `--skip` 互斥、依赖阻塞的传递、退出码、xuanxue 形态（多站）与模板形态（单站）的目标推导、注入假 `security` 时写入参数中不含密钥、清单与输出中不含假密钥；`pnpm check` 改用 `scripts/growth/**/*.test.mjs` glob 后通过。〔本地〕（2026-12-02 完成：项目名改为默认取 git 仓库名，见 design 决策 2；清单在 `--apply` 时另写 `docs/growth-sources.md`，见决策 10；`check-deps` 增加脚本导入插件纯逻辑模块的逐文件登记 `pluginScriptImports`）
- [x] 1.2 把 `plugins/admin-mcp/src/web/tokens.ts` 中的纯逻辑抽到 `plugins/admin-mcp/src/token-core.ts`（无路径别名）：令牌生成、摘要、前缀、scope 校验、到期计算。`tokens.ts` 改为调用它，对外行为不变。验证：现有 `tokens.test.ts` 与 `api-tokens-page.test.tsx` 不改动即可通过；新增用例，确认在 `.mjs` 中导入 `token-core.ts` 生成的令牌能被 `verifyAdminApiToken` 接受；`pnpm typecheck`、`pnpm check:deps` 通过。〔本地〕
- [x] 1.3 实现 `admin-token` 步骤（design 决策 4）：核对管理员、单事务写入令牌和审计（`via: 'cli'`）、`ping` 验证、写入钥匙串、吊销旧令牌、失败时回滚新令牌、剩余不足 14 天时轮换、读取 `maxTokenDays`、插件未启用时报「不适用」。验证：对本地集成测试库（`<项目>_test`）运行集成测试，并用假 MCP 端点覆盖首次签发、重复运行无动作、`--rotate`、`ping` 失败回滚、钥匙串写入失败回滚、非管理员时阻塞、`--days` 超过上限时报参数错误；审计 `meta` 中不含令牌值和哈希。〔本地〕（2026-12-02 完成：集成测试为 `scripts/growth/steps/admin-token.integration.test.mjs`，`pnpm test:growth:db` 运行，CI 在 test-packages 作业中执行；数据库直连串的环境变量覆盖分环境：`GROWTH_DATABASE_URL` / `GROWTH_DATABASE_URL_STAGING`）

## 2. Plausible（W2，依赖 1.1）

- [x] 2.1 只读实测：在 `plausible-ecs` 上运行 design 决策 5 的只读表达式，查询模板 staging site `saas-template-staging` 的目标和属性。确认 `rpc` 的标准输出能回到本机，以及容器服务名、`/app/bin/plausible` 的路径。结论写回 design 决策 5 的「未核实」一段。不执行任何写入。〔本地；用已有的 SSH 访问〕（2026-12-02 完成：协调者只读实测，结论写回决策 5「已核实」一段；`IO.puts` 输出能回到本机，异常时退出码 1）
- [x] 2.2 实现 `plausible` 步骤：两套固定表达式模板（只读、写入），参数用 base64 JSON 传递，解析结果，失败时输出手工清单。SSH 调用通过可注入的执行器完成。验证：Node test 用假执行器覆盖 site 不存在、只缺部分目标、全部就绪、SSH 失败、rpc 返回错误、环境没有配置 site 时报「不适用」，并断言生成的远端命令中只有 base64 字符集的参数。〔本地〕（2026-12-02 完成：`scripts/growth/steps/plausible.mjs` 与同名测试；`targets.analytics` 增加 `tool`，`features.analytics` 不是 `plausible` 时不适用；属主邮箱只在需要建站时读取；两套表达式另经 Elixir 1.18 假模块实跑、线上 Elixir 1.19 只解析不执行、函数导出核对；staging 只读冒烟为「已就绪」；评审后在本机临时 Plausible CE v3.2.1 上以原样表达式演练执行模式，见决策 5「本地实例演练」）
- [ ] 2.3 在真实 staging 实例（`plausible-ecs`）上，用一个临时测试域名的 site（不用 `saas-template-staging`）以执行模式运行一次，覆盖新建 site、补目标、补属性三条路径；再运行一次确认无变化（`ok`）；核对实例后台显示 8 个目标、5 个属性；最后在后台手工删掉这个临时 site。证据写入 `EVIDENCE_DIR`。**任何对生产 site 的 `--apply`（含任务 7.3）之前必须先完成 2.3。** 由协调者安排执行。〔凭据 0.2；staging〕
- [x] 2.4 在 analytics 仓库 `deploy/README.md` 的「新站接入」与「升级」两节中，改为指向本命令，并要求升级实例前先用计划模式做冒烟（跨仓库改动，单独开 PR）。〔本地〕（2026-12-02 完成：analytics 仓库 PR ustclhx/analytics#2，base 为 `ops/selfhost-deploy`；升级一节另加升级后再冒烟一次）

## 3. pvuv（W3，依赖 1.1）

- [x] 3.1 只读实测：用 `pvuv-provision-token` 对 xuanxue 的两个生产域名调用 `GET /v1/sites/lookup`，确认 site id 的字段名、`created` 字段，以及返回的 id 与 xuanxue 代码中的一致。把脱敏后的响应形状写进测试夹具，不含真实 id。结论写回 design 决策 7。〔凭据 0.6（已就绪）〕（2026-12-02 完成：协调者只读实测，site id 字段为 `site_id`，xuanxue 两域名与代码一致；结论写回决策 7，脱敏夹具为 `scripts/growth/steps/pvuv.fixtures.json`；POST 响应未实测，实现建站后再 lookup 取 id）
- [x] 3.2 模板 pvuv 接入（design 决策 7）：`packages/config` 新增 `analytics.pvuvSite` / `analytics.pvuvSites` 和映射解析（复用 Plausible 映射解析器）；web 运行时读取 `PVUV_SITE` / `PVUV_SITES`；头部输出 `#saas-pvuv` 配置；客户端在通过 DNT / GPC 检查后插入 `f.js`；`trackEvent` 转发事件（只在公开页面、过滤保留名、队列上限 100、不调用 identify）；CSP 按配置放行；`wrangler.jsonc` 各环境增加空值变量。验证：单测覆盖未配置时头部与 CSP 逐字节不变、单站、多站、带 `www.` 与端口的域名、未登记域名退回兜底、`features.analytics=false`、应用区路径、DNT；`pnpm check`、`pnpm typecheck`、`pnpm test` 通过；`pnpm build` 后，未配置时预渲染首页与改动前相同。〔本地〕（2026-12-02 完成：配置解析为 `@saas/config` 的 `pvuvSite`；客户端在 `apps/web/src/features/analytics/pvuv.ts`；selfhost compose 与 `.env.example` 同步；未配置时预渲染首页的比对见 PR。评审 M1 后增加敏感页与上报请求改写闸，见 design 决策 7「敏感地址」；改写函数 `pvuv-rewrite.ts` 与传输闸采纳自 xuanxue-saas PR #322，模板绑定本站主机、`/s/:type/:token`、`utm_*`、语言与应用区前缀）（W3 后续 a，2026-12-02：传输闸与改写规则移入分包 `pvuv-loader.ts`，只在准备插入 f.js 时 `import()`，未配置时不进水合包，见决策 7「加载方式」；`vite.config.ts` 的 `PVUV_SITE(S)` 环境变量覆盖只在 serve 时生效；e2e 敏感页的负向断言改在水合之后；客户端改按已匹配路由路径在 layout effect 中启动 pvuv，修复从敏感页客户端跳到公开页时不插入 f.js 的原有问题，加载期间事件照常排队、失败时丢弃）
- [x] 3.3 门禁：`check-wrangler-envs` 校验 pvuv 映射格式，并检查 staging 与 production 不共用 site id；`check-site-isolation` 核对 `#saas-pvuv` 为当前域名解析出的 site，期望为空时页面不得出现，同一页面出现两个 pvuv 脚本时报错。验证：两个脚本现有的 Node test 加上对应用例。〔本地〕（2026-12-02 完成：`check-site-isolation` 另检查同一页面多个 f.js 来源，包括项目自有的内联加载器）
- [x] 3.4 实现 `pvuv` 步骤，以及 `--write-config`（只改 production 的 `PVUV_SITE(S)` 和 `template.config.ts` 的 `analytics.pvuvSite(s)`，保留注释）。验证：Node test 用假 `fetch` 覆盖域名已存在、新建、令牌 403（报「令牌范围不足」，阻塞）、超过 100 站的错误、写配置后 `pnpm check` 通过，以及不加开关时已跟踪文件不变。〔本地〕（2026-12-02 完成：`--write-config` 须与 `--apply` 同时给出才写入，单独使用时只在计划中列出将写入的文件、键和值；一律只写 `PVUV_SITES` 映射（单站也写成一项，在已有映射上合并），不写也不新建 `PVUV_SITE`，已有兜底保留；`template.config.ts` 只在顶层 analytics 段内匹配；写入后用 Biome 格式与 `check-wrangler-envs` 校验）

## 4. 搜索引擎（W4，依赖 1.1）

- [x] 4.1 Bing 只读探针：用 `bing-webmaster-api-key` 调用一次 `GetUserSites`，确认 JSON 端点在 2026-08-31 之后是否仍然可用，记录 `DnsVerificationCode` 的形状（脱敏）；在 Bing 后台查看是否有「从 GSC 导入」以及导入后是否自动验证。结论写回 design 决策 8，并据此选定 4.4 的分支。〔凭据 0.5〕（2026-12-02 完成：JSON 端点的四个读方法均返回 200，同一个 key 调用 POX/SOAP 返回 404；`DnsVerificationCode` 的形状为 `<32 位十六进制>.<域名>`；两站的 `GetSiteRoles` 为 `GSCImport`，说明导入功能存在、导入后自动验证，但没有对应 API；CNAME 格式未经官方确认，见 design 决策 8）
- [x] 4.2 在 `scripts/deploy/cloudflare-api.mjs` 中新增：按名称查 zone、列出和创建 TXT / CNAME 记录（只新增），以及 DoH 轮询辅助函数（`cloudflare-dns.com`，最多 5 分钟，可注入时钟）。验证：Node test 覆盖子域名映射到 zone、已有同值记录时不重复创建、403 时提示缺少的权限名、TXT 内容加引号、轮询超时；`scripts/deploy` 现有测试不受影响。〔本地〕（2026-12-02 完成：`createCloudflareDnsApi` 按白名单限制请求，只查 zone、列记录、新增 TXT / 不开代理的 CNAME、校验令牌，测试断言其他方法与路径被拒绝；内部步骤 `cloudflare-dns` 读 `cloudflare-api-token` 并把客户端放到 `ctx.cloudflareDns`；真实只读冒烟通过：`tokens/verify` 为 active，`app.ezarouter.cc` 映射到 zone `ezarouter.cc`）
- [x] 4.3 实现 `login google`（回调绑定 `127.0.0.1`、PKCE、写入钥匙串，全程不打印）和 `gsc` 步骤（design 决策 6）。验证：Node test 用假 OAuth 和假 Google API 覆盖资源已存在且主人是 owner、新建流程的调用顺序、刷新令牌失效时报阻塞并提示重新 `login`、同一 zone 下多个访问域名只建一个资源、staging 报「不适用」，并断言访问令牌和刷新令牌不出现在输出中。〔本地〕（2026-12-02 完成：主人已是覆盖该域名的 siteOwner 时不需要 Cloudflare 凭据；查 zone 移到 `getToken` 之前，因为 identifier 就是 zone 名，见 design 决策 6；Google 凭据尚未提供，只做了假 API 测试，`login google` 的真实授权留到任务 0.3 / 6.3）
- [x] 4.4 按 design 决策 8 实现 `bing` 步骤（走 JSON API）：已验证的站点只用 `GetFeeds` 核对站点地图，缺少时调用 `SubmitFeed`；新站依次 `AddSite` → 读取 `DnsVerificationCode` → 创建 CNAME 指向 `verify.bing.com` → DoH 可见 → `VerifySite` → `SubmitFeed`；`VerifySite` 返回 false 时报失败、保留 CNAME，并输出「从 GSC 导入」的浏览器兜底；JSON 端点返回 404 时报阻塞。验证：Node test 用假 API 覆盖已验证且站点地图已提交、已验证但缺站点地图、新站、验证返回 false、key 无效（401/403）、端点 404，并断言输出中没有 key 和验证码原值。〔本地〕（2026-12-02 完成：真实只读冒烟：模板 production 计划为「待执行」（`app.ezarouter.cc` 未添加）；按 xuanxue 两个域名只读核对为「已就绪」，只调用了 `GetUserSites` / `GetFeeds`；写操作留到任务 6.3）
- [x] 4.5 `indexnow` 步骤：复用 `submitIndexNow`，未设置 `INDEXNOW_KEY` 时报「不适用」。验证：Node test。〔本地〕（2026-12-02 完成）

## 5. 文档、生成器与升级说明（W5，依赖 1.1；命令行为以 design 为准）

- [x] 5.1 新建 `docs/runbooks/growth-provision.md`：用途、建站流程中的位置、凭据与钥匙串条目一览（design 决策 11，附出处和核对日期）、每一步的手工兜底、轮换与吊销方法、清单格式。更新 `docs/analytics.md` §4「新站开通」改为命令，新增 pvuv 小节；`docs/admin-mcp.md` 增加「命令行签发与轮换」；`docs/third-party.md` 增加 pvuv、Google Site Verification / Search Console、Bing Webmaster 的登记行，并更新 Plausible 行；`docs/07-infrastructure.md` 写明与 `deploy:resources` 的先后关系；runbook 写明同一项目、同一环境不要并发运行（两次运行可能互相吊销令牌）。验证：`pnpm check`（含第三方登记检查与 `agent-skills` 测试）通过。〔本地〕
- [x] 5.2 `scripts/create-project.mjs`：`PROJECT_SETUP.md` 的 GSC / Bing 段落改为「首次部署后运行 `pnpm growth:provision`（先计划）」，列出所需凭据和条目名，保留手工兜底和 sitemap 地址；`docs/create-project.md` 同步修改；生成器不把模板自己的 `docs/growth-sources.md` 带进新项目（design 决策 10）。验证：`pnpm test:create-project` 的清单快照更新后通过。〔本地〕
- [x] 5.3 在本 change 目录下起草升级说明 `upgrade-notes-draft.md`（`docs/upgrades/_template.md` 格式，`breaking: false`），内容见 design 决策 12，其中写明「已有自有 pvuv 实现的项目先删除，再启用模板变量」。验证：内容覆盖 design 决策 12 的全部要点。〔本地〕

## 6. 集成与模板自身验收（协调者，依赖 2–5）

- [ ] 6.1 在合并后的 main 上运行 `pnpm check`、`pnpm typecheck`、`pnpm test`、`pnpm test:create-project`、`openspec validate add-growth-autoprovision --strict`，全部通过。〔本地〕
- [ ] 6.2 对模板 staging 运行 `growth:provision --env staging`（先计划，后执行）：签发 `growth-admin-mcp-saas-template-staging`，用该令牌在 Claude Code 中连接 MCP 并调用 `settings.list`；再次运行确认无动作；用 `--rotate` 演练一次轮换，确认后台列表显示旧令牌已吊销。证据写入 `EVIDENCE_DIR`。〔凭据 0.1、0.2；staging〕
- [ ] 6.3 对一个真实的生产域名（主人指定，可以是 xuanxue 的一个域名，或者新站）完成 GSC、Bing、pvuv 三步，确认 GSC 资源的所有者是主人账号，Bing 显示已验证，两边都已提交站点地图；如果对新域名走了 Bing 的 DNS 验证，记录 CNAME 格式是否有效，并写回 design 决策 8；提交执行模式更新的 `docs/growth-sources.md`。〔凭据 0.3、0.4、0.5；生产〕

## 7. xuanxue-saas 两站补齐（在 xuanxue 仓库中执行，依赖模板发版）

- [ ] 7.1 用 template-sync 采纳包含本 change 的模板版本，在同步分支上运行 `growth:provision --env production`（计划模式），记录两个域名每一步的现状。验证：同步分支通过 xuanxue 自己的 `pnpm check` / `typecheck` / `test`。〔本地〕
- [ ] 7.2 pvuv 迁移：用 `--apply --write-config` 生成 `PVUV_SITES`（`arcanumber.com` 与 `ganjiday.com` 各自的 id，需要与现有代码中的一致），在同一个 PR 中删除 `apps/web/src/features/site/pvuv.ts`、它的调用点、CSP 项和测试，改由模板实现接管。同步时采纳模板 `apps/web/src/features/analytics/` 的 pvuv 接入（含按需加载的分包 `pvuv-loader.ts`，以及按 `matches.at(-1).pathname` 在 layout effect 中启动的时机），替换 `apps/web/src/features/site/` 下的自有实现（`pvuv.ts`、`pvuv-loader.ts`、`pvuv-transport.ts`、`pvuv-rewrite.ts`、`pvuv-url.ts` 及其调用点）。验证：staging 与生产的 `check-site-isolation` 对两个域名都通过，每个页面只有一个 pvuv 脚本，pvuv 后台在部署后 24 小时内两站都有数据；替换后运行 xuanxue 的生产只读 pvuv e2e 并通过；核对客户端从敏感页导航到公开页时 f.js 延迟到下一次导航才插入的缺陷（模板 PR #585 发现并修复，只会少记页面浏览、不会泄露地址）在 xuanxue 线上是否存在，结论记在同步 PR 里。〔凭据 0.6；生产〕
- [ ] 7.3 签发 `growth-admin-mcp-xuanxue-saas`（production），staging 是否签发按 7.1 的计划结果决定；Plausible 补齐两个 site 缺少的目标和属性（staging 不适用）。验证：增长官 bot 用该令牌调用 `metrics.summary` 成功；再次运行命令时这两步都为 `ok`。〔凭据 0.1、0.2；生产〕
- [ ] 7.4 对两个 zone 完成 GSC 与 Bing（已经验证过的应显示 `ok`，不写 DNS），提交两个站点地图，提交更新后的 `docs/growth-sources.md`。〔凭据 0.3、0.4、0.5；生产〕
