## Context

增长官 bot 读一个站的数据要用五样东西，现在都靠手工配置：

| 数据源 | 现状 | 代码 / 文档 |
|---|---|---|
| 管理员 MCP 只读令牌 | 管理员在后台 `/admin/api-tokens` 手工创建（需要 step-up），复制后存进钥匙串 | `plugins/admin-mcp/src/web/tokens.ts`、`api-tokens.functions.ts`、`docs/admin-mcp.md` |
| Plausible（自建社区版 v3.2.1，`https://stats.ganjiday.com`，SSH 别名 `plausible-ecs`） | 在实例后台手工添加 site、8 个目标、5 个自定义属性 | `docs/analytics.md` §4，analytics 仓库 `deploy/README.md`「新站接入」 |
| pvuv.ai | 只有 xuanxue-saas 接入，代码归项目自有（`apps/web/src/features/site/pvuv.ts`，site id 写死在代码里），模板里没有 | — |
| GSC / Bing | `PROJECT_SETUP.md` 写着手工验证、提交站点地图的步骤 | `scripts/create-project.mjs`、`docs/create-project.md` |
| 标识清单 | 协调者手工整理，没有固定的存放位置 | — |

已有的相关能力：

- `add-deploy-autoprovision`（1–4 组已合并，5 组的外部验收还没做）：`pnpm deploy:resources` 在部署前解析 Cloudflare 资源。
  它奠定了本 change 沿用的几条约定：默认只出计划、`--apply` 才写入、API 模块注入 `fetch` 以便测试、错误只保留状态码和服务商错误码、不改动已提交配置。
- 模板的 Plausible 多站映射 `PLAUSIBLE_SITES`（`host=site,...`）以及解析规则：转小写，去掉端口、结尾的点和开头的 `www.`。
- `scripts/production/submit-indexnow.mjs`：生产发布成功后提交站点地图里的地址。
- `scripts/plugins/plugins.mjs#loadTemplateConfig`：Node 26 原生去除 TS 类型，`.mjs` 脚本可以直接导入 `template.config.ts` 和没有路径别名的 `.ts` 模块。

主人 2026-12-02 拍板：做成建站流程里的自动步骤；只含 `admin:read` 的令牌可以自动签发，不必每次确认。
协调者确认的钥匙串条目名：`pvuv-provision-token`（已存入，全站点范围，可建站）、`bing-webmaster-api-key`（待主人提供）。

## Goals / Non-Goals

**Goals**

- 一条总命令按顺序串起令牌、Plausible、pvuv、GSC / Bing、清单五步。命令可以重复执行，默认只出计划；
  每一步可以单独运行或跳过；缺凭据的步骤报清楚缺什么，不影响其他步骤。
- 任何密钥都不出现在终端输出、日志、进程参数或仓库里。本机钥匙串条目名和环境变量名在本文件列全。
- 把 pvuv 做成模板的可选配置，新项目和 xuanxue 都走同一份实现。
- 写清楚衍生项目怎么采纳，并单列 xuanxue 两站的补齐任务。

**Non-Goals**

- 不放进 CI，也不放进部署流水线。原因见决策 1。
- 不做 Plausible 漏斗、收入目标（社区版没有这两项功能），也不管理 Plausible 用户和邀请。
- 不自动删除第三方站点、目标或 DNS 记录。命令只增不删，唯一的例外是轮换时吊销本命令自己签发的旧令牌。
- 不替增长官 bot 读取数据。bot 怎么用这些标识不在本 change 范围内。
- selfhost 目标的数据库连接、站点结构与 Cloudflare 目标相同，命令同样适用；但 selfhost 的 GSC / Bing DNS 若不在 Cloudflare 上，
  该步骤报「DNS 不在 Cloudflare」并给出需要手工添加的记录值，不支持其他 DNS 服务商。

## Decisions

### 1. 独立命令，接在 `deploy:resources` 和首次部署之后，不并进去

新增 `pnpm growth:provision`（入口 `scripts/growth/provision.mjs`），由维护者或协调者在**本机**、在目标环境**首次部署成功之后**运行。

不并进 `deploy:resources` 的原因：

| 方面 | `deploy:resources` | `growth:provision` |
|---|---|---|
| 时机 | 构建前；资源不齐就不能部署 | 部署之后；需要已迁移的数据库、可访问的站点地图，以及能响应 MCP `ping` 的端点 |
| 凭据 | CI 中的 Cloudflare 部署令牌（production 只读） | 主人个人账号的凭据（Google OAuth、Bing、pvuv、Cloudflare 通用 API 令牌（命令只用它的 DNS 读写）、数据库直连串），只放本机钥匙串 |
| 失败影响 | 阻断部署 | 只影响统计和收录，不阻断任何发布 |
| 运行地点 | GitHub Actions | 本机（钥匙串只在 macOS 上；SSH 到 stats 服务器用本机密钥） |

两者共享的是约定和底层代码：Cloudflare 请求封装沿用 `scripts/deploy/cloudflare-api.mjs` 的 `fetch` 注入和错误脱敏，
在同一文件中新增 zones / dns_records 的查找与创建函数（DNS 客户端只允许白名单内的请求，见决策 11）；参数风格、退出码和计划输出格式与 `deploy:resources` 保持一致。
建站流程的顺序因此是：`create-project` → `deploy:resources`（staging 流水线）→ 首次部署 → **`growth:provision`**。
`PROJECT_SETUP.md` 和 `docs/create-project.md` 按这个顺序写。

### 2. 命令形态

```
pnpm growth:provision [--env production|staging|all] [--apply] [--only <步骤,...>] [--skip <步骤,...>]
                      [--rotate] [--days <天>] [--project <名称>] [--manifest-dir <目录>] [--app-url <地址>]
                      [--timezone <时区>] [--write-config]
pnpm growth:provision login google        # 一次性 OAuth 授权，见决策 6
```

- 步骤 id：`admin-token`、`plausible`、`pvuv`、`gsc`、`bing`、`indexnow`、`manifest`。`--only` 与 `--skip` 不能同时使用。
  `manifest` 总会执行，除非被显式跳过；它只读取前面各步骤的结果。
- `--env` 默认 `all`，即 staging 和 production 都处理。只有 `admin-token` 和 `plausible` 两步区分环境。`pvuv`、`gsc`、`bing`、`indexnow`
  只作用于 production：staging 站不应该被收录，也不应该计入对外流量。用 `--env staging` 单独运行时，这四步记为「不适用」。
- 默认是计划模式：每一步只做读取（查询现状、核对凭据是否存在且有效），输出将要执行的动作。加 `--apply` 才写入。
- 每一步的结果状态只有五种：`ok`（已就绪，无需动作）、`planned`（计划模式下有待执行的动作）、`done`（本次已执行）、
  `blocked`（缺凭据或缺配置，附带缺失项和取得方法）、`failed`（调用出错，附带状态码或服务商错误码）。
  另有「不适用」（`n/a`，如插件未启用、只作用于 production 的步骤在 `--env staging` 时），它不是结果，不计入退出码。
  某一步 `blocked` 或 `failed` 时，后续不依赖它的步骤照常执行。依赖关系只有两条：`bing` 和 `gsc` 都依赖 Cloudflare DNS 凭据；
  `manifest` 汇总所有步骤。
  实现（W1）：注册表 `scripts/growth/steps/index.mjs` 的顺序即运行顺序；Cloudflare DNS 凭据的核对是内部步骤 `cloudflare-dns`
  （不能用 `--only` / `--skip` 点名，被依赖时自动带上）。依赖分两种：`deps` 为硬依赖，被依赖的步骤 `blocked` / `failed` 时本步骤直接 `blocked`；
  `uses` 为软依赖，只保证先运行，结果由步骤自己判断。`gsc` 和 `bing` 对 `cloudflare-dns` 用软依赖，因为已验证的站点不需要写 DNS（决策 6、8，任务 7.4）。
- `--days` 只作用于 `admin-token`（决策 4）；`--timezone` 是新建 Plausible / pvuv site 的时区，默认 `Etc/UTC`；`--write-config` 见决策 7。
- 退出码：`0` 表示没有 `failed` 也没有 `blocked`；`1` 表示有 `failed`；`2` 表示参数错误；`3` 表示只有 `blocked`。
  内部步骤（`cloudflare-dns`）的 `blocked` / `failed` 照常显示原因，但不直接计入退出码和结果汇总：真正需要写 DNS 的 `gsc` / `bing` 域名会自己报 `blocked`，
  退出码由它们体现；已验证的站点不会因为缺少 Cloudflare 凭据而让整次运行变成「仅阻塞」（W4 修订）。
- **项目名**决定钥匙串条目的后缀（决策 11）和清单文件名。取值顺序：`--project` → 环境变量 `GROWTH_PROJECT` → git 远端 `origin` 的仓库名
  → 根 `package.json` 的 `name`。默认取仓库名而不是包名，因为衍生项目的包名可能是简称：xuanxue-saas 仓库的包名是 `xuanxue`，
  而增长官和主人按仓库名使用 `growth-admin-mcp-xuanxue-saas`、`growth-db-xuanxue-saas`。模板仓库的仓库名和包名都是 `saas-template`。
  项目名只允许小写字母、数字、`.`、`_`、`-`。命令开头输出项目名及其来源；`--project` 或 `GROWTH_PROJECT` 与 git `origin` 仓库名不一致时输出警告。
- `--app-url` 必须是 https（参数错误）。wrangler 中的 `APP_URL` 不在目标推导时校验，以免一个环境的配置让整条命令无法运行；
  `admin-token` 在向端点发送令牌之前校验它除本机地址外是 https，不合规时只有这一步报 `blocked`。

**目标站点的推导**全部来自已提交的配置，命令自己不编造：

| 用途 | 来源 |
|---|---|
| 环境的站点地址（MCP 端点、站点地图） | `apps/web/wrangler.jsonc` 对应环境的 `APP_URL`；selfhost 没有已提交的环境值，用 `--app-url` 参数传入 |
| 生产访问域名列表 | `PLAUSIBLE_SITES` 的键（多站）；未配置时取 `APP_URL` 的域名 |
| Plausible site id | `PLAUSIBLE_DOMAIN` 与 `PLAUSIBLE_SITES` 的值；两者都为空时该环境的 `plausible` 步骤报「不适用」（与 spec 一致） |
| pvuv 域名 | 生产访问域名列表 |
| 管理员 MCP 是否启用 | `template.config.ts` 的 `plugins['admin-mcp']` |
| 目标与属性清单 | `packages/shared/src/analytics.ts` 的 `ANALYTICS_EVENTS` 去掉 `page_view`，以及 `AnalyticsProps` 的键 |

### 3. 密钥处理

- **存放**：所有凭据放在登录钥匙串的 generic password 中，以 `service`（即下文的「条目名」）区分。命令写入的条目 `account` 统一为 `growth`；主人手工存入的条目（如 `pvuv-provision-token`）的 `account` 不限，读取只按条目名匹配。
  每个条目都可以用同名环境变量覆盖（便于非 macOS 或临时使用），优先级是环境变量高于钥匙串。
- **读取**：`security find-generic-password -s <条目> -w`（只按条目名匹配；同名条目多于一个时报 `blocked` 并提示删除重复项）。输出只读入内存，不写文件。
- **写入**：只有 `admin-token` 和 `login google` 会写钥匙串。写入通过 `security -i` 从标准输入读取命令，
  这样密钥不会出现在任何进程的参数列表里（`ps` 看不到）。写入后再读回一次，比对哈希确认写成功。
- **输出与日志**：统一经过一个 `redact` 层，它掌握本次运行读到或生成的全部密钥值，输出前逐一替换。
  HTTP 错误只保留状态码和服务商的错误码字段，不带响应体。所有测试断言输出中不包含注入的假密钥。
- **子进程**：传给 `ssh`、`security`、`dig` 的参数都不含密钥。Plausible 调用的参数（域名、目标名、属主邮箱）不是密钥，
  以 base64 编码的 JSON 传递，见决策 5。
- **仓库**：命令只在两处写已跟踪文件，都只含公开标识：pvuv 的 `--write-config`（公开的 site id，见决策 7），
  以及执行模式下的数据源文档 `docs/growth-sources.md`（决策 10）。每次运行的清单另写到已忽略的 `test-results/growth/`。

### 4. 步骤 `admin-token`：命令行签发只读令牌

**做法**：把 `tokens.ts` 中的纯逻辑抽到 `plugins/admin-mcp/src/token-core.ts`，该文件没有路径别名，也不依赖 web 运行时。
抽出的内容包括：生成令牌（`xat_` 加 32 字节 base64url）、SHA-256 摘要、前 12 位前缀、scope 校验，以及按 `maxTokenDays` 计算到期时间。
后台的 `tokens.ts` 改为调用它，行为不变。命令行导入 `token-core.ts` 和 `template.config.ts`，读取部署实际生效的 `maxTokenDays`，
然后用 `postgres` 驱动直连目标数据库执行写入。驱动沿用 `scripts/production/migrate.mjs` 的 `createRequire` 方式，从 db 工作区加载。

**身份**：签发者是「引导管理员」，即 `GROWTH_ADMIN_EMAIL` 指定的用户。签发前先在同一事务里核对四个条件：该用户存在、`role = 'admin'`、未封禁、邮箱已验证。
任一条件不满足就报 `blocked`。命令不会提升任何人的权限。

**写入**（单个事务，连接使用 `app` 角色，它能插入令牌和审计行，但不能改写审计）：

1. 插入 `admin_api_token`：`scopes = ['admin:read']`，名称固定为 `growth-bot`，有效期默认 90 天。
   `--days` 可以调整，上限取 `min(365, maxTokenDays)`，与后台一致。
2. 插入审计行：`action = 'admin.api_token.create'`，操作人是该管理员，`meta` 中有 `name`、`prefix`、`scopes`、`expiresAt` 和 `via: 'cli'`。
   不写令牌值，也不写哈希。

**绕过 step-up 的理由**：后台创建令牌要求 step-up，是为了防止被盗会话签出令牌。命令行能直连数据库，本身就要求持有比管理员会话更强的凭据
（数据库直连串），而且只签发只读 scope。主人 2026-12-02 已同意自动签发只读令牌。`admin:write` 令牌不提供命令行签发入口。

**幂等与轮换**：

- 计划模式：读取钥匙串中现有的令牌，在内存中计算它的哈希，到数据库查询对应行的状态（是否存在、是否吊销、到期时间）。
  然后对 `APP_URL/api/admin/mcp` 调用一次 `tools/call ping`。判定规则：
  有效且距到期超过 14 天时记为 `ok`；
  不存在、已吊销、已过期，或者距到期不足 14 天时记为 `planned`（需要轮换）；
  加 `--rotate` 时强制记为 `planned`。
- `--apply` 时按以下顺序执行：
  1. 签发新令牌（第一个事务）。
  2. 用新令牌调用 `ping`，期望返回 `pong`。
  3. 写入钥匙串，并读回核对。
  4. 吊销同一管理员名下名称为 `growth-bot` 且不是新令牌的全部令牌（第二个事务，每个令牌写一条 `admin.api_token.revoke` 审计，`meta.via = 'cli'`）。
- 第 2 步或第 3 步失败时，立即吊销刚签发的新令牌，这一步报 `failed`。钥匙串如果已经被改动（写入命令已执行，但读回核对失败），
  把原值写回；原来没有条目时删除，但只有签发前确认过条目不存在才删除，无法确定时不删并在 summary 中说明；写回也失败时，summary 明确说明钥匙串已变，并给出原令牌的前缀。回滚吊销本身失败时，提示到后台吊销新令牌的前缀。
  第 4 步失败时报 `failed`，但新令牌已经可用；下次运行会继续吊销残留的旧令牌。
- **签发前的预检**（都在连接数据库或签发之前，计划模式同样执行）：
  - 钥匙串条目可写：同名多条、条目不是本命令写入的（`account` 不是 `growth`，例如主人手工存过同名条目）时报 `blocked`，不要等到已经签发、吊销之后才发现；
  - 钥匙串读取：只有 `security` 退出码 44 表示条目不存在；其他失败（拒绝授权、钥匙串锁定、SSH 或无图形界面会话中的 36 / 51）报 `blocked`，不签发，避免把读不到当成没有而覆盖原条目；
  - 防连错环境：每个环境输出数据库的「主机:端口/库名」（不含用户名和密码，主机名去掉 Neon 的 `-pooler`）；同一次运行中 production 与 staging 解析到同一个主机和库名时报 `blocked`。
    这项检查只在同一次运行同时选了两个环境时生效，单跑一个环境时没有防护（写进 runbook）；
- 钥匙串中的令牌属于另一位管理员且仍有效时，新令牌写入钥匙串后吊销它（审计记在引导管理员名下，`meta.reason = 'replaced-in-keychain'`）；吊销失败时提示到后台吊销该前缀。
- 签发函数自身再校验一次有效期 `1..min(365, maxTokenDays)`，不只依赖入口参数校验。
- 同一项目、同一环境不要并发运行本命令：两次运行可能互相吊销对方刚签发的令牌（写进 runbook，任务 5.1）。
- 插件未启用时报「不适用」。端点返回 404 时（已部署的版本没有这个插件）报 `blocked`。

**钥匙串条目**：production 为 `growth-admin-mcp-<项目名>`，staging 为 `growth-admin-mcp-<项目名>-staging`（项目名见决策 2，xuanxue-saas 为 `growth-admin-mcp-xuanxue-saas`）。
一个部署服务多个站时（如 xuanxue），每个环境只有一个令牌，因为 MCP 端点属于部署而不属于域名。端点记在清单里，取 `APP_URL` 对应的地址。

### 5. 步骤 `plausible`：经 SSH 调用 `bin/plausible rpc`

**核实结果**（2026-12-02，analytics 仓库拉取上游标签 `v3.2.1`，提交 `e4f5a87a`，对照源码；线上镜像为 `ghcr.io/plausible/community-edition:v3.2.1`）：

- 官方 Sites API 在社区版中不可用，与初步评估一致。Plugins API（`/api/plugins`）在社区版中存在，可以建目标和属性，
  但它的令牌是逐站在后台创建的，也不能建站，因此不采用。
- 容器入口 `rel/docker-entrypoint.sh` 遇到未知子命令时执行 `exec "$@"`，所以可以运行
  `docker compose exec -T plausible /app/bin/plausible rpc '<表达式>'`，在正在运行的节点中求值。
- 下表是要调用的函数，都在 v3.2.1 源码中核对过：

| 目的 | 函数（v3.2.1） | 说明 |
|---|---|---|
| 找属主 | `Plausible.Repo.get_by(Plausible.Auth.User, email: email)` | 属主是实例管理员账号，现有 site 都在它的个人 team 下 |
| 查 site | `Plausible.Sites.get_by_domain(domain)` | 返回 `nil` 或 `%Site{}`；`domain` 字段就是 site_id |
| 建 site | `Plausible.Sites.create(user, %{"domain" => d, "timezone" => tz})` | 内部用 `Ecto.Multi`，成功时返回 `{:ok, %{site: site}}`。`team` 为 `nil` 时调用 `Teams.get_or_create(user)`。社区版 `site_limit` 为 `:unlimited`。该函数本身不幂等，所以先调用 `get_by_domain` |
| 建目标 | `Plausible.Goals.find_or_create(site, %{"goal_type" => "event", "event_name" => name})` | 走 upsert，可重复执行 |
| 列目标 | `Plausible.Goals.for_site(site)` | 计划模式用 |
| 自定义属性 | `Plausible.Props.allow(site, keys)` | 与现有列表合并后去重，可重复执行。依赖的 `Billing.Feature.Props.check_availability` 在社区版中可用：`Teams.on_trial?/1` 在社区版中恒为 `true`，所以拿到全部功能 |
| 读属性 | `site.allowed_event_props` | 计划模式用 |

**调用方式**：本机执行 `ssh <别名> 'cd <目录> && docker compose exec -T plausible /app/bin/plausible rpc "<表达式>"' </dev/null`。
表达式是固定模板，参数写成 `Jason.decode!(Base.decode64!("<base64>"))`，内容是 `{ owner, timezone, sites: [...], goals: [...], props: [...] }`。
base64 字符集不含引号、`#{` 和 shell 元字符，因此不存在注入。表达式最后用 `IO.puts(Jason.encode!(结果))` 输出 JSON，
本机解析后得到每个 site 的 `existed`、`created`、`goals_added` 和 `props_added`。
计划模式使用另一个只读表达式，它只查询，不调用 `create`、`find_or_create` 或 `allow`。

**已核实（2026-12-02，任务 2.1，在 `plausible-ecs` 上只读实测）**：

- compose 目录 `/opt/plausible/deploy`，服务名 `plausible`（另有 `plausible_db`、`plausible_events_db`），镜像 `ghcr.io/plausible/community-edition:v3.2.1`，
  容器内 `/app/bin/plausible rpc '<表达式>'` 可用。
- 可用的调用形式：`ssh plausible-ecs 'cd /opt/plausible/deploy && docker compose exec -T plausible /app/bin/plausible rpc "<表达式>"' </dev/null`，
  表达式内的双引号写成 `\"`，参数用 `Jason.decode!(Base.decode64!(\"<base64>\"))` 传入。
- `IO.puts(Jason.encode!(结果))` 的输出**能**回到本机标准输出；表达式的返回值本身不打印。表达式抛异常时退出码为 1，
  异常与堆栈出现在输出中，实现只保留「rpc 报错」与退出码，不回显输出。
- 模板 staging site `saas-template-staging` 已存在（时区 Asia/Taipei），`allowed_event_props` 为 5 个属性，目标包含事件字典的 8 个事件目标，
  另有 Plausible 自动建的 4 个非本模板目标（`Form: Submission`、`File Download`、`Outbound Link: Click`、`404`）。
  计划判断只看本模板的 8 个事件目标与 5 个属性，其他目标不动、不报差异。
- 已实测的只读表达式：`p = Jason.decode!(Base.decode64!(\"<b64>\")); s = Plausible.Sites.get_by_domain(p[\"domain\"]); r = if s, do: %{existed: true, goals: Enum.map(Plausible.Goals.for_site(s), fn g -> g.event_name end), props: s.allowed_event_props || []}, else: %{existed: false}; IO.puts(Jason.encode!(r))`。
  实现（`scripts/growth/steps/plausible.mjs`）把它扩展为一次处理该环境的全部 site。

**本地实例演练（2026-12-02，不涉及线上实例与任何凭据）**：在本机用 docker 按 analytics 仓库 `ops/selfhost-deploy` 的 `deploy/compose.yml`
起了一套临时的 Plausible CE（镜像 `ghcr.io/plausible/community-edition:v3.2.1`、ClickHouse 24.12、Postgres 16，临时卷，只监听 `127.0.0.1`），
用 rpc 以 `Plausible.Auth.User.new` 建了一个属主用户，演练后已 `docker compose down -v` 删除容器与卷。

- 方法：通过 `run()` 的可注入执行器，把 `ssh <别名> <远端命令>` 换成本机 `sh -c <远端命令>`（远端命令原样：`cd <目录> && docker compose exec -T plausible /app/bin/plausible rpc "<表达式>"`），
  并核对远端命令中去掉 base64 后的表达式与 `READ_EXPRESSION` / `WRITE_EXPRESSION` 逐字相同。属主邮箱经环境变量 `GROWTH_PLAUSIBLE_OWNER_EMAIL` 注入。
- 预置：`drill-partial.example`（只有 3 个目标、2 个属性）、`drill-props.example`（8 个目标外加一个非本模板的 `404` 目标、没有属性）；`drill-new.example` 不存在。
  三个 site 写进同一个环境的 `PLAUSIBLE_SITES`，一次 rpc 处理。
- 结果（`--env staging --only plausible --timezone Asia/Taipei`）：
  - 计划模式：`planned`，三个 site 的缺项分别为「新建 site + 8 个目标 + 5 个属性」「5 个目标 + 3 个属性」「5 个属性」，与预置一致；
  - 执行模式：`done`，三条路径（新建 site、补目标、补属性）都成功；新 site 时区为 `Asia/Taipei`，所在 team 的属主是该用户；`404` 目标保持不动；
  - 再次运行计划模式与执行模式：都是 `ok`（执行模式只做一次只读查询，不调用写入表达式）；
  - 属主邮箱在实例中不存在、又需要新建 site 时：写入结果带 `error: owner_not_found`，步骤报 `failed` 并给出手工清单；
  - 表达式抛异常时 rpc 退出码为 1（另用 `raise` 实测）。
- 返回形状与 Elixir 1.18 假模块演练一致：每个 site 一个对象，只读为 `domain`、`existed`、`goals`、`props`，写入为 `domain`、`existed`、`created`、`goals_added`、`props_added`（或 `error`）；
  输出只有一行 JSON，没有其他日志行。差异只有两点，都不影响解析：JSON 键的顺序不同（Jason 不保证顺序）；`Goals.for_site` 按 id 倒序返回目标，并包含非本模板的目标。
  没有需要修正的表达式。

**属主邮箱的可见性**：属主邮箱只在需要新建 site 时出现在写入表达式的 base64 参数里，终端输出、清单和仓库中都没有它。但 base64 是 `ssh` 命令行参数的一部分，
在本机和 stats 服务器上（`docker compose exec` 的进程参数）用 `ps` 都能看到并解码。邮箱不是密钥，这里接受这一点，不改为经标准输入传递；
测试中「远端命令不含邮箱明文」的断言只说明命令行里没有明文、参数无法注入，不代表邮箱被隐藏。

**参数**：

| 变量 | 默认 | 含义 |
|---|---|---|
| `GROWTH_PLAUSIBLE_SSH` | `plausible-ecs` | SSH 别名，本机 `~/.ssh/config` 中已有 |
| `GROWTH_PLAUSIBLE_DIR` | `/opt/plausible/deploy` | compose 目录 |
| `GROWTH_PLAUSIBLE_OWNER_EMAIL`（钥匙串 `growth-plausible-owner-email`） | 无；只在需要新建 site 时必填 | 实例属主账号邮箱。不是密钥，但属于个人信息，不进仓库、不打印；只在写入表达式的 base64 参数中出现（`ps` 可见并可解码，见上文「属主邮箱的可见性」） |
| `--timezone` | `Etc/UTC` | 新建 site 的时区，已有 site 不修改 |

**兜底**：SSH 不可用、rpc 报错，或者以后实例升级后函数签名变了，这一步就报 `failed`，同时输出需要在后台手工完成的清单：
site、8 个目标、5 个属性。可以用浏览器（ego lite）按 `docs/analytics.md` §4 操作。实例升级时，用任务 2.4 加入的只读冒烟重新核对函数。

### 6. 步骤 `gsc`：Google 用桌面 OAuth，资源所有权落在主人账号

**核实结果**（Google 官方文档，2026-12-02）：

- Site Verification API：`POST https://www.googleapis.com/siteVerification/v1/token`，请求体为
  `{"site":{"type":"INET_DOMAIN","identifier":"<域名>"},"verificationMethod":"DNS_TXT"}`，返回 `{method, token}`，`token` 就是要写入 TXT 记录的值。
  验证接口是 `POST .../webResource?verificationMethod=DNS_TXT`，请求体为同一个 `site`。
  所需 scope 为 `https://www.googleapis.com/auth/siteverification`。
  验证成功后，**当前授权的账号**成为所有者；`owners` 字段可以追加其他邮箱。
  文档写明所有操作都需要用户授权，没有提到服务账号可以验证。
  [getToken](https://developers.google.com/site-verification/v1/webResource/getToken) ·
  [insert](https://developers.google.com/site-verification/v1/webResource/insert) ·
  [update](https://developers.google.com/site-verification/v1/webResource/update)
- Search Console API：`PUT https://www.googleapis.com/webmasters/v3/sites/{siteUrl}` 添加资源（`siteUrl` 为 `sc-domain:<域名>`，需要 URL 编码），
  `PUT .../sites/{siteUrl}/sitemaps/{feedpath}` 提交站点地图，scope 为 `https://www.googleapis.com/auth/webmasters`。
  [sites.add](https://developers.google.com/webmaster-tools/v1/sites/add) ·
  [sitemaps.submit](https://developers.google.com/webmaster-tools/v1/sitemaps/submit)
- OAuth 应用处于「Testing」发布状态、用户类型为 External 时，除了基本资料 scope 以外的刷新令牌 **7 天后过期**。
  [OAuth 2.0 过期规则](https://developers.google.com/identity/protocols/oauth2#expiration)

**决定**：使用 **OAuth 桌面应用客户端**，以主人本人的 Google 账号授权，不使用服务账号。理由有三：

1. 资源所有权会直接落在主人账号上，不需要再把人加为所有者。
2. 文档没有说明服务账号能用 Site Verification；即便能用，所有权也会落在服务账号上，还要再转给主人。
3. 主人只需授权一次。

OAuth 同意屏幕用 External 类型并**保持 Testing 状态**，主人账号是唯一的测试用户（2026-12-03 主人实际走通）。
发布为 In production 要求品牌页填写应用首页、隐私权政策和授权网域，首页必须在已验证的自有域名上，模板不默认要求；
代价是刷新令牌 7 天过期，需要定期重跑 `login google` 续期，过期时 `gsc` 报 `blocked` 并提示重新授权。
授权时会看到「未经 Google 验证」提示，主人确认即可。具备上述品牌条件的项目可以自行发布；使用 Workspace 组织账号时也可以用 Internal 类型。
[目标对象与发布状态](https://support.google.com/cloud/answer/15549945?hl=en) ·
[品牌信息](https://support.google.com/cloud/answer/15549049?hl=en)（2026-12-03 核对）

`pnpm growth:provision login google` 在本机 `127.0.0.1` 的随机端口上起回调，使用 PKCE，一次申请 `siteverification` 和 `webmasters` 两个 scope，
拿到刷新令牌后写入钥匙串，全程不打印。之后每次运行都用刷新令牌换取短期访问令牌，只放在内存中。

**确认授权账号**（评审 S2）：授权地址里的 state 与 code_challenge 会出现在 `open` 的参数和终端输出中，本机其他进程可能抢先访问回调地址，
主人也可能登录了多个 Google 账号，因此 login 另外申请 `openid email` 两个 scope，**只用于**从令牌端点返回的 ID token 中读出授权账号邮箱。
ID token 经 HTTPS 直接取自 Google 令牌端点，按 OIDC 规范可不校验签名，但核对 `aud`（本客户端）、`iss`（`accounts.google.com`）、`exp` 与 `email_verified`（必须为 true，缺少即拒绝）
（[OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect)，2026-12-02）。邮箱打印在本机终端；
配置了期望账号（钥匙串 `growth-google-account` / 环境变量 `GROWTH_GOOGLE_ACCOUNT`，见决策 11）时，授权账号必须与之一致（大小写不敏感），
否则报错且不写入刷新令牌，并经 `POST https://oauth2.googleapis.com/revoke`（令牌放在表单正文，不进 URL）吊销刚签发的令牌，吊销失败只告警
（[Token revocation](https://developers.google.com/identity/protocols/oauth2/native-app)，2026-12-02）；未配置时只打印邮箱并提示可以配置。邮箱是个人信息，不进清单、`docs/growth-sources.md` 或日志文件。
所有 Google（OAuth 与 API）、Bing、Cloudflare 请求都设置 `redirect: 'error'`，令牌或 key 不会随重定向发往别的地址。

**流程**（只针对 production，按访问域名逐个处理）：

1. 资源名取 `sc-domain:<Cloudflare zone 名>`，即注册域名，它覆盖全部子域名。如果访问域名本身是子域名（例如 `app.example.com`），
   资源仍然建在 zone 上，站点地图提交 `https://<访问域名>/sitemap.xml`。多个访问域名属于同一 zone 时，只建一个资源，提交多个站点地图。
2. 计划模式：调用 `GET webmasters/v3/sites`。资源已存在且 `permissionLevel` 为 `siteOwner` 时记为 `ok`，否则列出要执行的动作。
   主人账号已是覆盖该访问域名的 `sc-domain:` 资源的 `siteOwner` 时（例如 xuanxue 两站），只核对站点地图，**不需要 Cloudflare 凭据**；
   其余域名才需要查 zone，此时 Cloudflare 凭据不可用就让该域名 `blocked`。
3. `--apply`：
   1. 用 Cloudflare 按访问域名查找 zone（最长后缀匹配）。zone 要在 `getToken` 之前查到，因为 `getToken` 的 `identifier` 就是 zone 名（实现时调整的顺序，W4）。
   2. 调用 `getToken` 取得 TXT 值。
   3. 在 zone 根上找内容相同的 TXT 记录，没有就创建（`content` 带引号，TTL 为自动）。
   4. 用 DoH（`https://cloudflare-dns.com/dns-query`）轮询，直到这条 TXT 可见，最多等 5 分钟。不用本机 `dig`，因为本机的代理会返回 fake-ip。
   5. 调用 `webResource.insert`。
   6. 调用 `sites.add`。
   7. 调用 `sitemaps.submit`。
- TXT 记录**保留不删**。Google 会定期复查，删掉记录就会丢失验证。
- 找不到 zone（DNS 不在 Cloudflare）时该域名 `blocked`，输出需要手工添加的 TXT 记录名与值（`getToken` 不改变任何状态，计划模式也会调用它取值）。
- Cloudflare 凭据取自钥匙串 `cloudflare-api-token`（环境变量 `GROWTH_CLOUDFLARE_API_TOKEN`），见决策 11。
- **6.3 的结论（2026-12-03）**：`sc-domain:arcanumber.com` 原本已在主人账号下（`permissionLevel = siteOwner`），命令判为已就绪，没有调用 `getToken` / `webResource.insert`，没有新增 TXT。上面第 1–5 步的 DNS TXT 验证写入路径**仍未在真实域名上实测**，留待第一个新站，做法见 runbook「尚未在真实域名上实测的路径」。

### 7. 步骤 `pvuv` 与模板的 pvuv 配置

**核实结果**（[pvuv API 文档](https://api.pvuv.ai/docs/api.md)、[接入文档](https://api.pvuv.ai/docs/tracking.md)，2026-12-02，页面未标注版本）：

- 认证方式为 `Authorization: Bearer pvuv_…`。建站需要「全站点」范围、用途为「read, edit funnels, create sites」的令牌。
  只读令牌或单站点令牌调用会返回 403。
- `POST /v1/sites` 的请求体为 `{domain | domains[], name?, timezone?}`。域名已存在时返回已有的 site，并带 `created: false`。每个账号最多 100 个 site。
- 按域名查询：`GET /v1/sites/lookup?domain=`（同时匹配带和不带 `www.` 的形式）。列表：`GET /v1/sites`，也可以用来验证令牌（401 表示令牌无效）。
- 脚本地址为 `https://www.pvuv.ai/f.js`，属性包括 `data-site`、`data-api="https://in.pvuv.ai"`、`data-exclude`（逗号分隔的 glob）。
  CSP 需要放行 `script-src https://www.pvuv.ai` 和 `connect-src https://in.pvuv.ai`。页面域名必须是该 site 已登记的域名，否则事件会被拒绝。
- **只读实测**（任务 3.1，2026-12-02，协调者用 `pvuv-provision-token` 调用，脱敏形状见 `scripts/growth/steps/pvuv.fixtures.json`）：
  - `GET /v1/sites/lookup?domain=<域名>` 返回 HTTP 200：`{ domain, sites: [{ site_id, name, domains, timezone, created_at }], registered_elsewhere }`，
    site id 的字段名是 **`site_id`**，`created_at` 为数字时间戳。xuanxue 的两个生产域名 `arcanumber.com`、`ganjiday.com` 返回的 `site_id`
    与 xuanxue 代码 `apps/web/src/features/site/pvuv.ts` 中写死的 id 一致。未登记的域名同样返回 200，`sites` 为空数组，`registered_elsewhere: false`。
  - `GET /v1/sites` 返回 HTTP 200：`{ sites: [{ site_id, name, domains, timezone, created_at }] }`。无效令牌返回 HTTP 401：`{ "error": "bad token" }`，
    即服务商错误码在 `error` 字段。
  - **未实测**：`POST /v1/sites` 是写操作，不在只读实测范围内，其响应（含 `created` 字段与 id 的字段名）未经核实。
    因此实现在建站后再调用一次 `lookup` 取 `site_id`，不依赖 POST 响应中 id 的字段名；`created` 字段只用于展示，缺失也不报错。
    首次真实建站（任务 6.3 或 7.x）时记录 POST 响应形状并写回这里。

**步骤行为**：令牌取自钥匙串 `pvuv-provision-token`（主人已存入）。计划模式下对每个生产访问域名调用 `lookup`；
`--apply` 对缺失的域名调用 `POST /v1/sites`，参数为 `{domain, name: <项目名>, timezone}`，因为接口本身在域名已存在时返回已有 site，重复执行是安全的。
得到 site id 后，与已提交配置中的 `PVUV_SITE` / `PVUV_SITES` 比较。不一致时，计划中输出应该写入的值。
`--write-config` 与 `--apply` 同时给出时才写入，因为写已跟踪文件也算写入，计划模式不写任何东西。
写入时改 `apps/web/wrangler.jsonc` 的 `env.production.vars`（沿用 `create-project.mjs` 修改 wrangler 文件的文本替换方式，保留注释），
以及 `template.config.ts` 的 `analytics.pvuvSites`（供 selfhost 预渲染使用；只在顶层 `analytics` 段内匹配，注释、字符串和其他段里的同名写法不读也不改）。
一律只写 `PVUV_SITES` 映射，单站也写成一项；在已有映射上更新本次的域名，其他域名的项保留。不写也不新建 `PVUV_SITE`：
兜底会让所有未登记的访问域名（workers.dev 预览、别名）都计入这个 site。已有的 `PVUV_SITE` 保留不动，并在输出中写明。
已有映射格式错误时步骤报 `blocked`、不写。wrangler 与 `template.config.ts` 各自核对，只改不一致的那个文件。
不带 `--apply` 时（包括单独使用 `--write-config`，这不算参数错误），步骤照常出计划，在 actions 中列出将写入的文件、键、值和被保留的已有值。
site id 本来就会出现在页面上，属于公开值，可以提交；改完之后由维护者提交并重新部署。

**模板接入**（与 Plausible 多站对称）：

| 配置 | 位置 | 含义 |
|---|---|---|
| `PVUV_SITE` | web `wrangler.jsonc` 各环境 `vars` / selfhost `.env` | 单站时的 site id；多站时作为未登记域名的兜底，留空表示不统计 |
| `PVUV_SITES` | 同上 | `host=siteId,...`，解析规则与 `PLAUSIBLE_SITES` 相同（共用一个解析器） |
| `analytics.pvuvSite` / `analytics.pvuvSites` | `template.config.ts` | selfhost 预渲染时读取，与 `plausibleSites` 的做法一致；默认空串 |

- 只有 web 需要这两个变量，因为 pvuv 没有服务端事件。jobs 不加。
- **头部**：配置为空、`features.analytics === false`、应用区路径（`APP_AREA_PREFIXES`）或敏感页（见下文「敏感地址」）时，什么都不输出；
  未配置时页面与现在逐字节相同。根 loader 用一个服务器函数 `getAnalyticsSites` 同时取 Plausible 与 pvuv 配置，未配置 pvuv 时 loader 数据不带 `pvuv` 键，
  客户端重跑根 loader 也不多发请求。
  否则输出一段不执行的内联 JSON `<script type="application/json" id="saas-pvuv">{sites, fallback, scriptUrl, api, exclude}</script>`。
  浏览器端在检查 DNT / GPC 之后，按 `location.hostname` 解析出 site，空闲时再插入一次 `f.js`，带上 `data-site`、`data-api` 和 `data-exclude`。
  `data-exclude` 由 `APP_AREA_PREFIXES` 与敏感页（含每种语言前缀）生成，每个前缀写两项 `/app,/app/*`，避免误伤 `/apple` 这样的路径；
  f.js 的 `*` 变成 `.*`、可跨多段路径，没有 `**` 写法。
  单站和多站使用同一种输出，因为预渲染的 HTML 被所有域名共用。用 JSON 而不是可执行的内联脚本，是为了不放宽 CSP 的 `script-src`。
- **加载方式**（W3 后续 a，2026-12-02）：`pvuv.ts` 负责头部配置、site 解析、空闲调度与事件转发；传输闸、改写规则与插入 f.js 在分包 `pvuv-loader.ts` 中
  （结构同 xuanxue-saas 的同名文件），`loadPvuv` 在解析到 site、通过 DNT / GPC 与应用区 / 敏感页判断后，等浏览器空闲才 `import()` 它，未配置 pvuv 的项目不在水合包里下载这约 3.7 KB（gzip）。
  `requestIdleCallback` 超时为 4 秒，不支持时从页面加载完成后延迟 1.5 秒。等待空闲与加载期间的重复调用共用同一次初始化。
  加载前与插入前都核对当前地址，客户端跳进了应用区或敏感页则停止初始化。公开页之间跳转时由 f.js 采集启动时所在的页面。
  失败关闭：分包加载失败、传输闸安装抛错或 `pvuvTransportGuardActive()` 为 false 时不插入 f.js，下次路由变化时重试。
  等待空闲和加载期间的自定义事件照常进入 `window.pvuv.q`（上限仍为 100）；加载结束而没有插入 f.js 时整个队列丢掉，之后 `sendPvuvEvent` 也不再转发。
  客户端与根路由 `head()` 一样按已匹配路由的末项路径（`matches.at(-1).pathname`）、在 layout effect 中调用 `startPvuv`（与新 head、新页面同一次提交，且先于页面组件的 effect，定价页的 `paywall_view` 等事件因此能在加载期间排队），而不是导航一开始就变的 `location`：根路由 head 要等匹配解析完才输出新页面的 `#saas-pvuv`，
  从敏感页（没有这段配置）客户端跳到公开页时，按 `location` 触发会读到旧 head（main 上原有的问题，本次 e2e 改为水合后断言时暴露）。
- **事件**：`trackEvent` 在已有门禁之后，把客户端事件转发给 `window.pvuv`，只在本文档已安排初始化或已插入 f.js、当前页面不是应用区或敏感页时才转发。
  `f.js` 对自定义事件不检查 `data-exclude`，所以要自己挡住应用区。遇到保留名（`pageview`、`page_view`、`page_leave`、`outbound_click`、`identify`）时不转发。
  脚本加载前的事件进入队列，队列上限 100 条。永远不调用 `identify`。这些规则移植自 xuanxue 的实现。
- **CSP**：只要 `PVUV_SITE` 或 `PVUV_SITES` 有一个非空，就在 `script-src` 中加 `https://www.pvuv.ai`，在 `connect-src` 中加 `https://in.pvuv.ai`；
  `img-src`、`frame-src` 等其他指令不放行上报地址（f.js 只用 fetch 与 sendBeacon 上报）。
- **门禁**：`check-wrangler-envs` 校验映射格式，并要求 staging 与 production 不共用任何一个 pvuv site id。
  `check-site-isolation` 按被检查的域名，核对 `#saas-pvuv` 解析出的 site 是否符合期望；期望为空时，页面不得出现这段配置。
  同一页面的 `f.js` 来源（静态脚本、项目自有的内联加载器、模板的 `#saas-pvuv` 配置）多于一个时报错，
  因此已有自有实现的项目要先删除自有加载器，再启用模板变量（runbook 的「从项目自有实现迁移」）。
- 与「分析工具单选」不冲突：`features.analytics` 仍然只选择产品漏斗工具。pvuv 和 Cloudflare Web Analytics 一样，是附加的流量统计，
  但同样受 `features.analytics=false` 和 DNT / GPC 约束。

**敏感地址**（PR #558 评审 M1，2026-12-02；修法与 xuanxue-saas 统一，由协调者确定）

f.js 的实际行为（读 https://www.pvuv.ai/f.js 压缩代码，2026-12-02；xuanxue-saas 在生产上用假令牌实测确认）：
- 每个事件（pageview、page_leave、not_found、自定义 event、identify）都带 `u`（完整 `location.href`，含查询串与 hash）和 `r`（上一个完整地址），
  没有裁剪、脱敏或改写钩子；首次到访的 first-touch 还记录 `document.referrer`。
- 只在初次加载与 pathname 变化时更新 `u`；同路径的 `replaceState`（例如读到令牌后从地址栏去掉）不更新，所以「去掉地址栏里的令牌」没有用。
- pathname 变化时先把上一个完整地址记为 referrer 再判断排除，被 `data-exclude` 排除的页面照样成为下一页的 referrer；
  被排除页面只是不发页面浏览、离开、点击与表单事件，自定义事件与 identify 不受排除影响。
- 上报只用全局 `fetch(api + "/in" | "/v", {body: JSON 字符串})` 与 `navigator.sendBeacon(api + "/in", JSON 字符串)`，调用时才读取这两个属性；
  不用 XMLHttpRequest、图片或 iframe。
- 脚本自己不检查 DNT / GPC：是否加载脚本是唯一的门禁，模板在插入前检查。
- 每个页面会往 body 里加一个隐藏链接（`<当前路径>?__pvhp=1`）。`check:links` 按 HTTP 抓取构建产物的 HTML、不执行脚本，
  `check-site-isolation` 只看 head，所以这两项与 SEO 检查都看不到它；对执行脚本的爬虫，页面的 canonical 指向不带查询串的地址。

模板中地址带令牌、一次性 id、回跳地址或个人数据的路由（代码核对，2026-12-02）：

| 路由 | 敏感部分 | 处理 |
|---|---|---|
| `/reset-password`（可带语言前缀） | `?token=` 重置密码令牌（邮件链接） | 敏感页 |
| `/accept-invitation` | `?id=` 空间邀请 id（邮件链接） | 敏感页 |
| `/login`、`/register` | `?redirect=`（可含 `/accept-invitation?id=…`）、`?error=` | 敏感页 |
| `/forgot-password` | 认证流程页，与上面同组 | 敏感页 |
| `/verify-email` | `?error=`；令牌在 `/api/auth/verify-email`，服务端 302 后不带令牌 | 敏感页 |
| `/s/<类型>/<令牌>` | 路径里的分享令牌 | 敏感页 |
| `/share-card/<类型>/<令牌>.png` | 路径里的分享令牌（分享卡片图片） | 敏感页 |
| `/api/auth/verify-email`、`/api/auth/magic-link/verify`、`/api/auth/callback/*`、`/api/newsletter/confirm`、`/api/newsletter/unsubscribe`、`/api/waitlist/invitation`、`/api/files/shared/<令牌>` | `?token=`、`code`/`state`、路径令牌 | 应用区（`/api`），不渲染页面；302 目标不带令牌 |
| `/app/<空间>/billing-return` | 支付回跳的 `token`、`subscription_id`、`providerRef` | 应用区 |
| `/app`、`/account`、`/admin` 内带查询串的页面 | 筛选条件（后台可能含邮箱） | 应用区；同一会话先开过公开页时，客户端跳回公开页会作为 `r` 上报，由改写处理 |
| 任意公开页 | 外部带进来的 `?email=`、`#…` 等 | 由改写处理 |

修法（两层）：
1. **主防线：上报请求改写**。改写规则是纯函数 `apps/web/src/features/analytics/pvuv-rewrite.ts`，传输闸是 `pvuv-transport.ts`，
   两个文件源自 xuanxue-saas PR #322 的 `apps/web/src/features/site/` 同名文件（#322 经三轮评审后的最终版：PR 最后一个提交 854dda30，
   合并提交 a6bd3d56）；模板 0.24.2 起改写规则加入路由段判定（`packages/shared/src/route-path.ts`（原 `pvuv-route.ts`），回收自 headbopcreator #22），与 xuanxue 的版本不再逐字相同。
   - **传输闸**：插入 f.js 之前安装。按解析后的主机名（忽略大小写与末尾的点）判断是否发往上报主机。
     fetch / sendBeacon / fetchLater 发往上报主机的请求只放行 `<data-api>/in`，路径不同或带查询串、hash 时丢弃；sendBeacon 包在
     `Navigator.prototype` 上（`Navigator.prototype.sendBeacon.call` 同样经过）。每一步先检查是否已包过，全部装完才记为已安装；
     包装函数记在模块私有的 WeakSet 中（不能伪造）；别的库在装闸后再包一层 fetch 时会再包一层传输闸，内外两层靠模块私有标记协作，
     同一请求只改写、计数一次。元素地址属性先按浏览器规则去掉制表符与换行再判断整串（srcset、ping 另逐个候选判断）。
     调用方（`pvuv-loader.ts` 的 `insertPvuvScript`，经 `pvuv.ts` 的 `loadPvuv` 调用）在安装抛错时由 `loadPvuv` 捕获，并在插入 f.js 前用 `pvuvTransportGuardActive()` 确认 fetch 与 sendBeacon 都已是包装函数，
     否则不插入、下次路由变化时重试（半装状态下加载 f.js 会失败开放）。
     正文交给改写函数，正文不是字符串、改写函数抛错或返回 null 时整个请求丢弃（fetch 返回本地 204，sendBeacon 返回 false）。
     `XMLHttpRequest`、`WebSocket`、`EventSource` 指向上报主机时直接抛错；img / iframe / script / link / form / source 等元素的地址属性
     （含 `setAttribute`）指向上报主机时不写入，挡住图片信标之类的方式（本站 CSP 是 Report-Only，不能依赖它拦截）。
   - **改写规则**（`rewritePvuvReport(body, options)`）：字段分四类。
     - 地址字段（默认 `u`、`r`、`ft.r`、`p.referrer`、`p.href`、`p.url`）改写：
       本站地址只留 origin + 脱敏路径 + 允许的查询参数（五个 `utm_*` 与 pvuv 蜜罐 `__pvhp=1`），丢 hash；外站地址只留 origin；无法安全改写的字段删除。
       站内路径字段（`pathFields`，默认 `p.landing_path`：模板 `analyticsProps` 给自定义事件加的首触落地路径）永远按本站路径改写（模板 0.24.2 起），
       只记路径：第一个 `?` 或 `#` 起整段丢弃、不 trim；路径部分原文须整串匹配 `^/[A-Za-z0-9\-._~/]*$`，且不含连续 `/`、不含 `.`/`..` 点段，
       不解码、不做 NFKC；不合格（含 `%`、反斜杠、非 ASCII 等）整条折叠为 `/:token`，合格的再按令牌规则遮蔽，结果不带查询，不会被解析成别的主机。代价是首次落在含中文或编码字符页面时该字段记为 `/:token`。
       `p.form` 的 `form@<路径>` 同样按路径脱敏。
     - 软字段（`p.err`、`p.ck`、`p.form`）出现地址类值时只删这个字段。
     - 顶层字段白名单（`knownFields`，默认 f.js 现有的 23 个字段）之外的字段删除。
     - 其余字段出现地址类值时丢弃这一条事件；批量里只丢不合规的事件，全部丢弃时才返回 null。正文不是事件对象 / 事件数组（最多 100 条）时返回 null。
     「地址类值」先做 NFKC 规范化并去掉零宽与控制字符，再判断：带协议、`//`、以 `/` 或 `\` 开头、含 `://`、任意位置的 `?键=` 或 `#键=`、
     `?/`、`#/`、`%2F` / `%3F` / `%5C`、不带协议的「主机/路径」、含本站任一主机名；纯主机名（可带端口，不带路径、查询串、hash 与协议，
     例如首触来源 `p.source`、`ft.s` 是另一个站的主机名）不算地址。路径脱敏按 `packages/shared/src/route-path.ts`（原 `pvuv-route.ts`） 的路由段视图（按段解码、转小写、去空段，
     可带语言前缀）判断：应用区（含编码、大小写变体）只留前缀；敏感前缀之后整段折叠，结果如 `/s/:token`、`/share-card/:token`、`/login/:token`（模板 0.24.2 起分享页 `/s/…`、分享卡片 `/share-card/…` 两种分享地址都做这种折叠；0.24.3 起分享页 `/s/…` 作为事件当前地址 `u` 时整条丢弃；0.25.0 起分享卡片 `/share-card/…` 纳入同一规则，两个分享前缀（`PVUV_SHARE_PATHS`）固定生效，替换 `sensitivePaths` 也去不掉）；
     固定段（路由名、敏感前缀、令牌路径模式）在原文或解码后、转小写或转大写后任一相等即算命中；内置规则与令牌路径模式合并计算，令牌段取并集、截断取最早位置；UUID、≥ 20 字符的字母数字混合段、JWT 形态、含 `@` 的段（含单独的 `@账号`）
     与无法解码的段折叠为 `:token`。事件当前地址 `u` 属于本站应用区、敏感页（`PVUV_SENSITIVE_PATHS`，含语言前缀、编码与大小写变体）
     或无法解码时整条事件丢弃，与浏览器门禁、服务端头部配置（按访客实际请求路径）同一判定 `isPvuvBlockedPath`（先经 `pvuvRouteKeys` 反复解码、还原编码斜杠与点段再比较；来源等地址字段在归一化后命中敏感规则、按段又对不齐时整条折叠为 `/:token`）（f.js 已在运行时客户端跳进这类页面，data-exclude 区分大小写、不解码，拦不住；模板 0.24.3 起含敏感页）。
     站内路径字段（`pathFields`，如 `p.landing_path`）值为显式缺省值 `(none)` 时省略该字段，不折叠为 `/:token`（模板 0.24.3 起）。
     丢弃经 `onDrop` 与传输闸计入 `window.__pvuvDropped`（requests、events、fields），e2e 断言正常场景下三项都是 0。
   - **模板的配置点**（`pvuv-loader.ts` 的 `pvuvRewrite` 绑定）：`origin` 为当前 `location.origin`；`hosts` 为 `PVUV_SITES` 映射的全部主机及其 `www.` 形式；
     `tokenPaths` 为空（分享路由的地址折叠模板 0.24.2 起内置，此前为 `['/s/:type/:token']`；0.25.0 起由固定的分享前缀 `PVUV_SHARE_PATHS` 经敏感前缀完成）；`keptQueryParams` 为五个 `utm_*`；`locales` 为模板配置的语言；`urlFields`、`pathFields` 为上面的默认列表；
     `appAreaPrefixes` 为 `APP_AREA_PREFIXES`；`softFields`、`knownFields`、`sensitivePaths` 用默认值（`sensitivePaths` 传入时替换默认列表，分享前缀仍固定生效）；`onDrop` 接到 `recordPvuvDrop`。
     衍生项目增加带令牌的路径形态时改 `tokenPaths`，增加含地址的事件属性时改 `urlFields`（只含站内路径的改 `pathFields`）。
   - 不做自建上报代理（会丢失访客 IP，地区统计失真）。
2. **第二层：敏感页**（`pvuv-url.ts`）。上表中标为「敏感页」的路由（含语言前缀，判定不区分大小写）不输出 `#saas-pvuv`、不插入 f.js、不转发自定义事件，
   并加入 `data-exclude`（f.js 已在运行时客户端跳进来不发页面浏览）。不做「进出敏感页走整页跳转」，也不做 `replaceState` 去掉令牌（见上：对 f.js 无效）。

验证：`pvuv-url.test.ts` 按 f.js 的 `data-exclude` 实现（原样照搬）核对排除范围（语言前缀为小写，`zh-Hant` → `/zh-hant`）；`pvuv-rewrite.test.ts` 与 `pvuv-transport.test.ts`（随 xuanxue 采纳，另保留模板用例）覆盖改写规则、丢弃、失败关闭与各类传输拦截；
e2e `apps/web/e2e/pvuv.spec.ts`（`playwright.pvuv.config.ts`，开发服务器启用 `PVUV_SITE`，测试时只读下载真实 f.js，拦截上报地址、不向真实服务上报）
已配置 pvuv 的站点在插入或放弃插入脚本后标记 `html[data-pvuv-settled]`，切换路径时清除上一次的标记。
依次直接打开各敏感页（等标记出现后断言没有 f.js）、客户端跳到普通公开页，打开带外部个人数据与 hash 的普通公开页，f.js 已加载时客户端跳进、跳出敏感页，
以及自定义事件（`landing_path` 与 `href` 带令牌）、外链点击、not_found 三个场景，以及首触来源是另一个站
（本地应答的外站页面用 `unsafe-url` 把含路径与查询的完整地址作为 referrer 带进来，断言 `r` 与 `ft.r` 只剩外站 origin、`ft.s` 与 `p.source` 的主机名照常保留）；
拦截装在浏览器上下文上，页面关闭时的 sendBeacon 也会截获；
断言确有上报到达，正文中没有令牌、邀请 id、邮箱，每个地址字段只剩 origin + 路径（查询串只有 `utm_*`、没有 hash），带 utm 的页面上报为 `/pricing?utm_source=e2e`，
每个场景的丢弃计数都是 0。
反向对照：把 `pvuv.ts` 传给传输闸的改写函数换成原样放行时，该用例失败（上报正文含令牌）。
该 e2e 只在本地运行（`pnpm --filter @saas/web exec playwright test -c playwright.pvuv.config.ts`，需要访问 www.pvuv.ai）：默认配置的 `testIgnore` 忽略 `pvuv.spec.ts`，
nightly 的 `test:e2e`、CI 的 smoke 与部署流水线的 `--project staging` / `--project production` 都不会选中它（`playwright test --list` 核对，2026-12-02）。

**已知限制**：`check-wrangler-envs` 只校验 `apps/web/wrangler.jsonc` 的 `PVUV_SITE(S)`，不覆盖 `template.config.ts` 的 `analytics.pvuvSite(s)`（selfhost 预渲染用），
后者的格式与 staging / production 隔离由维护者自行核对（PR #558 评审 S4）。

### 8. 步骤 `bing`

**核实结果**：先查了 Microsoft Learn（2026-12-02）；任务 4.1 又在同一天用主人的 key（钥匙串 `bing-webmaster-api-key`）做了只读探针，key 经 curl 的标准输入传递，没有出现在进程参数或输出里。

- **认证**：有两种方式。一是 API key，每个用户只能有一个，作用于该用户的全部站点，在 Settings → API Access 中生成。二是 OAuth 2.0，scope 为 `webmaster.manage`。[Getting access](https://learn.microsoft.com/en-us/bingwebmaster/getting-access)
- **JSON 端点仍然可用**：`https://ssl.bing.com/webmaster/api.svc/json/<方法>?apikey=<key>` 的 `GetUserSites`、`GetFeeds`、`GetUrlSubmissionQuota`、`GetSiteRoles` 都返回 HTTP 200 和完整的 JSON。`www.bing.com` 主机也返回 200。
  同一个 key 调用 `/pox/` 和 `/soap/` 端点都返回 404。所以已经退役的是 SOAP/POX，JSON 端点保留了下来。
  [API protocols](https://learn.microsoft.com/en-us/bingwebmaster/api-protocols)（2026-08-10 更新）只写了「Legacy SOAP and POX APIs will be retired on August 31, 2026. Migrate to our REST APIs」，没有说明 JSON 是否就是这里的 REST。上面的结论来自实测，没有官方文字依据。
  官方也没有给出另外一套 REST 端点，退役说明页只有标题，没有正文。
- **写接口**：沿用 [IWebmasterApi](https://learn.microsoft.com/en-us/dotnet/api/microsoft.bing.webmaster.api.interfaces.iwebmasterapi?view=bing-webmaster-dotnet) 中的方法，都是 `POST .../json/<方法>?apikey=`，请求体为 JSON：
  - `AddSite {"siteUrl":"https://<域名>/"}`：站点已存在时不报错。
  - `VerifySite {"siteUrl"}`：返回 `{"d":true|false}`。
  - `SubmitFeed {"siteUrl","feedUrl"}`
  - 读取用 `GetUserSites` 和 `GetFeeds?siteUrl=`。
  这几个写接口在探针中没有调用，按要求只做了读取。
- **`GetUserSites` 返回的结构**（实测）：`d[]` 每项有 `__type`、`Url`（形如 `https://<域名>/`）、`IsVerified`、`AuthenticationCode`（32 位十六进制）、`DnsVerificationCode`（形如 `<同一个 32 位十六进制>.<域名>`）。
  `GetFeeds` 每项有 `Url`、`Type`（如 `Sitemap Index`）、`Status`、`Submitted`、`LastCrawled`、`UrlCount`，用于判断站点地图是否已提交。
- **DNS 验证记录的格式仍未确认**：`DnsVerificationCode` 的形状说明它是一个记录名，按惯例应该是 CNAME `<AuthenticationCode>.<域名>` → `verify.bing.com`。但官方帮助页只有标题，抓不到正文；Learn 也没有 DNS 验证页面。
  主人已有的 `arcanumber.com` 和 `ganjiday.com` 在 DoH 中都查不到这个名字的 CNAME 或 TXT 记录，因为它们不是用 DNS 验证的（见下一条），所以也没有现成记录可以对照。
- **「从 GSC 导入」**：后台有这个功能，但没有对应的 API。
  依据是 `GetSiteRoles` 对这两个站点返回 `DelegatorEmail: "GSCImport"`，而且 `IsVerified: true`。这说明两站都是从 GSC 导入的，导入后自动成为已验证站点。
  IWebmasterApi 的方法列表中没有导入方法，官方博客和帮助页也没有找到说明。

**决定**：

继续用 API key 走 JSON API，不换 OAuth，也不标成阻塞。执行顺序：

1. `GetUserSites`（计划模式）。站点已存在且 `IsVerified` 为 true 时，只用 `GetFeeds` 核对站点地图；缺少站点地图时调用 `SubmitFeed`。
2. 站点不存在时，调用 `AddSite`，再调用 `GetUserSites` 读取 `DnsVerificationCode`。
3. 在 Cloudflare 中创建 CNAME `<DnsVerificationCode>` → `verify.bing.com`，不开代理，只新增（Cloudflare 凭据为钥匙串 `cloudflare-api-token`，见决策 11；已验证的站点不需要它）。
4. 等 DoH 能查到这条 CNAME 后，调用 `VerifySite`，再调用 `SubmitFeed("https://<域名>/sitemap.xml")`。

处理 CNAME 格式未确认的风险：

- `VerifySite` 返回 false 时，这一步报 `failed`。CNAME 保留，它对其他服务无害。
- 同时输出兜底做法：GSC 步骤已经让主人账号拥有这个域名，所以在 Bing 后台用「从 GSC 导入」即可得到已验证站点。可以用 ego lite 浏览器操作，这一步需要主人登录。导入后重新运行本命令，它会走第 1 步，只补交站点地图。
- 首次对新域名真实执行时，确认 CNAME 格式是否正确，然后把结论写回本节。

**6.3 的结论（2026-12-03）**：6.3 用的是已验证站点 `arcanumber.com`（从 GSC 导入、`IsVerified: true`），命令只走第 1 步，判为已就绪，没有新增 CNAME，也没有重复提交站点地图。所以 Bing 的 CNAME 验证写入路径（第 2–4 步）**仍未在真实域名上实测**，CNAME 格式是否有效留待第一个新站。决策 6 中 GSC 的 DNS TXT 验证写入路径同样未实测。第一个新站运行时的做法见 runbook「尚未在真实域名上实测的路径」。

### 9. 步骤 `indexnow`

直接调用已有的 `submitIndexNow({ baseUrl, key })`，对每个生产访问域名执行一次。`INDEXNOW_KEY` 只从环境变量读取，不新增钥匙串条目。
原因是生产发布流水线已经提交过；这里只是给新站上线当天手动补一次。未设置时记为「不适用」，不算 `blocked`。
提交失败只告警，与现有行为一致。

### 10. 步骤 `manifest`：标识清单

每次运行都把清单写到 `--manifest-dir`（默认 `test-results/growth/`，已忽略），文件为 `<项目名>.json` 和 `<项目名>.md`，同时在终端打印 Markdown。
执行模式（`--apply`）下，命令另外更新仓库中的数据源文档 **`docs/growth-sources.md`**，由维护者随 PR 提交，增长官按这个文件取数。
文档内容为同一份清单：Markdown 表格加一段机器可读的 JSON（在 `<!-- growth-sources:json -->` 标记之间）。
仓库是公开的，文档中只留端点、钥匙串条目名、各数据源的 site id 和资源名：**不写令牌前缀和到期日**（它们只留在本机的清单中），步骤只记状态码、不带摘要。
只运行了部分步骤或部分环境时，文档中其他数据源的标识保留不动；标识没有变化时不改写文件（不会只因时间戳产生提交）。
计划模式不改这个文件。这个文件属于各个项目自己：template-sync 不同步它（`scripts/template-sync/merge.mjs` 的 `excludedPaths`），
生成器也不把模板自己的这份带进新项目（任务 5.2）。
清单只包含标识：

```json
{
  "project": "xuanxue-saas", "generatedAt": "…", "template": "<模板版本>",
  "environments": {
    "production": {
      "appUrl": "https://arcanumber.com",
      "adminMcp": { "endpoint": "https://arcanumber.com/api/admin/mcp", "keychain": "growth-admin-mcp-xuanxue-saas", "scopes": ["admin:read"], "tokenPrefix": "xat_ab12cd34", "expiresAt": "…" },
      "plausible": { "host": "https://stats.ganjiday.com", "sites": { "arcanumber.com": "arcanumber.com", "ganjiday.com": "ganjiday.com" } },
      "pvuv": { "sites": { "arcanumber.com": "<site id>" }, "keychain": "pvuv-provision-token" },
      "gsc": { "resources": ["sc-domain:arcanumber.com"], "sitemaps": ["https://arcanumber.com/sitemap.xml"], "keychain": "growth-google-refresh-token" },
      "bing": { "sites": ["https://arcanumber.com/"], "keychain": "bing-webmaster-api-key" }
    },
    "staging": { "…": "…" }
  },
  "steps": { "admin-token": "ok", "plausible": "done", "pvuv": "blocked: …" }
}
```

前缀属于标识而不是密钥（后台列表本来就显示前缀），但只写在本机清单中，不进入公开仓库的 `docs/growth-sources.md`。清单生成后，测试会扫描其中的全部字符串，确认不包含本次运行读到的任何密钥。
清单不调用任何外部存储，增长官只读取仓库中的 `docs/growth-sources.md`。

### 11. 钥匙串条目与环境变量一览

命令写入的条目 `account` 为 `growth`，读取只按条目名匹配。每个条目都可以用右列的环境变量覆盖。
`<项目名>` 的取值顺序见决策 2（默认是 git 仓库名，xuanxue-saas 的条目为 `growth-admin-mcp-xuanxue-saas`、`growth-db-xuanxue-saas`）。

| 钥匙串条目名 | 环境变量覆盖 | 内容 | 来源 | 步骤 |
|---|---|---|---|---|
| `growth-admin-mcp-<项目名>` / `growth-admin-mcp-<项目名>-staging` | — | 管理员 MCP 只读令牌 | 命令生成 | admin-token（写）、增长官 bot（读） |
| `growth-db-<项目名>` / `growth-db-<项目名>-staging` | `GROWTH_DATABASE_URL` / `GROWTH_DATABASE_URL_STAGING` | 目标环境 `app` 角色的非 pooled 直连串（TLS） | 主人提供（模板 production 可以复用 `.env.production-neon` 中的 `NEON_APP_URL`） | admin-token |
| `growth-admin-email` | `GROWTH_ADMIN_EMAIL` | 引导管理员邮箱（个人信息，不是密钥） | 主人提供 | admin-token |
| `growth-plausible-owner-email` | `GROWTH_PLAUSIBLE_OWNER_EMAIL` | Plausible 实例属主邮箱（个人信息） | 主人提供 | plausible |
| `pvuv-provision-token` | `PVUV_PROVISION_TOKEN` | pvuv 全站点令牌，用途为可建站 | **已存入** | pvuv |
| `growth-google-oauth-client` | `GROWTH_GOOGLE_OAUTH_CLIENT` | 桌面 OAuth 客户端的 JSON（`client_id`、`client_secret`） | 主人在 GCP 创建 | gsc |
| `growth-google-refresh-token` | `GROWTH_GOOGLE_REFRESH_TOKEN` | 主人账号的刷新令牌 | `login google` 生成 | gsc |
| `growth-google-account`（可选） | `GROWTH_GOOGLE_ACCOUNT` | 期望授权的 Google 账号邮箱（个人信息，不是密钥）；配置后 login 只接受该账号 | 主人提供 | login google |
| `cloudflare-api-token` | `GROWTH_CLOUDFLARE_API_TOKEN` | Cloudflare 通用 API 令牌，权限多于所需；命令只用 Zone Read 与 DNS Write | **已存入**（主人提供） | gsc、bing |
| `bing-webmaster-api-key` | `BING_WEBMASTER_API_KEY` | Bing Webmaster API key | 协调者正在向主人要 | bing |

不放进钥匙串的非密钥参数：`GROWTH_PLAUSIBLE_SSH`、`GROWTH_PLAUSIBLE_DIR`、`INDEXNOW_KEY`（沿用现有的变量名，只从环境变量读取）。

**Cloudflare 令牌：由主人提供，权限多于所需，命令自己守住边界**（2026-12-02 协调者告知：主人换成了权限更全的通用令牌，钥匙串条目 `cloudflare-api-token`）。
环境变量覆盖名用 `GROWTH_CLOUDFLARE_API_TOKEN`，不用 `CLOUDFLARE_API_TOKEN`，以免误读 wrangler 部署用的同名变量。
命令实际需要的权限只有 Zone Read（查 zone）与 DNS Write（新增记录，控制台显示为 Zone · DNS · Edit），
出处：[权限说明](https://developers.cloudflare.com/fundamentals/api/reference/permissions/)、
[列出 zone](https://developers.cloudflare.com/api/resources/zones/methods/list/)、
[创建 DNS 记录](https://developers.cloudflare.com/api/resources/dns/subresources/records/methods/create/)、
[校验令牌](https://developers.cloudflare.com/api/resources/user/subresources/tokens/methods/verify/)（2026-12-02）。
因为令牌本身能做的远多于此，边界由代码保证：`scripts/deploy/cloudflare-api.mjs` 的 DNS 客户端在每个请求发出前核对白名单
（`GET /user/tokens/verify`、`GET /zones`、`GET /zones/{id}/dns_records`、只含 TXT 或不开代理 CNAME 的 `POST /zones/{id}/dns_records`），
其他方法与路径一律拒绝；客户端不提供修改、删除记录的函数，也不调用 Workers、KV 等其他接口。测试断言整个步骤不发出 PUT / PATCH / DELETE。
新增记录还要核对名称与内容（评审 S1）：只能写入本客户端经 `findZone` 查到的 zone（zone 名取查询结果，不信任调用方）；记录名必须等于 zone 名或以 `.<zone 名>` 结尾；
TXT 内容（去掉外层一对引号后）只能是 `google-site-verification=` 开头的验证值，值本身含引号时拒绝（否则会写出多段 TXT）；CNAME 只能指向 `verify.bing.com` 且不开代理，记录名不能等于 zone 名（zone 顶点不能有 CNAME）；TTL 只能为自动。
bing 步骤另外要求 `DnsVerificationCode` 匹配 `^[0-9a-f]{32}\.<访问域名>$`（转小写后）并以 zone 名结尾，不匹配时报 `failed`、不写记录。
zone 状态不是 `active` 时，gsc / bing 对该域名报 `blocked`，不写记录、不等 DoH（评审 S5）。
`cloudflare-dns` 为 `failed`（令牌失效、网络错误）时，需要写 DNS 的 gsc / bing 域名报 `failed`；为 `blocked`（缺令牌）时报 `blocked`（评审 S4）。
这个令牌不复用部署令牌，因为 production 部署令牌按已拍板事项保持只读。内部步骤 `cloudflare-dns` 用 `GET /user/tokens/verify` 校验它。

### 12. 衍生项目采纳

- 采纳方式：`scripts/growth/`、根脚本、`token-core.ts`、pvuv 模板实现、门禁和文档都是模板文件，经 template-sync 进入衍生项目。
  `wrangler.jsonc` 新增的 `PVUV_SITE` / `PVUV_SITES` 为空值，按「衍生项目自有配置不被覆盖」的规则合并，空值不改变任何页面输出。
- 升级说明（下一个 minor 版本）：`breaking: false`，「必须执行的动作」写「无」。「配置变更」列出 pvuv 的两个可选变量。
  另写一节「可选动作」：在本机运行 `growth:provision` 的计划模式；已有自有 pvuv 实现的项目，先按 xuanxue 迁移任务删除自有代码，再启用模板变量，
  不要两套同时开，否则会重复加载 `f.js`。
- 不新增数据库迁移，也不增删部署绑定。

### 13. xuanxue 两站

xuanxue 只有一个部署，生产服务 `arcanumber.com` 和 `ganjiday.com` 两个域名，`PLAUSIBLE_SITES` 已经配置；staging 的 `PLAUSIBLE_DOMAIN` 为空，不统计。
pvuv 的 site id 由项目自有代码维护（`west` / `east` 两个 id），GSC 和 Bing 是否已经手工验证过，需要在计划模式中确认。补齐步骤：

1. 在同步分支上采纳模板版本，运行 `growth:provision --env production`（计划模式），记录每一步的现状。
2. 签发 `growth-admin-mcp-xuanxue-saas`。只签 production 一个，staging 因为插件和数据库情况不同，按计划结果决定。
3. Plausible：两个 site 已经存在。命令只会补齐缺少的目标和属性，staging 记为「不适用」（因为 `PLAUSIBLE_DOMAIN` 为空）。
4. pvuv：用 `lookup` 确认两个域名对应的 id 与代码中写死的一致，然后用 `--apply --write-config` 生成 `PVUV_SITES`，
   同一个 PR 中删除 `features/site/pvuv.ts` 及其调用点和 CSP 项，改由模板实现接管。上线前用 `check-site-isolation` 核对两个域名。
5. GSC 和 Bing：对两个 zone 执行；已经验证过的会显示 `ok`，不会重复写 DNS。
6. 以执行模式运行后提交更新的 `docs/growth-sources.md`，增长官按它取数。

## Risks / Trade-offs

- [Plausible 升级后内部函数签名改变，rpc 写入失败] → 只依赖 6 个公开的上下文函数；升级实例前先运行计划模式（只读表达式）做冒烟；失败时报 `failed` 并给出手工清单，不会写入一半就沉默。
- [Bing 以后连 JSON API 也一并退役] → 实测 SOAP/POX 已返回 404，JSON 仍可用（任务 4.1，2026-12-02）。如果 JSON 也返回 404，这一步报 `blocked`，提示查看 Bing 的新接口，其他步骤不受影响；兜底是在后台用「从 GSC 导入」。
- [Bing DNS 验证的 CNAME 格式未经官方确认] → `VerifySite` 返回 false 时报 `failed`，并给出「从 GSC 导入」的兜底；任务 6.3 首次真实执行时确认格式。
- [Google OAuth 应用停留在 Testing 状态，刷新令牌 7 天后过期] → 接受 Testing 状态，runbook 写明 7 天内重跑 `login google` 续期；刷新失败（`invalid_grant`）时报 `blocked`，提示重新运行 `login google`。
- [命令行签发绕过了 step-up] → 只能签 `admin:read`；需要数据库直连串；每次签发和吊销都写审计，并带 `via: 'cli'`；后台照常显示这些令牌，可以随时吊销。
- [轮换时吊销旧令牌，导致仍在使用旧令牌的 bot 会话中断] → 先验证新令牌、再写入钥匙串、最后才吊销，bot 下次读取钥匙串就会拿到新值；吊销前在计划中列出要吊销的令牌前缀。
- [Cloudflare 令牌是主人提供的通用令牌，权限多于所需] → DNS 客户端按白名单限制请求（只查 zone、列记录、新增 TXT / CNAME、校验令牌），不修改、不删除已有记录，不调用其他接口，测试覆盖被拒绝的方法与路径；令牌只在本机钥匙串，不进输出与清单。
- [`--write-config` 改动已跟踪文件] → 默认不改；只写公开的 site id；改动经过 `pnpm check` 门禁，由人提交。
- [pvuv 与 xuanxue 自有实现同时开启，`f.js` 加载两次] → 升级说明和迁移任务要求先删除自有实现；`check-site-isolation` 发现页面上有两个 pvuv 脚本时报错。
- [清单泄露个人信息] → 清单不包含邮箱，只包含端点、条目名、site id、资源名和令牌前缀；写在已忽略的目录中。

## Migration Plan

1. 先合并无凭据的部分（第 1 组到第 3 组的代码和测试、第 5 组文档）。模板 staging 的行为不变，因为 pvuv 变量为空。
2. 主人按任务 0.x 提供凭据后，用模板自己的 staging 和 production 做一次真实验收（第 6 组），证据写入 `EVIDENCE_DIR`。
3. 发布模板 minor 版本，通知 xuanxue 同步，再执行第 7 组。
4. 回滚：删除 `PVUV_SITE(S)` 就关闭 pvuv；命令只增不删，第三方侧的资源保留无害；令牌可以在后台吊销。

## Open Questions

- Bing DNS 验证的 CNAME 格式：任务 4.1 确认 JSON API 可用，但没能确认 CNAME 格式，留到任务 6.3 首次真实执行时确认。
- pvuv 建站（`POST /v1/sites`）响应的形状：任务 3.1 只读实测确定了 `lookup` 的字段名 `site_id`，实现不依赖 POST 响应；首次真实建站时记录。
- ~~`bin/plausible rpc` 的标准输出能否回传~~：任务 2.1 已确认能回传（2026-12-02），见决策 5。
- ~~Google 同意屏幕用 External + In production 还是 Internal~~：主人选 External + Testing（2026-12-03），见决策 6。
