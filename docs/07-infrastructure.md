# 07 · 基础设施、环境与部署

## 0. 部署准备

新站在准备任何新环境之前，先按[新站上线卡点](runbooks/launch-gate.md)完成本地 Demo 验收；该清单同时是上线前的核对表。

Cloudflare 项目创建自身的 Postgres、Hyperdrive、KV、Queues、R2 与域名资源；自托管项目从同 SHA 镜像与 release bundle 初始化空白主机。开发使用隔离本地数据库，上线前完成权限、备份恢复、健康与支付配置验收，资源和凭据以本项目 `PROJECT_SETUP.md` 为准。

<!-- cloudflare-only:start -->
### 部署资源自动解析（Cloudflare）

KV、R2 桶与队列（含死信队列）不再手工创建和回填 ID，由 `pnpm deploy:resources` 在部署前按约定名称查找或创建，
写出已填好 ID 的部署配置 `apps/{web,jobs}/wrangler.deploy.json`（已 gitignore），已提交的 `wrangler.jsonc` 不被修改。
设计与取舍见 `openspec/changes/archive/2026-12-11-add-deploy-autoprovision/design.md`。

```sh
pnpm deploy:resources --env production            # 只读计划：列出每个绑定的期望名称、来源与 ID
pnpm deploy:resources --env production --apply --allow-production   # 维护者本地一次性补齐生产资源
pnpm deploy:resources --env production --verify   # 另行核对已固定 ID 在账号中存在
pnpm deploy:resources --env staging --apply       # 带预发的项目：创建缺失的 KV / R2 / 队列（staging 流水线即运行此命令）
```

- **已固定优先**：`wrangler.jsonc` 中写着真实 ID 的 KV / Hyperdrive 原样沿用，不查找也不创建；只有缺少 ID 或占位格式（24 个 0 加 8 位十六进制）才解析。
  目标环境的 KV 与 Hyperdrive 全部已固定时，R2 与队列按配置名称沿用，整次解析不调用 API，已有项目不需要给令牌加权限。
  **不要删除已填写的 ID**：删除后会按约定名称新建空资源（新 KV 意味着全部会话失效）。
- **命名约定**：前缀与后缀从该环境 web Worker 名推出（`acme-web-production` → `acme-` 与 `-production`）。
  `CACHE` → `<前缀>cache<后缀>`，`HYPERDRIVE` / `HYPERDRIVE_CACHED` → `<前缀>hyperdrive<后缀>` / `<前缀>hyperdrive-cached<后缀>`，
  插件新增的 KV → `<前缀><绑定名小写，_ 换成 -><后缀>`；R2 与队列用配置里的 `bucket_name` / `queue`。web 与 jobs 的同名绑定解析为同一个资源。
  改 Worker 名或前缀会改变约定名称；同一账号中两个项目不要用相同前缀，按名称找到的资源无法自动判定归属。
- **运行模式与退出码**：默认只读；有资源要创建时，`--apply` 先核对公开域名没有归别的 Worker、没有同名 DNS 记录、没有被别的路由占用，旧网站不会因此断开，以及已启用的第三方登录在主 Worker 上有密钥名称（见 [§4](#4-环境变量与绑定清单)），有一项不合格就不创建任何资源；域名还是占位值时跳过域名核对；再按 KV → R2 → 死信队列 → 队列的顺序创建，每建一项重新查询确认，失败即停，重跑沿用已建资源。
  production 不加 `--allow-production` 时只查找不创建。每次运行先删除上次的部署配置；退出码 0 已写出部署配置，1 解析失败或仍有缺项，2 参数错误。
  同名资源多于一个、令牌缺权限时失败并指出缺少的权限，不跳过绑定。
- **读取失败与重发**：只有完整、合法的空清单才算没有资源；清单非空但没有同名资源时照常创建。正文断开或为空、缺字段、分页没读完一律算读取失败，随即停止。
  每建一项后还会重新查询；读取失败发生在这一步时，本轮可能已经建成一部分（刚建的那一项不在「本次已创建」里），重跑会沿用。
  没收到响应（连接被重置、超时等）的只读请求最多共发 3 次、每次限时 15 秒，调用方有总时限的连同重发一起不超过它；收到任何 HTTP 响应都不重发，创建等写请求只发一次（指脚本自己的重发，不包括 Node 请求层在底层做的）。
  发布前后核对与 `growth:provision` 的 Cloudflare DNS 读取用同一套规则（`scripts/deploy/cloudflare-api.mjs`，各接口的分页规则与出处写在文件开头）。
- **不能自动创建的资源**：
  - Hyperdrive 需要数据库连接串，默认只按名称查找，缺失即失败。做法二选一：按 [production runbook §3a](./runbooks/production-neon.md#3a-hyperdrive)（带预发的项目 staging 按预发数据库手册 §3）
    在控制台创建（一个关闭缓存，一个开启缓存 `max_age=60`）并填回 ID；或仅在本地运行
    `HYPERDRIVE_APP_URL=… pnpm deploy:resources --env <env> --apply --create-hyperdrive`（连接串只从进程环境读取，不进参数与输出，CI 不启用）。
  - `R2_ACCOUNT_ID` / `AI_GATEWAY_ACCOUNT_ID` 为空时用 `CLOUDFLARE_ACCOUNT_ID` 补齐；`AI_GATEWAY_ID`、`TURNSTILE_SITE_KEY`、`APP_URL` 与前置 Worker 的 `routes`（`apps/web/wrangler.front.jsonc`）仍由项目填写，plan 中列为缺项。
- **API 令牌权限**（按 GitHub environment 拆分，使用者 2026-11-25 确认）。命令只读取 `CLOUDFLARE_API_TOKEN` 与 `CLOUDFLARE_ACCOUNT_ID`，`wrangler login` 的登录态不能代替；
  缺凭据时 plan 会列出所需权限。权限名在各 API 页面的 Token permissions 核对（2026-11-25）：
  [KV list](https://developers.cloudflare.com/api/resources/kv/subresources/namespaces/methods/list/) /
  [create](https://developers.cloudflare.com/api/resources/kv/subresources/namespaces/methods/create/)、
  [R2 list](https://developers.cloudflare.com/api/resources/r2/subresources/buckets/methods/list/) /
  [create](https://developers.cloudflare.com/api/resources/r2/subresources/buckets/methods/create/)、
  [Queues list](https://developers.cloudflare.com/api/resources/queues/methods/list/) /
  [create](https://developers.cloudflare.com/api/resources/queues/methods/create/)、
  [Hyperdrive list](https://developers.cloudflare.com/api/resources/hyperdrive/subresources/configs/methods/list/) /
  [create](https://developers.cloudflare.com/api/resources/hyperdrive/subresources/configs/methods/create/)。

  | 令牌 | 在部署权限之外增加 | 说明 |
  | --- | --- | --- |
  | GitHub `staging` environment（带预发的项目） | Workers KV Storage Write、Workers R2 Storage Write、Queues Write，以及 Hyperdrive Read（查找需要对应的 Read） | 流水线 `--apply` 创建缺失资源 |
  | GitHub `production` environment | Workers KV Storage Read、Workers R2 Storage Read、Queues Read、Hyperdrive Read | 只查找；缺资源即失败 |
  | 维护者本地令牌 | 按需加 Write 与 Hyperdrive Write；另需 Workers Scripts Read、公开域名所在 Zone 的 Workers Routes Read，域名还没归任何 Worker 时再加 Zone Read 与 DNS Read（创建前核对域名归属与密钥名称） | `--allow-production`、`--create-hyperdrive` 只在本地运行 |

  所有资源都已固定 ID 的环境，资源解析不调用这些 API，无需新增权限。

  有前置 Worker 的项目，`scripts/deploy/deploy-web.mjs` 与 `verify-activation.mjs` 另需下表权限（2026-12-24 核对各接口页面的 Accepted token permissions 与 [Workers 部署权限](https://developers.cloudflare.com/workers/authorization/workers/#routes-and-custom-domains)）。「Zone ·」开头的在控制台选 Zone 类，只给公开域名所在的 Zone；接口文档把其中的 Zone 读取写作 `Zone Zone Read`，即控制台的 Zone · Zone · Read：

  | 用途 | 操作 | 需要的权限 | 何时用到 |
  | --- | --- | --- | --- |
  | 只读核对 | [域名归哪个 Worker](https://developers.cloudflare.com/api/workers/domains/methods/list/)、[Worker 的公开地址](https://developers.cloudflare.com/api/workers/methods/get/)、[版本的运行位置与绑定](https://developers.cloudflare.com/api/workers/versions/methods/get/) | Account · Workers Scripts · Read（部署已有的 Write 也可） | 每次 |
  | 只读核对 | [Zone 的路由](https://developers.cloudflare.com/api/workers/routes/methods/list/) | Zone · Workers Routes · Read（Write 也可） | 每次 |
  | 只读核对 | [Hyperdrive 指向的数据库地区](https://developers.cloudflare.com/api/hyperdrive/methods/get/) | Account · Hyperdrive · Read | 每次；`placement` 写 `{ "mode": "off" }` 时不查 |
  | 只读核对 | [Zone](https://developers.cloudflare.com/api/zones/methods/list/)、[DNS 记录](https://developers.cloudflare.com/api/dns/records/methods/list/) | Zone · Zone · Read、Zone · DNS · Read | 只在公开域名还没有归任何 Worker 时（首次上线、新增域名） |
  | 写入域名 | 部署带自定义域名的 Worker：前置每次发布，以及退回旧结构时的 web。归属没有变化时 wrangler 也会提交一次域名（4.146.0 源码 `publishCustomDomains`） | Account · Workers Scripts · Write，另加每个涉及的 Zone 的 Zone · Workers Routes · Write | 每次，含日常发布 |

  只有 Workers Routes Read 的令牌能通过核对，却会在上传代码之后才因为改不了域名而失败，所以发布令牌一律给 Write。退回没有前置的旧提交时，核对同样读这些接口，需要的权限相同。流水线在迁移数据库之前运行这些只读核对，缺读取权限会当场停下；缺 Write 查不出来，换令牌后要自己核对一次。

  **提示主 Worker 还在用自己的公开地址对外服务**：现有网站还只靠 `workers.dev` 或预览地址访问，固定域名还没绑上，直接换成前置会让网站断开一段时间，所以在改动任何东西之前停下：
  1. 撤回带前置的提交，先发布一份旧结构、把固定域名写进 `apps/web/wrangler.jsonc` 对应环境 `routes` 的提交，确认网站能用固定域名打开，并记下这个提交。它也是之后的退路。
  2. 再发布带前置的提交。
  3. 那个地址确实已经没有人用的，在控制台关掉主 Worker 的 `workers.dev` 与预览地址后重跑，不用做前两步。只为录入密钥而建的空 Worker 不会被拦；地址开着却读不到当前部署时分不清，同样停下，确认没人用就这样关掉。

  **域名被跳转规则先截走**：发布提示某个域名没有前置标识，而它在 Cloudflare 的跳转规则（Rules › Redirect Rules）里先被跳走时，先弄清那条规则是谁的、还要不要：
  1. 主域，或本应由前置处理的域名：停用那条规则或让它不再匹配这个域名，然后重跑发布。
  2. 确实要由跳转规则独立处理的附加域名（例如 www）：先在控制台解除它与前置 Worker 的绑定，确认它仍有一条开启代理的 DNS 记录、跳转正常，再从前置的 `routes` 里去掉它，最后重跑。只改配置、不先解除绑定，下次会因为「前置还持有目标提交没有声明的域名」而停下。
- **主 Worker 的运行位置**：`apps/web/wrangler.jsonc` 每个部署环境写 `placement: { "region": "<地区>" }` 或 `{ "mode": "off" }`。发布前按 `scripts/deploy/placement-regions.json` 核对，对照表没有数据库所在地区时停止。从旧结构首次切到前置的那次发布必须写 `{ "mode": "off" }`，核对正常后再单独发布打开它的提交；`deploy-web.mjs check` 会拦下两件事一起做的发布。补一条的办法：
  1. 部署一个只绑定该库 Hyperdrive 的临时 Worker，分别放到数据库附近的几个候选地区，另测一次不放置；每处至少 60 次 `select 1`，记下每次耗时与 Worker 内读到的执行机房（`cdn-cgi/trace` 的 `colo`）。同名地区不一定最快，要实测。
  2. 取查库中位数最小的地区，在 `databases` 加 `"<数据库地区>": { "region", "colos", "queryMs", "measuredOn" }`：放置地区、实际机房、查库中位数（毫秒）、实测日期。Neon 的数据库地区写它的地区 ID（如 `aws-us-east-2`）。
  3. 自建数据库从主机名认不出地区，自取一个名字作键，并在 `environments` 写 `"<环境>": "<这个名字>"`。
  4. 测完删除临时 Worker。
- **流水线接入**（§5）：production 在构建前只做 plan，带预发的项目 staging 在迁移前运行 `--apply`；jobs 构建与部署加 `--config wrangler.deploy.json`，
  web 构建设 `WRANGLER_DEPLOY_CONFIG=wrangler.deploy.json`（`vite.config.ts` 把它作为 Cloudflare 插件的 `configPath`，仍需 `CLOUDFLARE_ENV` 选择环境）。
  部署命令加 `--no-x-provision` 关闭 Wrangler 自身的自动创建（wrangler 4.146.0 实测，见 design 决策 1），并以 `--message <完整 SHA>` 在控制台的部署记录中标出提交。
- **Workers Builds 不是支持的部署入口**：它的默认部署命令直接读取已提交配置，占位 ID 会部署失败；Builds 用环境变量覆盖 Worker 名；构建变量在运行时不可见；
  Wrangler 自动创建的资源 ID 不会写回配置（[Builds configuration](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/)、
  [Wrangler configuration](https://developers.cloudflare.com/workers/wrangler/configuration/)，2026-11-25 核对）。迁移、Sentry 与版本门也只在 GitHub Actions 中执行。
- **回滚**：在部署工作流中删除解析步骤、`--config wrangler.deploy.json`、`WRANGLER_DEPLOY_CONFIG` 与 `--no-x-provision`，即回到直接读 `wrangler.jsonc`。
  已固定 ID 的项目不受影响；依赖自动解析的项目先把 plan 末尾打印的 ID 清单填回 `wrangler.jsonc`。已创建的资源不删除，命令也没有删除功能。

<!-- cloudflare-only:end -->
### 首次部署后的增长接入

新站上线前的完整卡点见[新站上线卡点](runbooks/launch-gate.md)。

新站按 `create-project` → `deploy:resources`（Cloudflare）→ 首次部署 → `growth:provision` 的顺序接入。自托管项目完成自身的首次部署后也可运行增长命令。

| | `deploy:resources` | `growth:provision` |
|---|---|---|
| 时机 | 构建前解析部署绑定 | 首次部署后使用已迁移的数据库、可访问的站点地图与 MCP 端点 |
| 运行地点与凭据 | GitHub Actions 使用部署令牌，production 流水线只读 | 维护者在本机通过钥匙串提供数据库直连、Google、Bing、pvuv 和 Cloudflare DNS 凭据，通过本机 SSH 访问 Plausible |
| 失败影响 | 阻断部署 | 影响增长数据接入或收录，发布照常运行 |

上线后先运行 `pnpm growth:provision` 核对计划，再加 `--apply`。 [增长数据源接入手册](runbooks/growth-provision.md)

<!-- template-only:start -->
### 模板历史部署阶段

模板按两个阶段推进基础设施，避免在原型尚未成形时就投入生产服务器的运维：

| 阶段 | 时间 | 数据库 | 连接方式 | Worker 部署 | 域名 | 备份 |
|---|---|---|---|---|---|---|
| **阶段一：开发与云端 staging 测试** | 从 Phase 0 到完成最小原型 | 本地开发：Docker PG（`infra/local`）；线上 staging：Neon `saas_staging` | 本地开发直连；staging：Hyperdrive → Neon 非 pooled TLS 直连（§2） | staging 部署到 `*.workers.dev` | 不需要 | 不做 |
| **阶段二：生产上线**（派生项目参考） | 完成最小原型之后 | production：Neon Launch 的独立项目；staging 为同组织另一项目（2026-10-15 随组织升级为 Launch 计费） | Hyperdrive → Neon 非 pooled TLS 直连（与 staging 相同） | staging / production，绑定自定义域名 | 需要（可先用已有 Zone 的子域名） | 必须：Neon PITR + 独立逻辑备份与恢复演练 |

**2026-10-15 用户决定**：Cloudflare 形态的生产数据库使用 Neon 付费档，不自建 PG，不建设 Tunnel / Workers VPC，计划与任务见 `docs/08-roadmap.md`「Cloudflare 生产上线」。§1 的自建 PG、§2 的 Workers VPC / Access 方案保留为历史与后路，不再是阶段二默认。自托管形态（Node + Compose）使用 Compose 内的 PG，见 `docs/node-jobs-extension.md` 与 `docs/runbooks/selfhost-*.md`。

**最小原型**指 Phase 0–3 完成：可以注册登录、开通套餐或购买积分、进行一次计费正确的 AI 对话（见 `docs/08-roadmap.md`）。

**当前状态（2026-10-18）**：按用户确认，模板演示的 Cloudflare 生产实例与自托管测试实例已拆除。生产 Workers、KV、Queues、Hyperdrive、Turnstile 与 Neon 项目已删除；GitHub `production` environment（含 secrets）与 `PRODUCTION_BACKUP_SCHEDULE` 已删除。自托管 `saas-selfhost` 栈、项目卷、本机项目镜像与 `/opt/saas-selfhost` 已清理，80/443 已释放。四个非空 R2 桶已解除锁并设为所有对象 1 天后过期，待 2026-10-19 核空后删桶；`selfhost.ezarouter.cc` DNS 与 Sentry Uptime 监控因 API 权限不足待用户手动删除。生产自定义域名已解绑，公共 DNS 的 A/AAAA/CNAME 均为 NXDOMAIN。详见拆除记录（私有证据库 `saas-template-evidence:teardown-2026-10-18.md`）。

拆除前 Cloudflare 生产 **v0.1.3** 的完整 SHA 为 `54c537542ad0f2033628c136a7057a705c6d0218`；[发布 run 38910072786](https://github.com/ustclhx/saas-template/actions/runs/38910072786)、每日加密逻辑备份、两路恢复演练及 Sentry 可读堆栈与健康监控均已验证，见 [production runbook](./runbooks/production-neon.md) 与历史发布恢复证据（私有证据库 `saas-template-evidence:production/release-2026-10-16.md`）。配置、workflow、部署材料与 runbook 保留供派生项目使用，原生产资源 ID 已失效，重新上线须创建项目自身资源和凭据。staging 继续由 main 自动发布到 Neon（同组织 Launch），`add-cloud-staging-neon` 已于 2026-10-11 完成 29/29 并归档。

Cloudflare 生产 change 的模板范围已结项，合并后由协调者归档；自托管四个 change 已于 2026-10-17 全部同步并归档（#239）。`add-cloud-acceptance-followups` 的 staging 支付验收由另一 worker 处理中，未合并结果不计入当前 main 进度。2026-10-18 用户决定：正式收款主体（Q9）、生产 live 支付（原 6.1）与生产延迟放置对比（原 5.1）不在模板内验收，移交派生项目上线清单，方法见 `docs/05-billing.md` §8、本文件 §8 与 production runbook。派生项目开放注册前还需恢复默认 Cron 并复核费用。

Phase 0 本机链路的历史实测条件与当前观察范围：

- 切换前 staging 访问旧数据库要求开发者本机与 `cloudflared` 在线；当前线上 Neon 链路已解除此依赖，旧 Tunnel / VPC 资源已删除。
- Phase 0 请求绕回本机，其延迟基线只验证原链路可用，不能代表 Neon 或生产环境。
- 本机 PG 不做备份；Neon staging 为可重建测试数据，24 小时观察显示 compute 常驻约 165 CU-hrs/月，超出 Free 100 CU-hrs；2026-10-10 曾决定测试阶段保持 Free，2026-10-15 已随组织升级为 Launch（见 runbook staging-neon §6 与 production-neon §4），staging 不替代生产备份方案。阶段一的旧 Hyperdrive、Tunnel 与 Workers VPC 资源已于 2026-10-10 删除。

<!-- template-only:end -->
## 1. 自建 Postgres（Cloudflare 形态的可选后端，见 §0）

### 部署形态
一台 VPS（地区按具体应用的主要用户选择，模板不限定），Docker Compose 运行：

| 服务 | 说明 |
|---|---|
| `postgres` | Postgres 17，数据卷挂载本地 SSD；只监听 Docker 内网 / localhost |
| `cloudflared` ×2 | Cloudflare Tunnel，把 PG 暴露给 Hyperdrive（不开放公网端口）；同一 Tunnel 运行**两个副本**（Tunnel 原生支持多个连接器），单个进程崩溃或升级时会自动切换到另一个副本，但切换期间数据库访问会卡住约 5–10 秒、少量请求失败（7.5 实测，见 §2「cloudflared 副本切换」）；副本应放在不同故障域，计划内重启逐个进行 |
| `walg` / `pgbackrest` | 基础备份 + WAL 归档到 R2（S3 兼容） |
| （可选）`postgres-exporter` | 指标给 Grafana / 监控平台 |

模板提供 `infra/postgres/docker-compose.yml`、`postgresql.conf` 基础调优、初始化脚本（创建应用用户，最小权限）。

### 数据库账号
| 账号 | 权限 | 用途 |
|---|---|---|
| `app` | 业务表 DML | Hyperdrive 连接使用 |
| `migrator` | DDL | 仅 CI / 迁移使用 |
| `readonly` | SELECT | 数据分析、排查 |

### 备份与恢复（阶段二必须；阶段一不做）

<!-- template-only:start -->
> 状态：推迟到阶段二实施。R2 主备份与异地第二副本均为待办（`docs/08-roadmap.md`「生产迁移」）。
<!-- template-only:end -->


- 每日基础备份 + 持续 WAL 归档到独立的 R2 桶（开启 Bucket Lock 保留规则，防误删）。
- **异地第二副本**：每日基础备份与 `pg_dump` 再同步一份到**非 Cloudflare 账号**下的对象存储（如 Backblaze B2，使用独立凭证）。业务和主备份都在同一个 Cloudflare 账号下，账号被盗、被封或误操作时会一起丢失。
- 保留策略：7 天每日 + 4 周每周（可调）。
- **每月恢复演练**：在临时实例恢复到指定时间点，并跑一次校验脚本（含积分对账不变式）。
- 另做一份每日 `pg_dump` 逻辑备份（跨版本迁移时用）。

### 可用性目标（单机部署的明确承诺）

| 指标 | 目标 | 依据 |
|---|---|---|
| RPO（最多丢失的数据） | ≤ 1 分钟 | WAL 持续归档，`archive_timeout = 60s` |
| RTO（VPS 故障时的恢复时间） | 约 1–2 小时 | 新开 VPS → 从 R2 拉基础备份 + 回放 WAL → 切换 Tunnel；Runbook 写入 `docs/runbooks/` |
| 计划内停机 | 有 | PG 小版本升级、VPS 重启期间整站写操作不可用 |

单机没有高可用。业务需要更高可用性时，可加一台异地流式复制备库（手动提升），或迁移到托管 PG。

### 监控与告警
- 磁盘使用率、连接数、复制/归档延迟、慢查询（`pg_stat_statements`）、备份是否成功。
- 外部探活：Uptime Kuma 或 Cloudflare Health Checks；告警到邮件 / Telegram / Discord。

### 迁移到托管服务的后路
只使用标准 PG 特性与常见扩展（`pgcrypto`、`pg_trgm`，可选 `pgvector`），更换为 Neon / Supabase / RDS 时只需修改 Hyperdrive 配置。

## 2. Hyperdrive 与数据库连接

<!-- template-only:start -->
### 阶段一线上 staging：Neon（main 自动发布已验收）

Neon 项目 `saas-staging`（2026-10-15 前为 Free，现随组织为 Launch 计费，计算 0.25–2 CU），Postgres 17、`aws-us-west-2`，数据库 `saas_staging`；Hyperdrive 使用 app 的非 pooled 直连与 `sslmode=require`。migrator 为数据库/public owner，仅用于迁移，readonly 用于排查。Console 创建角色默认加入 `neon_superuser`；受限角色通过 SQL 创建，再由默认 owner 授权，原 `02-db-grants.sql` 不变。2026-10-08 已验证三角色均无高权限 flags/该成员身份，app DDL 与审计 UPDATE、readonly DELETE 均被拒绝。

| 绑定 | 新资源 | ID | 状态 |
|---|---|---|---|
| `HYPERDRIVE` | `saas-staging-neon` | `b3a797e705e849a196a4f7fcaf887293` | web/jobs staging 已部署使用，缓存关闭 |
| `HYPERDRIVE_CACHED` | `saas-staging-neon-cached` | `ad4f2267382b427fbdd2ffe60d3a64de` | web/jobs staging 已部署使用，缓存开启，创建参数 max_age 60 |

缓存 API 省略默认字段，官方默认 max_age 为 60 秒，详见 [操作记录](./runbooks/staging-neon.md#3-hyperdrive-与切换)。计费、会话及权限读写使用不缓存的 `HYPERDRIVE`。新关缓存 Hyperdrive 经 remote preview 的 Neon 锁探针七场景/49 断言已通过，证据见下文；§8 保留本机链路历史延迟，不能作为 Neon 业务 Worker 延迟基线。

<!-- template-only:end -->
### Workers VPC（切换前 staging 与阶段二自建 PG）

Hyperdrive 通过 Workers VPC 服务经 Tunnel 访问私有数据库，**不需要公网主机名、DNS 记录、Access 应用或 Service Token**。链路：Worker → Hyperdrive → Workers VPC 服务（TCP）→ Tunnel → `cloudflared` → Postgres。

步骤（在 `docs/runbooks/hyperdrive-tunnel.md` 中细化）：
1. 创建一个专用 Tunnel，在数据库所在机器上运行 `cloudflared`（阶段一为 `infra/local` 中的可选 `cloudflared` 服务，阶段二为 `infra/postgres`）。
2. Postgres 必须启用 TLS（Workers VPC 的要求）；阶段一使用自签证书，VPC 服务设置为不校验证书。
3. `wrangler vpc service create <name> --type tcp --tcp-port 5432 --app-protocol postgresql --tunnel-id <tunnel-id> --hostname <cloudflared 可达的数据库主机名>`（或 `--ipv4`）；阶段一的自签证书加 `--cert-verification-mode disabled`。
4. 创建两个 Hyperdrive 配置，指向该 VPC 服务（`wrangler hyperdrive create <name> --service-id <id> --database ... --user app ...`）：
   - `app-db`：**关闭缓存**
   - `app-db-cached`：开启缓存（max_age 按需要，如 60s）
5. 在 `apps/web`、`apps/jobs` 的 wrangler 配置中绑定为 `HYPERDRIVE`、`HYPERDRIVE_CACHED`。

### 备选方式：公网主机名 + Access（阶段二可选）

为 PG 配置 TCP 类型的公共主机名（如 `pg.example.com`），为其创建 Access 应用与 Service Token，Hyperdrive 带 Access 的 client id / secret 连接。需要域名与 DNS 编辑权限；优点是 CI 可以经 `cloudflared access tcp` 直接连库执行迁移（见 §5）。

连接代码：

```ts
// packages/db/src/client.ts
import postgres from 'postgres'
import { drizzle } from 'drizzle-orm/postgres-js'
import * as schema from './schema'

export function createDb(hd: Hyperdrive) {
  const sql = postgres(hd.connectionString, {
    max: 5,                // 单个 Worker 调用内的并发连接数
    fetch_types: false,    // 省掉一次类型查询往返
    prepare: true,
  })
  return drizzle(sql, { schema })
}
// 每个请求调用一次 createDb(env.HYPERDRIVE)，不要缓存到模块作用域
```

<!-- template-only:start -->
### 事务与锁（7.1 本机链路历史实测，2026-10-03）

**结论：可用。** 经 Hyperdrive（关缓存）时，显式事务内的 `SELECT ... FOR UPDATE` 与 `pg_advisory_xact_lock` 都能让并发请求串行执行；事务提交、回滚，以及 Worker 中途结束导致事务被丢弃，三种情况下锁都会释放，连接池中不残留锁或未结束的事务。`docs/04`、`docs/06` 中「先取空间级 `pg_advisory_xact_lock` 再检查并写入」的写法保持不变，不需要改用 design.md 风险条目中「锁 workspace 行」的替代写法。

**测试方法**（`scripts/probes/71-locks/`，可重复执行）：
- 临时 Worker `probe-71-locks` 绑定 `saas-template-staging`（关缓存），连接参数与 `createDb()` 相同（postgres.js 3.4.9，`max: 5`、`prepare: true`、`fetch_types: false`），用 `sql.begin()` 开显式事务。
- 请求 A 取锁后读计数器、`pg_sleep(3s)`、写回 +1；800 ms 后请求 B 争同一把锁（持锁 0.5 s 后提交）。行锁为 `setting` 表中 `probe.7.1.row` 一行的 `FOR UPDATE`，advisory lock 为 `pg_advisory_xact_lock(710001)`（与 `hashtextextended(...)` 生成的 bigint 键同一函数）。A 分别以提交、回滚（回调中抛错）、丢弃（拿到锁后立即返回响应，事务不结束）三种方式结束；另有不加锁的对照组。
- 时间点都取数据库时钟 `clock_timestamp()`，A、B 可直接比较。每个场景后在新事务中串行 5 次 `pg_try_advisory_xact_lock` + `FOR UPDATE NOWAIT`，并查 `pg_locks` 与 `pg_stat_activity`。
- 共 3 轮 × 7 个场景，全部判定通过。

**关键数据**（第 1 轮原始时间，相对 A 开始事务，单位 ms）：

| 场景 | A 拿到锁 | B 开始事务 | A 持锁结束 | B 拿到锁 | 说明 |
|---|---|---|---|---|---|
| 行锁 / A 提交 | 630 | 1304 | 5358（发出 COMMIT 前） | 5673 | B 读到 A 提交后的计数器（1 → 2） |
| advisory / A 被丢弃 | 640 | 788 | 1450（A 已返回响应） | 1613 | B 读到原值，A 的事务被回滚 |
| 对照组（不加锁） | 324 | 964 | 4938 | 1446 | B 不等待、读到旧值，两次 +1 后计数器只 +1（丢失更新） |

3 轮汇总（ms）：

| 场景 | A 持锁时长 | B 等待时长 | B 在 A 释放后多久拿到锁 |
|---|---|---|---|
| 行锁 / 提交 | 4141–4984 | 3359–4694 | 164–360 |
| 行锁 / 回滚 | 4118–4730 | 3783–4883 | 160–332 |
| 行锁 / 丢弃 | 649–790 | 630–762 | 160–443 |
| advisory / 提交 | 4734–4871 | 4835–5086 | 312–371 |
| advisory / 回滚 | 4732–4910 | 4877–5188 | 313–336 |
| advisory / 丢弃 | 631–810 | 640–825 | 163–192 |
| 对照组（不加锁） | 4581–4617 | 470–489 | 不等待（B 在 A 释放前 3.5–3.8 s 已拿到） |

- 「B 在 A 释放后多久拿到锁」约为一次 Worker ↔ 本机数据库的往返（A 的 `COMMIT` / `ROLLBACK` 送达数据库所需时间）；阶段一每条语句往返约 160–500 ms，持锁时长因此比 `pg_sleep` 多出 1–2 s，不代表生产延迟（§0）。
- A 被丢弃时，Hyperdrive 在客户端断开后回滚该事务，约一次往返内释放锁；该后端连接（如 pid 8725）随后被其他请求复用，未被关闭。
- 全部场景结束后，在本机以超级用户查看 `saas_staging`：`pg_locks` 中没有 advisory lock，`pg_stat_activity` 中所有 `app` 连接都是 `idle`（无 `idle in transaction`）。

**Neon 直连复核（2026-10-08，通过）：** 使用新关缓存 Hyperdrive，经 `wrangler dev --remote` 临时 preview，未新增常驻 Worker。首次原探针 abandon 立即返回、B 在响应后才开始，因 PID 复用断言失败。

2026-10-08 13:57–13:59 UTC，用户批准仅增加 abandon 拿锁后的 hold 等待，保留驱动与全部原断言，通过同一新关缓存 Hyperdrive 一轮七场景退出 0：49 PASS、0 FAIL。六个锁场景 A/B 均不同 PID 与 xid，B 在 A 持锁期间开始事务；提交场景读到增加后的值，回滚/abandon 场景读到原值。B 等待 2558–2749ms；commit/rollback 距事务内 releaseAt 43–50ms 取得锁，abandon 距响应生成时间戳 38–39ms 取得锁。这些时间戳不等于 Hyperdrive 内部实际释放时刻。

八轮释放检查（每轮五次 try-lock/NOWAIT 与五次只读查询）通过，无其他 advisory holder，idle-in-transaction 列表为空。cleanup 返回 200；13:59:36 UTC app 直连终检确认 saas_staging、探针行数 0、该 advisory key 无持有者、app 超两秒空闲未结束事务为空。临时 preview 已停止、随机 token 文件已删除。五次 `/check` 往返 752/623/743/567/518ms（中位 623ms），包含本机 loopback 代理与 remote preview，不能作为纯数据库或业务 Worker 时延。

[Hyperdrive 会复用源连接](https://developers.cloudflare.com/hyperdrive/concepts/connection-lifecycle/)；两次实测详见 [操作记录](./runbooks/staging-neon.md#3-hyperdrive-与切换)。

**对设计的影响 / 使用约束**（建议，供 `docs/04`、`docs/06` 后续实现遵守）：
- 只用事务级的 `pg_advisory_xact_lock`，且必须放在显式事务（`db.transaction()`）中；不在事务中的单条 `SELECT pg_advisory_xact_lock(...)` 在语句结束时即释放，起不到互斥作用。
- 不使用会话级的 `pg_advisory_lock` / `pg_advisory_unlock`：Hyperdrive 以事务为单位复用连接，会话级锁会留在被其他请求复用的连接上（本次未实测，属于事务模式连接池的已知限制）。
- 在取锁的事务中 `SET LOCAL lock_timeout`（如 5s），避免排队过久超出 Worker 请求时长；超时报 `55P03`，按「稍后重试」处理。
- 持锁期间只做数据库操作，不调用外部 API（AI 供应商、支付等）；等待中的请求也各占一条 Hyperdrive 连接。

### cloudflared 副本切换（7.5 实测，2026-10-03）

**结论：两个副本能让链路在单副本故障后自动恢复，但切换不是无感的。** 停掉（`docker stop`）或 kill 其中一个副本后，经 Hyperdrive 的数据库访问会卡住约 5–10 s：期间发起的 `/api/health` 中有 4–14 个（约每 300 ms 一个请求时）超过 Worker 端 5 s 的探测超时返回 503，其余的等到 Hyperdrive 经另一个副本重新连上后一起返回（耗时 3–5.7 s）。优雅停止与 kill 的表现没有明显差别。副本重新启动不会引起任何失败。两个副本全停时，`/api/health` 一直返回 503（前约 5 s 的请求挂到超时，之后约 180 ms 快速失败）；启动后 1.2–1.5 s 恢复。

**测试方法**（`scripts/probes/75-tunnel-failover/`，可重复执行，原始数据在其 `results/` 下）：
- 环境：本机 Docker Desktop（macOS），compose 项目 `saas-template` 中的 `saas-template-pg` 与两个 `cloudflared` 副本（2026.9.3，QUIC，每个副本 2 条连接，边缘位置均为 `lax*`）。请求的是已部署的 `web-staging`，链路 Worker → Hyperdrive（`saas-template-staging`，关缓存）→ Workers VPC → Tunnel → cloudflared → PG。
- 本机每 300 ms 发起一个 `GET /api/health`，不等待上一个返回（单次约 0.65–1.2 s）；`200` 且 `db.status = up` 记为成功。`/api/health` 的数据库探测超过 5 s 即返回 503（`apps/web/src/server/health.ts`），所以「失败」实际是「数据库访问超过 5 s 或报错」。
- 场景依次为：S0 基线 30 s；S1 `docker stop` 副本 1，保持 60 s 后 `docker start`，观察 45 s；S2 对副本 2 同样操作；S3 `docker kill` 副本 1，保持 60 s 后启动；S4 两个副本同时 `docker stop`，保持 30 s 后同时启动，观察 60 s。每次启动后从 `docker logs -t` 中取 2 条 `Registered tunnel connection` 的时刻。
- 共运行 3 轮（每轮约 7.5 分钟、约 1500 个请求）。以下时间都相对该场景的 `docker stop` / `docker kill` 或 `docker start`，单位 s。

**单副本停止 / kill**（S1–S3，统计操作后 20 s 内发起的请求，每个场景约 73 个）：

| 轮 | 场景 | 失败（503） | 成功但 > 3 s | 失败请求的发起时刻 | 受影响请求全部返回 | 启动后失败 | 重新注册（距 `docker start`） |
|---|---|---|---|---|---|---|---|
| 1 | S1 stop 副本 1 | 5 | 1 | 0.6 – 6.3 | 11.4 | 0 | 1.4 / 2.1 |
| 1 | S2 stop 副本 2 | 7 | 7 | 0.7 – 4.3 | 10.0 | 0 | 0.9 / 1.6 |
| 1 | S3 kill 副本 1 | 8 | 8 | −0.2 – 2.8 | 9.4 | 0 | 0.9 / 1.6 |
| 2 | S1 | 5 | 1 | 0.9 – 2.1 | 7.8 | 0 | 0.9 / 1.6 |
| 2 | S2 | 14 | 10 | 0.7 – 14.2 | 19.4 | 0 | 1.2 / 2.2 |
| 2 | S3 | 9 | 7 | −0.2 – 3.1 | 9.4 | 0 | 0.9 / 1.6 |
| 3 | S1 | 4 | 1 | 1.2 – 5.4 | 8.6 | 0 | 0.9 / 1.8 |
| 3 | S2 | 10 | 7 | 0.6 – 7.2 | 14.2 | 0 | 0.9 / 1.6 |
| 3 | S3 | 6 | 9 | −0.2 – 1.3 | 7.2 | 0 | 0.8 / 1.5 |

- 失败几乎都是 5.2–6.0 s 后的 503（Worker 端探测超时），只有 1 个在 1 s 内返回 503（第 3 轮 S1，连接报错）。成功但变慢的请求与失败请求在同一时刻（操作后约 6–10 s）一起返回，说明这段时间所有新请求都在等 Hyperdrive 重建经由另一副本的连接。
- 第 2 轮 S2 在主中断（0.7–4.0 s 发起的请求）之后，7.3 s、13.3 s、14.2 s 发起的请求又各有 1 个超时，其余请求正常，属于切换后的零星长尾。
- `docker stop` 约 1.1 s 完成：cloudflared 收到 SIGTERM 后注销连接（`Unregistered tunnel connection`），日志随即出现 `no more connections active and exiting`，没有等待默认 30 s 的 grace period 去排空 Hyperdrive 的长连接。因此「优雅停止」对 Hyperdrive 并不优雅，与 kill 一样会切断经由该副本的数据库连接。kill 时在途的请求（操作前 0.2 s 发起）也失败。
- 副本重新启动：约 0.8–1.4 s 注册第 1 条连接、1.5–2.2 s 注册第 2 条；启动前后都没有失败，成功请求延迟不变（启动后首个请求 30–300 ms 内发起即成功）。
- 基线（S0）：0 失败，p50 约 650 ms，p95 0.67–1.9 s。

**两个副本全停**（S4，保持 30 s）：

| 轮 | 失败 / 请求 | 全停期间的表现 | 启动后首个成功请求 | 启动后失败 | 重新注册（距 `docker start`，副本 1 / 副本 2） | 中断时长（首个失败发起 → 首个成功发起） |
|---|---|---|---|---|---|---|
| 1 | 106 / 313 | 操作后 0.9 s 起全部失败；5.1 s 前发起的挂到 5 s 超时，之后约 180 ms 返回 503 | +1.52 | 5（发起于启动后 0–1.2 s） | 0.95, 1.7 / 0.9, 1.7 | 31.8 |
| 2 | 107 / 313 | 0.6 s 起全部失败；4.8 s 后快速失败 | +1.54 | 5（0–1.2 s） | 0.9, 1.6 / 0.9, 1.7 | 32.1 |
| 3 | 105 / 312 | 0.8 s 起全部失败；4.1 s 后快速失败 | +1.16 | 3（0.3–0.9 s） | 1.1, 1.8 / 0.9, 1.6 | 31.5 |

- 全停期间没有任何请求成功；中断时长 ≈ 停止时长 + 1.2–1.5 s。
- 恢复所需时间：首条连接注册后 0.3–0.6 s 即有请求成功，不需要等两个副本的全部连接注册完。第 1 轮有 1 个在启动后 1.2 s 发起的请求仍挂到 5 s 超时，其余启动后的失败都是快速 503。
- 全停期间 Worker 端仍按 5 s 超时或快速失败返回 503，没有挂起超过 6 s 的请求；客户端没有出现超时或网络错误。

**测试条件的局限**：两个副本与 PG 在同一台机器、同一个 Docker 网络中，出口经过本机代理（cloudflared 日志中边缘 IP 为 `198.18.0.x`），只测了 `/api/health` 一种请求；数据不代表阶段二的生产环境（§0）。没有测量进行中的写事务被切断时的表现。

**对阶段二的建议**：
- 继续运行至少两个 `cloudflared` 副本，并放到不同的故障域（不同主机或至少不同的进程管理单元）；阶段一两个副本在同一台机器上，本机故障就是 S4。
- 单副本故障按「数据库访问中断 5–10 s」处理，而不是无感：
  - 健康检查告警不要以单次 503 触发，至少连续失败 30 s（或连续 3 次以上检查）再告警；另外单独监控 Tunnel 的连接数（少于 4 条即降级），用于发现单副本故障。
  - 读请求可以在连接错误或超时后重试一次；写请求（尤其计费、积分扣减）必须能安全重试（幂等键），且事务被切断时以回滚为准（7.1 已验证连接断开时事务被回滚、锁被释放）。
- 计划内的 cloudflared 升级或重启要逐个副本进行，两次之间至少间隔 30 s（确认新副本注册了 2 条连接、`/api/health` 恢复正常后再动下一个），并避开流量高峰：每停一个副本都会有一次 5–10 s 的数据库访问卡顿，`--grace-period` 不能避免（cloudflared 不排空 Hyperdrive 的长连接）。
- 阶段二在生产服务器上用同一脚本重测（`HEALTH_URL`、`REPLICA_1`、`REPLICA_2` 可配置），并补测「写事务进行中切断副本」的场景。

<!-- template-only:end -->
## 3. 环境

| 环境 | Web | 数据库 | 支付 | 说明 |
|---|---|---|---|---|
| local | `wrangler dev` / `vite dev`（workerd） | 本地 Docker PG | Stripe test / PayPal sandbox | Hyperdrive 使用 `localConnectionString` 直连本地 PG；R2/KV/Queues 由 Miniflare 模拟 |
| preview（模板） | 每个 PR 一个 Worker 预览版本 | staging 库（**只读 schema**） | 测试模式 | 可选；PR 不得对 staging 库执行迁移，含 schema 变更的 PR 不部署预览（或改用本地验证） |
| staging（模板与保留预发的项目） | 固定的自定义域名（如 `staging-app.<域名>`）<!-- cloudflare-only:start -->，由前置 Worker 持有；不用 `*.workers.dev`<!-- cloudflare-only:end --> | 阶段一线上：Neon `saas_staging`；阶段二：生产服务器上的独立 database 或独立实例 | 测试模式 | main 自动发布已验收；24 小时观察见 Neon runbook |
| production | 自定义域名（派生项目）<!-- cloudflare-only:start -->，由前置 Worker 持有<!-- cloudflare-only:end --> | 生产库 | 正式 | 模板演示实例已于 2026-10-18 拆除；`env.production` 保留为参考 |

<!-- cloudflare-only:start -->
线上访客只经过前置 Worker：域名写在 `apps/web/wrangler.front.jsonc` 对应环境的 `routes`；主 Worker（`apps/web/wrangler.jsonc`）与 jobs 没有公开地址。
<!-- cloudflare-only:end -->

Wrangler 使用 `env.production`（带预发时另有 `env.staging`）区分绑定与变量。新生成的项目不带预发：上线前在本地演示里检查，首次正式发布在 `RELEASE_PHASE=testing` 下进行并按 [上线门禁](./runbooks/launch-gate.md) 的「正式环境首次上线核对」逐条核对。

### 本地多 Worker 联调（已实测，wrangler 4.146 / @cloudflare/vite-plugin 1.62）

采用**两个进程**：`apps/web` 跑 `vite dev`，`apps/jobs` 跑 `wrangler dev`（`apps/jobs/scripts/dev.mjs`，端口取自 `.env.worktree` 的 `JOBS_PORT` / `JOBS_INSPECTOR_PORT`，并带 `--test-scheduled`）。根目录 `pnpm dev`（`turbo run dev`）同时启动两者。两个进程经本机 dev registry 自动互连，无需额外配置：
- web 的 `AI_MEDIA_WORKFLOW`（`script_name: "jobs"`）能创建 jobs 中定义的 Workflow 实例并查询状态；
- web 的 `EMAIL_QUEUE` producer 投递的消息由 jobs 的消费者处理；
- 手动触发 Cron：`curl "http://localhost:$JOBS_PORT/__scheduled?cron=*/5+*+*+*+*"`。
- 调试路由（仅 `vite dev`，生产构建返回 404）：`POST /api/dev/workflow` 启动实例、`GET /api/dev/workflow?id=` 查询状态、`POST /api/dev/email` 投递一封验证邮件（jobs 默认以 log 通道处理，只打日志）。

备选：Vite 插件的 `auxiliaryWorkers: [{ configPath: '../jobs/wrangler.jsonc' }]` 在单进程内同时运行两个 Worker，Workflow、Queue、Cron（经 `/cdn-cgi/local/explorer/api/local/scheduled?worker=jobs`）同样可用；未采用的原因是 jobs 会改由 web 的 Vite 构建并出现在 web 的构建产物中，与 jobs 独立部署（`wrangler deploy`）的方式不一致。

数据库连接：postgres.js 3.4.9 在 workerd 中调用 `sql.end()` 会产生无法捕获的「Stream was cancelled」，连接失败时其 socket 内部 promise 也会出现未处理的 rejection（不影响查询本身的错误传递）。因此 Worker 中按请求 / 事件创建 `createDb()`、不显式关闭，连接随请求结束由 workerd 回收，Hyperdrive 在边缘维护连接池；测试中由 `onUnhandledError` 只忽略来自该 polyfill 的 rejection（`packages/db/test/postgres-socket-rejection.ts`）。

## 4. 环境变量与绑定清单

### Secrets（线上 Wrangler secrets；本地 app `.dev.vars`，支付入口 `.env.local`）

本地支付入口是根目录 `.env.example` / `.env.local`：提交的模板仅含键和占位符，本地文件放真值且已 gitignore。当前只加载 Stripe/PayPal 五项支付凭据、billing CLI 的 test 开关与可选数据库连接。

- Web / Jobs：通过 `pnpm dev` 或 app 的 `dev` 脚本启动时，把五项支付变量同步到该 app 的 `.dev.vars` 管理区块；进程环境优先，原有认证配置保留。直接调用 `wrangler dev` 会绕过此同步，应使用项目脚本。
- billing seed / sync：Node 内置 dotenv 入口读取根 `.env.local`，共用同样的支付变量名；显式进程环境优先，空数据库值回退到 `.env.worktree`。同步 staging 时须明确指定 staging app 连接并核对库名。
- 认证：仍按 `apps/web/.dev.vars.example` 配置 app `.dev.vars`，OAuth mock 与邮件 log 保持原配置。
- 文本 AI：默认 Provider 密钥存于 Cloudflare AI Gateway BYOK；本地手动把 `AI_GATEWAY_TOKEN` 写入 `apps/web/.dev.vars`，可选的 Provider 密钥也写入同一文件的支付管理区块之外。默认 dev 支付同步只管理五项支付变量，不会把根 `.env.local` 或 shell 中的 AI 密钥同步到 Worker；非敏感 `AI_GATEWAY_ACCOUNT_ID` / `AI_GATEWAY_ID` 配置在 web 的 Wrangler vars（本地使用顶层 `vars`，线上使用对应环境的 `vars`）。不要把 AI 真值写入 vars 或前端环境变量。
- Orca：`.env.local` 不自动复制到子 worktree，每个 worktree 独立配置；数据库/端口仍用生成的 `.env.worktree`。
- 线上：`.env.local` 不自动上传，分别为 web/jobs 的线上环境（production，带预发时另有 staging）配置 Cloudflare secrets。

构建/部署不执行支付同步，也不会把根 dotenv 真值注入前端代码或 Wrangler vars。Cloudflare Vite 插件会把 **它实际选中的变量**（可能来自 `.dev.vars.<env>` 等，不一定是 app 的 `.dev.vars`）写入 SSR 构建目录的 `.dev.vars`，供本地 `vite preview` 使用；构建预渲染时对其中缺失或为空的键用 `.dev.vars.example` 的假值补齐（非空值保留，唯一例外是构建进程里非空的 `APP_URL` 优先；只写构建产物，不改工作区文件，也不随部署上传，见 `apps/web/scripts/prerender-env.ts`）；该文件也是被忽略的本地密钥文件，Web 的 Turbo build 排除它以防共享缓存携带本地密钥；整个 `dist` 目录不应作为可公开分享的纯静态产物。`vite preview` 使用构建时的密钥快照，并非直接读取最新根 dotenv。配置详情见 [支付联通 runbook](./runbooks/p2-payment-integration.md)。

```
BETTER_AUTH_SECRET
GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET
GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET
TURNSTILE_SECRET_KEY
ADMIN_STEP_UP_RESCUE          # 可选应急开关，平时不设置；见 runbooks/admin-step-up-rescue.md
RESEND_API_KEY                # jobs；仅 EMAIL_TRANSPORT=resend 时必填
STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET
PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET / PAYPAL_WEBHOOK_ID
AI_GATEWAY_TOKEN             # 文本 AI 的 Gateway 鉴权；BYOK 必需
OPENAI_API_KEY / ANTHROPIC_API_KEY / GOOGLE_API_KEY / DEEPSEEK_API_KEY / OPENROUTER_API_KEY   # 可选：Provider 密钥放 Worker 而非 BYOK；DeepSeek、OpenRouter 配合 AI_TEXT_EGRESS=direct 时直连（#152）
FAL_KEY
MEDIA_WEBHOOK_SECRET          # 回调 URL 的 HMAC
R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY   # R2 S3 API 令牌，仅授权 FILES 桶，用于签发预签名上传/下载 URL
SENTRY_DSN
```

文本 AI 默认在 Cloudflare **AI > AI Gateway > 所用 Gateway > Provider Keys** 保存所用 Provider 的 API Key（`default` alias），并开启 Gateway 鉴权。Worker 端只保存 `AI_GATEWAY_TOKEN` secret 与下方 account/gateway vars；Gateway 在请求不含 Provider 授权头时注入 BYOK 密钥。可选地将 Provider 密钥存为对应 Worker secret，模型工厂再经 Gateway 传给 Provider；显式 Provider 授权头会优先于 BYOK。两种方式的 Gateway 鉴权均使用 `cf-aig-authorization: Bearer <AI_GATEWAY_TOKEN>`，token 需有 **AI Gateway Run** 权限。见 [Cloudflare BYOK](https://developers.cloudflare.com/ai-gateway/configuration/bring-your-own-keys/)、[Gateway 鉴权](https://developers.cloudflare.com/ai-gateway/configuration/authentication/) 与 [AI 配置说明](./06-ai.md#gateway-与密钥)。

<!-- cloudflare-only:start -->
前置 Worker 不持有上述任何密钥。只有项目在 `apps/web/src/front/project.ts` 的钩子里用到密钥（如爬虫上报）时才需要：把名称写进 `apps/web/wrangler.front.jsonc` 对应环境的 `"secrets": { "required": ["<名称>"] }`，在 `apps/web` 目录用 `pnpm exec wrangler secret put <名称> --config wrangler.front.jsonc --env production` 录入；登记了却没录入时，`deploy-web.mjs check` 在迁移之前就停止发布。

**第三方登录的密钥先于发布录入。** 预渲染的登录页按 `template.config.ts` 的 `auth.oauth` 显示按钮，不看线上有没有凭据；所以 `deploy:resources --apply` 在创建资源之前、`deploy-web.mjs check` 在迁移之前列出主 Worker 上的密钥名称（只读名称，不读值；令牌的 Workers Scripts 权限已够），缺少任一已启用登录方式的 `<提供方>_CLIENT_ID` / `<提供方>_CLIENT_SECRET` 就停止发布。写在 `apps/web/wrangler.jsonc` 对应环境 `vars` 里的 client id 也算有。首次上线、主 Worker 还不存在时同样停下：先用下面的命令录入，wrangler 会询问是否新建一个空的 Worker。
<!-- cloudflare-only:end -->

主 Worker 的密钥在线上通过 `apps/web` 目录的 `pnpm exec wrangler secret put AI_GATEWAY_TOKEN --env production` 交互输入 Gateway token；该命令会创建新 Worker 版本并立即部署。采用可选方式时，用同一命令分别配置实际使用的 Provider secret。带预发的项目 staging 改用 `--env staging`，各环境独立配置。本地 `.dev.vars` 不会随部署上传；凭据只在交互输入或本地被忽略文件中填写，不出现在命令参数、提交或日志中。见 [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)。

Sentry 的 `SENTRY_DSN` 仅供主 Worker 与 jobs 服务端上报，两者的各线上环境 secret 分别配置<!-- cloudflare-only:start -->（前置 Worker 不接 Sentry，出错只写 Workers 日志）<!-- cloudflare-only:end -->；
`SENTRY_AUTH_TOKEN`、`SENTRY_ORG`、`SENTRY_PROJECT` 只用于 GitHub `production`（带预发时另有 `staging`）environment 的
source map 上传，不进入 Wrangler vars、Worker bundle 或浏览器。运行时必须同时有 DSN 与
`SENTRY_ENVIRONMENT=staging|production|smoke` 才初始化 SDK；顶层 development 与测试默认不发送。
本地一次真实事件的显式验证及凭据处理见 [Sentry runbook](./runbooks/sentry.md)。

### Vars（非敏感）
```
APP_URL
PAYPAL_ENV=sandbox|live          # 规划项；当前 P2 工厂固定 sandbox，不读取该变量
AI_GATEWAY_ACCOUNT_ID / AI_GATEWAY_ID
AI_TEXT_EGRESS=direct|gateway   # CF 缺省 gateway；DeepSeek 需逐块流式时设 direct（Gateway 会整段缓冲 DeepSeek SSE，见 06-ai）
R2_ACCOUNT_ID / R2_FILES_BUCKET   # 拼接 S3 兼容端点
TURNSTILE_SITE_KEY(前端公开)
EMAIL_TRANSPORT=log|resend|cloudflare  # jobs 的邮件发送通道，默认 log：只记录收件人与模板名、不调用外部服务
EMAIL_FROM                        # jobs；resend / cloudflare 通道必填，如 `MyApp <noreply@example.com>`，域名需在 Resend 验证或在 Cloudflare 开通发信
EMAIL_REPLY_TO                    # jobs，可选；默认回复地址（通常为 app.supportEmail）
SENTRY_ENVIRONMENT=development|staging|production|smoke  # 服务端 SDK 开关；staging 在对应 Wrangler env 声明
APP_VERSION                      # CI 完整提交 SHA；jobs 通过 --var 注入，web 在 Vite 构建时固化
```

jobs 侧的邮件变量由 `@saas/config` 的 `withEmailEnv()` 校验（`apps/jobs/src/env.ts`），`resend` 通道缺少 `RESEND_API_KEY` / `EMAIL_FROM`、`cloudflare` 通道缺少 `EMAIL_FROM` 或 `EMAIL` 绑定时，jobs 按变量名报错、整批不确认，由队列按 `max_retries`（5 次）重投；重试用完仍未修好时平台丢弃这些邮件，jobs 只留下每次的环境校验报错（各通道相同，没有额外保留）。这项校验对 jobs 全局生效：缺配置期间定时任务和其他队列也会一起报错，与 Resend 缺密钥时相同。三个通道之间不自动回退。

`EMAIL_TRANSPORT=cloudflare` 经 Cloudflare Email Sending 的 `send_email` 绑定 `EMAIL` 发信，不需要任何密钥；jobs 的 `wrangler.jsonc` 三个环境已声明该绑定（不限制发件地址），没开通发信时部署不受影响。启用步骤：

1. 在发件域名所在账号开通发信：`pnpm --filter @saas/jobs exec wrangler email sending enable <域名>`，Cloudflare 自动添加退信子域的 MX / SPF / DKIM，域名没有 DMARC 时加 `p=reject`；用 `wrangler email sending list <域名>` 查开通状态。已有别的服务替该域名发信时，先核对它的邮件 SPF 或 DKIM 是否对齐：已对齐不用改；未对齐才临时把 DMARC 改成 `p=none`，对齐后再恢复到 `p=quarantine` / `p=reject`。
2. 给任意收件人发信需要 Workers Paid；Workers Free 只能发给已验证的收件地址。每账号每月含 3000 封，超出按量计费；新账号日额度共享（超额报 `E_DAILY_LIMIT_EXCEEDED`，不重试）。
3. jobs 设 `EMAIL_TRANSPORT=cloudflare` 与 `EMAIL_FROM`（发件域名须是已开通的域名）。

限制：

- 只允许事务邮件（验证码、找回密码、通知）。cloudflare 通道下 `newsletter` 邮件会被丢弃（不发送、不重试），并记 error 级日志 `email.transport_rejected`（含模板名）；开 newsletter 的站请用 resend 通道。
- 重试规则：官方的限流、服务内部错误、域名开通未完成三个错误码重试，其余错误码（含不认识的值，记为 `E_UNKNOWN`）不重试；没有错误码时，`TypeError`（官方说明为入参不符合接口）不重试，其他异常重试。失败只记固定的错误码摘要，不带原始错误，收件人和正文不会进日志或错误上报。
- 绑定没有幂等键，队列重试时可能重复投递同一封。
- 本地 `wrangler dev` 用模拟绑定，会在控制台显示收件地址和主题，正文存到本地文件并显示文件路径，本地只用测试收件人和测试数据（[本地发信模拟](https://developers.cloudflare.com/email-service/observability/local-development/sending/)）。
- 自托管（Node）不支持该通道，选它会按变量名报错。
- 绑定名 `EMAIL` 会占用 jobs 里同名的变量或密钥；项目已有名为 `EMAIL` 的变量或密钥时先改名，否则部署时冲突。

出处：[Workers API 与错误码](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/)、[发信绑定](https://developers.cloudflare.com/email-service/configuration/send-bindings/)、[域名开通](https://developers.cloudflare.com/email-service/configuration/domains/)、[价格](https://developers.cloudflare.com/email-service/platform/pricing/)、[额度](https://developers.cloudflare.com/email-service/platform/limits/)（核对于 2026-12-14）。

### Bindings

KV、R2、队列与 Hyperdrive 的 ID 由部署资源解析填入部署配置（§0「部署资源自动解析」）。
```
HYPERDRIVE, HYPERDRIVE_CACHED     (Hyperdrive)
FILES                             (R2)
CACHE                             (KV)
EMAIL                             (Send Email，仅 jobs；EMAIL_TRANSPORT=cloudflare 时使用)
RATE_LIMITER                      (Durable Object: 类在计数 Worker，web 通过 script_name 绑定)
EMAIL_QUEUE, EVENTS_QUEUE         (Queues: web 为 producer，jobs 为 consumer)
AI_MEDIA_WORKFLOW                 (Workflows: 定义在 jobs，web 通过 script_name 绑定)
JOBS                              (Service Binding: web → jobs，可选)
AI                                (Workers AI，可选)
```

## 5. 部署与 CI（GitHub Actions）

```
PR:    install → biome check → typecheck → unit test (vitest-plugin) → build
       并行 e2e-smoke：临时 PG → migrate → 本地 vite dev → Chromium 冒烟
       → （可选，且 PR 不含新迁移时）部署预览版本
main:  以上；带预发的仓库另有 数据库迁移(staging) → 部署 staging → e2e (Playwright)
tag:   发布门禁 → production 审批 → 核对生产域名 → 解析部署资源（只查找） → 核对域名归属、运行位置、第三方登录与前置的密钥名称 → 构建 jobs/web/前置 → 核对构建产物 → 数据库迁移 → 部署 jobs → 主 Worker 与前置 → 线上版本核对 → 冒烟测试
```

<!-- staging-only:start -->
**staging 自动发布**（只在模板与保留预发的项目中存在）：`.github/workflows/deploy-staging.yml` 跟随 main 上成功的 `CI`，检出该次 CI 的提交；也可在 main 上手动触发 `workflow_dispatch`。手动发布可以填 `sha` 指定 main 历史里的某个旧提交（完整 40 位，留空为 main 当前提交），例如把预发退回上一个正常的版本；检出、版本号、健康核对与冒烟都用它，发布工具仍取自 main。格式在检出之前先验证，检出后再核对就是这个提交。运行标题写明实际部署的提交，正式发布按它认预发成功。手动发布复用生产 CI 门禁：目标 SHA 必须有本仓库 main 上成功的 `CI` push 运行。仓库变量 `RELEASE_PHASE` 仅接受 `testing|live`，未设置按 `live`；`testing` 可绕过 CI，上线后仅手动选择 `bypass=hotfix` 并填写非空 `reason` 才能绕过。每次绕过都会输出 warning 与 Job Summary，记录类型、原因和触发人。发布使用 GitHub `staging` environment，`staging-deploy` concurrency 串行执行且不取消进行中的运行。PR 的 `ci.yml` 不引用 staging secrets，只操作临时 CI 数据库。

发布顺序为 install → 核对数据库已应用的迁移能否配合目标提交（与生产相同，见 [生产发布](runbooks/production-neon.md) §7）→ 解析部署资源（`--apply`，创建前先核对域名归属、旧网站会不会因此断开、第三方登录的密钥名称）→ 核对域名归属、运行位置、第三方登录与前置的密钥名称 → 构建 jobs、主 Worker（含计数 Worker）与前置 → 核对构建产物（`deploy-web.mjs check-build`）→ Sentry release / source map 上传 → Neon 迁移 → 部署 jobs → 计数 Worker → 主 Worker 与前置（先后由 `deploy-web.mjs` 决定，每步确认健康）→ 线上版本核对 → Playwright `staging` 项目 → finalize release。release 与 jobs、主 Worker、前置的 `APP_VERSION` 均为所检出提交的完整 SHA（`workflow_run.head_sha`，手动运行时为填写的 `sha`，留空则为 `github.sha`），与 `/api/health` 的 `version`（主 Worker）和 `front.version`（前置）一致。迁移通过 environment 的 `STAGING_MIGRATION_DATABASE_URL` 直连 Neon，以 `migrator` 执行；Cloudflare 认证使用 `CLOUDFLARE_API_TOKEN` 与 `CLOUDFLARE_ACCOUNT_ID`。健康检查每 5 秒轮询、最多 3 分钟，要求 200、`db.status=up`、当步应当更新的 Worker 版本等于目标 SHA；之后用 Chromium 检查首页、定价与一次随机邮箱注册。任一步失败即停止发布；资源解析、构建或产物核对失败时不迁移、不部署。解析脚本取自 main 的发布工具（与迁移脚本相同），以 `--root` 指向所检出的提交，只注入 Cloudflare 凭据。
<!-- staging-only:end -->
<!-- cloudflare-only:start -->
production 在 deploy job 的构建前运行同一脚本的只读 plan，缺资源即失败；回滚到本功能之前的 tag 时脚本仍来自 main，旧 tag 的 web 按其 `wrangler.jsonc` 构建。目标提交没有 `apps/web/wrangler.front.jsonc` 时跳过前置，只部署 web，由它取回域名；没有 `apps/web/wrangler.limiter.jsonc` 时不部署计数 Worker，线上那个留着不动。
<!-- cloudflare-only:end -->

<!-- staging-only:start -->
jobs 用 `wrangler deploy --config wrangler.deploy.json --env staging --dry-run --no-x-provision --outdir dist --var APP_VERSION:<SHA>` 构建；web 用 `CLOUDFLARE_ENV=staging WRANGLER_DEPLOY_CONFIG=wrangler.deploy.json APP_VERSION=<SHA> pnpm --filter @saas/web build`（含产物检查），两个不可达的 Hyperdrive 占位连接保留。构建后 `sentry-cli releases new` 创建 release，分别对 `apps/web/dist/server` 与 `apps/jobs/dist` 执行 `sourcemaps inject`，再以 `--release <SHA> --dist web|jobs --validate --strict --wait` 上传。web/jobs 的独立 dist 避免同名文件冲突，并与各自 SDK 配置一致。上传经 `scripts/deploy/sentry-release.sh`：三项 Sentry secret 都没配时跳过并告警，只配一部分时报错；上传失败阻止部署；浏览器尚未接入 SDK，CI 在部署前删除 `dist/client` 下的全部 `.map`。SSR 与 jobs map 不在静态 assets 目录内。

部署直接使用注入后的产物：jobs 指定 `dist/index.js --config wrangler.deploy.json --no-bundle` 并再次传入版本 var；计数 Worker、主 Worker 与前置由 `scripts/deploy/deploy-web.mjs` 部署，分别用 `dist/limiter/wrangler.json`、`dist/server/wrangler.json` 与 `dist/front/wrangler.json`（包含所选环境的绑定与 client assets 路径），不重新打包。部署都带 `--no-x-provision --message <SHA>`。不要直接运行 `wrangler deploy` 部署网站，它只部署主 Worker。Sentry 认证只在上传与 finalize 步骤从 environment secrets 读取，PR CI 不上传。验收与失败排查见 [Sentry runbook](./runbooks/sentry.md)。
<!-- staging-only:end -->

<!-- template-only:start -->
GitHub `staging` environment 三项 secrets（`CLOUDFLARE_ACCOUNT_ID`、`STAGING_MIGRATION_DATABASE_URL`、`CLOUDFLARE_API_TOKEN`）已配置，CI token 已验证 active 与当前 account。PR #62 合并为 `ad1b5da` 后的首次自动发布在 web 预渲染阶段失败：本地 Hyperdrive 缺少模拟连接串，迁移与 jobs 已成功。PR #64 合并为 `ce623ca`，在 Deploy web 的环境变量中为两个 Hyperdrive 绑定设置不可达的本地占位连接；仅使预渲染 preview 能启动，快照按既有设计降级为示例数据，绝不连接真实库。其触发的 [Deploy staging run 37894416572](https://github.com/ustclhx/saas-template/actions/runs/37894416572) 于 `2026-10-09T06:36:31Z–06:38:28Z` 全部成功：Neon 迁移 → jobs → web → 版本健康检查 → staging 冒烟（`3 passed (10.0s)`）。健康检查匹配完整 `ce623cab63a99d6eee8c8ba67eeb09e564f97779` 且 `db.status=up`，任务 7.4 已验收；本机原三项冒烟（6.2）亦已通过，断言与超时未改。PR3 仅补齐文档与任务记录，9.2 24 小时观察保留未完成。操作与回滚见 [Neon staging runbook](./runbooks/staging-neon.md)。
<!-- template-only:end -->

### 本地冒烟 e2e

PR 与 main 的 `e2e-smoke` job 和 `check` 并行运行，使用独立 Postgres 17 服务，先初始化角色并应用现有迁移，再由 Playwright 启动本地 `vite dev`。只运行 `playwright.smoke.config.ts` 选中的一个主流程用例：注册进入个人空间、真实退出后密码登录、购买积分包、付款回调入账及重复投递不重复发积分。job 预算 6 分钟，Chromium headless shell 按 Playwright 版本缓存；无 PR secrets，认证签名密钥在临时 runner 随机生成。

在已完成 Orca setup 的 worktree 中，确保本地 PG 已启动、认证 `.dev.vars` 按模板配置，且本 worktree 的 dev 端口空闲，运行：

```sh
pnpm --filter @saas/db db:migrate
pnpm --filter @saas/web exec playwright install --only-shell chromium
pnpm --filter @saas/web test:e2e:smoke
```

夹具只接受 localhost 上的 `saas_wt_*` 隔离数据库（CI 使用 `saas_ci_e2e`），仅写入测试套餐，用户和付款通过应用产生。`smoke.vite.ts` 只在专用本地 dev 服务中替换 `createTestPaymentRuntime`，fake Provider 返回本地结账地址与确定的付款事件，复用真实支付服务与 Webhook 去重/入账管线。浏览器复用现有 Turnstile stub；Worker 的 siteverify 返回本地响应，其余外部 fetch 被阻止。五项支付凭据在 dev 子进程中清空，不复用已有服务，不访问 Stripe、PayPal 或 staging；该用例不代表真实平台联通验收。

失败时 CI 只上传 `apps/web/playwright-report/` HTML 报告，保留 7 天；此配置始终禁用 trace、video、截图，不上传 `test-results` 或服务端日志。其余离线 e2e 仍用 `pnpm --filter @saas/web test:e2e`。

### 夜间全量测试

`.github/workflows/nightly.yml`（Actions 中的 **Nightly**）每日 UTC 19:00（北京时间次日 03:00）定时运行，也支持 `workflow_dispatch` 手动触发；都仅运行 `main`。频率、同步后运行与只重跑失败项见 [CI 规范 §7](ci.md#7-nightly)；两套 e2e 定义在可复用的 `e2e-full.yml`、`e2e-multi-tenant.yml`，大版本发版前私有仓库里的 Mac 再用同一份跑一次（[§8](ci.md#8-自建执行机端到端)）。四个 job 独立执行，互不阻塞：

- `e2e-full`：使用临时 Postgres 17，运行 `pnpm --filter @saas/web test:e2e`，采用默认 `playwright.config.ts` 的离线测试范围，分 3 片并行，不需要外部服务密钥；不包含 Stripe 专用测试、staging / production 项目；默认关闭或需专用配置的用例在并行的另一个 job 里依次运行（见 [CI 规范 §6](ci.md#6-e2e-配置一览)）。
- `e2e-multi-tenant`：在 runner 的检出副本中用 `sed` 把 `template.config.ts` 改为 `multiTenant: true`，运行 `e2e/workspace.spec.ts` 与 `e2e/app-shell.spec.ts`，覆盖团队空间创建、邀请、成员管理与侧边栏工作区菜单（默认配置只覆盖单空间分支）；使用独立的 `saas_wt_multi_tenant` 库。
- `create-project-verify`：运行 `pnpm test:create-project:verify`，验证生成项目的真实副本；衍生项目不包含该模板维护脚本，生成时去掉整个 job。
- `pvuv-fjs-check`：运行 `node scripts/check-pvuv-fjs.mjs`，只读下载 pvuv 的 `f.js`，核对固定的 SHA-256 与传输方式，不需要凭据。变化时按 [pvuv f.js 巡检](runbooks/pvuv-fjs.md) 核对后更新哈希。

失败时上传 Playwright report 与 trace，保留 14 天。job 失败或超时、被取消时，自动创建带 `nightly-failure` 标签的 issue；如果已有未关闭且带同标签的 issue，则追加评论。通知包含运行日期、未通过的 job（标明失败还是超时或被取消）和 Actions run 链接。

在仓库 **Actions → Nightly** 查看运行结果，先按失败 job 下载报告与 trace，再判断是界面或行为变化造成的过时断言，还是真实功能缺陷；修正断言或业务实现，不删除有效用例或增加 retry 掩盖失败。衍生项目同步模板后会继承此 workflow，用仓库变量 `NIGHTLY_FREQUENCY=weekly` 改为每周一次，不改文件。

**阶段二私有 PG 迁移**：CI 可运行 `cloudflared access tcp`（需要 §2 的公网主机名 + Access 备选方式）在本地开转发端口，再执行迁移；或通过 SSH 在生产服务器上执行迁移。

**迁移原则**：只做向后兼容的变更（先加字段/表 → 部署代码 → 再删旧字段），保证 web/jobs 滚动发布期间新旧代码都能运行。staging 与 production 共用 `node scripts/production/migrate.mjs`，强制 `lock_timeout=5s`、`statement_timeout=15min`；锁超时后停止部署。CI 用固定版本 `squawk-cli` 检查相对 base 新增的 SQL；例外必须用 squawk ignore 注释并在同一行说明原因，不修改历史 SQL 来隐藏风险。

每次生产发布在迁移前都只读查询数据库里已应用的迁移，和目标提交比较（`scripts/production/check-rollback.mjs`，回滚也一样）。目标提交没有的每一条，应用时的内容都要声明 `-- rollback-safe: <旧代码仍兼容的具体原因>` 才放行，否则停下，改为向前修复。两边都有的，除整行注释与空行外内容必须相同；目标里还没应用、`when` 却早于数据库最新记录的会被迁移器永远跳过，也停下。旧提交只能从 main 手动发布，推送标签会被拦下。该声明只说明 Worker 回退兼容性，不表示 SQL 可以反向执行。新迁移由协调者合并后统一生成并判断；worker 不生成迁移。

<!-- cloudflare-only:start -->
**生产部署顺序**：门禁 → production environment 审批 → 核对生产域名 → 核对目标提交与数据库已应用的迁移 → 解析部署资源 → 核对域名归属、运行位置、第三方登录与前置的密钥名称 → 构建 `apps/jobs` 与 `apps/web`（含前置与计数 Worker）→ 核对构建产物（`deploy-web.mjs check-build`；以上不合格都在迁移前停下）→ source map 上传 → 迁移 → jobs → 计数 Worker → 主 Worker 与前置（先后由 `deploy-web.mjs` 决定，每步确认健康）→ 线上版本核对 → 只读冒烟。构建失败不执行迁移。线上版本核对（`scripts/deploy/verify-activation.mjs`，只读 Cloudflare API）要求 jobs、计数 Worker、主 Worker 与前置的当前部署都只有这次上传的一个版本且占 100%，web `/api/health` 的 `workerVersionId` 与 `front.workerVersionId`（两个 Worker 各自的 `version_metadata` 绑定 `CF_VERSION_METADATA`，只回报版本 ID）与控制面一致；域名归前置、主 Worker 没有任何公开地址、运行位置与配置相同；边缘传播有限次重试且有总时限，令牌被拒直接失败；回滚到还没有该绑定的旧 tag 时不探测健康接口的版本字段，只核对控制面（完整提交仍由健康检查核对）。生产仍要求 main 历史与审批（仓库带预发时另要求 staging 发布成功），CI 绕过不影响这些要求。`RELEASE_PHASE=live` 必须配置 Sentry DSN 与上传配置，`testing` 缺失仅在 warning 与摘要中提示。详见 [生产发布 runbook](./runbooks/production-neon.md#7-发布与回滚)。
<!-- cloudflare-only:end -->

## 6. 安全清单

- 所有 Webhook 验签；回调 URL 带 HMAC；验签失败记录并告警。
- 线上 Secrets 存 Wrangler secrets；本地真值文件 `.env.local`、app `.dev.vars` 与 SSR 预览 `.dev.vars` 均被忽略，不进 Git、前端资源或公开日志。只提交不含真值的 `.env.example` / `.dev.vars.example`。
- Turnstile + 限流保护认证与 AI 接口。
- R2 桶不公开；下载经鉴权签发短期 URL。
- 服务端下载外部 URL 时限制域名白名单、大小与超时（防 SSRF）。
- 管理后台操作写 `audit_log`；模拟登录有明显提示并记录。
- 数据库最小权限账号；自建 PG 只经 Tunnel（Workers VPC 或 Access）访问，不开放公网端口；Neon staging 通过非 pooled TLS 直连，不使用默认 owner 作为 Worker 连接账号。
- 依赖更新：Renovate / Dependabot。

### 安全响应头与 CSP 上线

`apps/web/src/security-headers.ts` 是 Cloudflare / Node 共用的响应头策略。页面、API、Server Function、重定向与错误响应都补齐 `X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: strict-origin`；只有 HTTPS 响应补 `Strict-Transport-Security: max-age=31536000; includeSubDomains`。已有同名头原样保留，错误响应也携带请求 ID。来源策略只带域名：地址里可能有令牌，见[产品分析](analytics.md#带令牌的地址)。

完整 CSP 只发送 `Content-Security-Policy-Report-Only`，其中 `frame-ancestors 'none'` 与 X-Frame-Options 一致；当前实际防嵌入由 X-Frame-Options 执行。脚本来源含同源与 Turnstile，表单允许 Stripe Checkout / Portal 跳转，R2 使用 `R2_ACCOUNT_ID` 拼接的精确下载 origin，Node 对象存储使用 `S3_ENDPOINT` 的 origin。Sentry SDK 只在服务端运行，策略不含它的域名。不使用全局 `*`。样式允许组件库实际使用的内联 style 属性。

浏览器端提前设置 Zod `jitless`，避免运行时编译与 Function 探测产生 CSP 违规。动态 SSR 为每个请求产生独立 nonce，路由器统一给主题和水合脚本加 nonce，SSR / 对话 API 流继续透传。预渲染静态 HTML 则对构建产物中的内联脚本计算 SHA-256 内容哈希，哈希按 HTML parser 的换行与 NUL 规范化规则计算，原始字节、缓存头及 ETag 保持不变；304 不替换缓存文档已有的哈希策略。
<!-- cloudflare-only:start -->
Cloudflare 上前置与主 Worker 都配置 `ASSETS` 绑定、`assets.html_handling: "none"` 与 `assets.run_worker_first`（两份必须一致，由 `apps/web/scripts/check-static-routing.ts` 核对）：只列必须先到前置 Worker 的预渲染 HTML、站点图标、`.txt`、`.xml` 与转义写法；登记的静态文件存在时由静态层直接返回（登记目录里的 `.html`、`.txt`、`.xml` 和带转义写法的地址仍先到 Worker，内容与缓存不变，每次请求多经一次 Worker），其余地址都到 Worker。地址与 HTML 文件的对应（`/about` 读 `about.html`、`/about/` 与 `/about.html` 307 到 `/about`）由 `src/server/cloudflare/assets.ts` 处理，与平台默认一致。这些规则由前置 Worker（`wrangler.front.jsonc`）与主 Worker 共用：前置先查预渲染内容，未命中再转给主 Worker 渲染，因此首页不访问数据库、不等主 Worker 也能携带安全头。Node 在 Nitro HTTP 外层为静态响应补安全头。
<!-- cloudflare-only:end -->

以下静态资源的响应头由 [`apps/web/public/_headers`](../apps/web/public/_headers) 配置。构建时该文件复制到 `dist/client/_headers`，Workers 只解析规则，不公开文件本身（[官方文档](https://developers.cloudflare.com/workers/static-assets/headers/)，2026-12-13 核对）。

- `/assets/*` 仅放文件名含内容哈希的构建资源。Cloudflare 和 Node（Nitro 自动设置）均返回 `Cache-Control: public, max-age=31536000, immutable`，一年内回访无需重新验证。
- `/og/*` 的分享图缓存一天。`/fonts/share-card/*` 的字体内容稳定，Cloudflare 和 Node 均沿用一年缓存。分享图和分享卡片字体在 Cloudflare 上均带 `noindex` 与 `nosniff`。

静态目录里不存在的文件，两个目标都返回 `no-store` 的 404，不渲染页面（`src/server/static-files.ts`）。不要在 `run_worker_first` 里用 `!` 排除静态目录：`_headers` 只按路径生效、不分状态码，404 会带上一年缓存，发版时短暂取不到的脚本会被浏览器记住一年。发布后的只读冒烟会请求一个不存在的脚本核对。
这项改动上线前的版本返回的 404 带一年缓存；已经记住它的浏览器不会再请求那个地址，要等文件内容变化、换了文件名才好（或由访客清除缓存）。

这些静态资源的 `Referrer-Policy: strict-origin` 由 `_headers` 的 `/*` 规则统一提供，新增静态目录自动带上。多条规则命中时 Cloudflare 会把同名头用逗号拼接，这个头只能写在 `/*` 一处，由 `apps/web/scripts/asset-headers.test.ts` 检查。

<!-- cloudflare-only:start -->
其他路径继续经过前置 Worker。预渲染 HTML、站点图标、robots.txt 与站点地图等固定地址不使用上述一年缓存。`public/` 下新增静态文件或目录时登记归属：直接公开的加进 `src/server/static-files.ts` 的 `STATIC_FILES`（要长期缓存的另在 `_headers` 写规则），要先过项目闸门的加进两份配置的 `run_worker_first`；没登记的由 `apps/web/scripts/check-static-routing.ts` 在 `pnpm build` 里拦下并写明怎么改。同一检查也不许产物里有 `_redirects`（在静态层生效，绕过项目闸门，跳转写进 `src/front/project.ts`）、没被 `.assetsignore` 排除的 `.dev.vars` 与 `wrangler.json`、同名的 `X` 与 `X.html`。
<!-- cloudflare-only:end -->

上线步骤：

1. 本地 `pnpm build` 后，用浏览器检查预渲染首页、登录与已登录对话页的主题、水合、导航和 CSP 违规事件；保留结果到私有证据库，并在 PR 中引用。
2. 在线上环境检查真实 Turnstile、对话流、R2 媒体预览及 Sentry 错误上报（新项目在首次正式发布的 `RELEASE_PHASE=testing` 阶段，结账跳转在开放收款后；带预发的项目在 staging）；按浏览器 `securitypolicyviolation` 事件 / 控制台定位策略外来源。当前未设置自动报告接收端，需主动收集浏览器事件。
3. 新增集成时只添加实际 origin，复测对应流程。Report-Only 无违规和功能验收通过后，再单独决定是否切换为强制 CSP；本次不切换。

## 7. 可观测性

| 维度 | 工具 |
|---|---|
| 错误 | Sentry（web + jobs，带 release 与 source map） |
| 日志 | Workers Logs（结构化 JSON，含 requestId、workspaceId、userId） |
| 流量 | Cloudflare Web Analytics；产品漏斗默认自建 Plausible，可选 PostHog，见 [埋点](analytics.md) |
| AI | AI Gateway 仪表盘 |
| 业务指标 | 管理后台：注册、付费转化、MRR、积分消耗、任务成功率（不含测试账号与管理员，[口径](analytics.md#9-后台统计口径)） |
| 数据库 | pg_stat_statements、导出器指标、备份状态 |

Sentry 只在服务端启用，接入 web fetch 与 jobs fetch / Queue / Cron / Workflow；事件经统一
`beforeSend` 脱敏过滤器处理，不采集邮箱、Authorization、Cookie、支付凭据或 AI 对话内容。
事件 release 为完整部署 SHA，dist 为 `web` 或 `jobs`，request ID 标签用于关联 Workers Logs。
生产的前置、主 Worker 与 jobs 都在各自 Wrangler 配置的 `env.production.observability` 开启日志并设 `head_sampling_rate: 1`；计数 Worker 同样开启，但关掉调用日志，限流故障查主 Worker 的 `rate_limit.unavailable`。

events 消费失败达到 6 次或出现不可重试错误时进入 `events-dlq`（线上分别为
`events-dlq-production`，带预发时另有 `events-dlq-staging`）。jobs 通过 producer 绑定直接转投不可重试消息，
确认发送成功后才 ack；死信消费者复用 `job_engine.message` 与 `job_engine.dead_letter`，
持久化原消息 ID、原队列、尝试次数、失败原因与时间，再直接发送运营告警，避免告警再次进入失败队列。
邮件队列继续沿用现有丢弃策略。队列创建、数据库最小授权和上线清单见
[生产 runbook §7a](./runbooks/production-neon.md#7a-events-死信队列与上线清单)。
管理员测试异常入口需新鲜的实时平台管理员会话、同源 POST 与后台审计；没有公开测试入口。
本地真实事件与线上可读堆栈的验收步骤见 [Sentry runbook](./runbooks/sentry.md) §3。

<!-- template-only:start -->
## 8. 延迟基线（Phase 0 实测 7.4，2026-10-03）

**现行做法**：前置 Worker 不设运行位置，主 Worker 按环境显式写 `placement`，固定在离数据库往返最短的机房。取值只认 `scripts/deploy/placement-regions.json` 的实测结果，补一条的步骤见 §0「主 Worker 的运行位置」。
同名地区不一定最近：Neon `aws-us-east-2` 实测应填 `aws:us-east-1`（每次查库 13–18 ms），填同名的 `aws:us-east-2` 是 36–42 ms（2026-12-24）。发布后可从 `/api/health` 的响应头 `cf-placement` 与正文 `db.latencyMs` 核对。官方说明见 [Placement](https://developers.cloudflare.com/workers/configuration/placement/)（2026-12-25 核对）。以下为得出这一做法之前的历史测量。

### 生产初测（2026-10-16，v0.1.0）

`https://app.ezarouter.cc/api/health` 顺序请求 40 次（间隔 1 秒），记录 Worker 内 `db.latencyMs`（Hyperdrive → Neon `aws-us-west-2`，非缓存连接）与 `cf-ray` 入口机房。全部入口为 LAX（开发机经美国西部出口）：

| n | min | p50 | p90 | p95 | max |
|---|---|---|---|---|---|
| 40 | 40 ms | 45 ms | 90 ms | 116 ms | 171 ms |

这是单一入口、默认放置下的健康探测往返，只作上线基线；Smart Placement 与显式放置对比需按下文 `scripts/probes/latency/` 部署临时探针 Worker（绑定生产 Hyperdrive、只读 `setting`），2026-10-18 用户决定移交派生项目按真实用户地域执行（原 `add-cloud-production-neon` 5.1，不属于模板验收）。

> **2026-10-03 实测时 staging 数据库在开发者本机，以下历史数据只证明「Worker → Hyperdrive → Workers VPC → Tunnel → 本机 PG」链路可用，不代表当前 Neon 或生产延迟。** 派生项目上线时按实际 Neon 区域与用户地域重新测量放置对比。

### 测试方法

可重复执行的探针在 `scripts/probes/latency/`（部署、运行、清理步骤见其 README）：

- 临时 Worker `probe-74-latency-{off,smart,eu,ap}`，代码相同，只有放置方式不同：关闭放置、Smart Placement、显式放置 `aws:eu-central-1`（实际执行于 FRA）、显式放置 `aws:ap-northeast-1`（实际执行于 NRT）。都绑定 `saas-template-staging`（关缓存）。
- 每个 HTTP 请求新建一个 postgres.js 客户端（选项同 `createDb`：`max: 5`、`fetch_types: false`、`prepare: true`），对 `setting` 表顺序执行同一查询 `select value from setting where key = $1` 共 6 次，在 Worker 内计时：第 1 次为**首次建连**（新连接 + prepare），后 5 次为**复用连接**。
- 记录 `request.cf.colo`（入口机房）、Worker 内请求 `cloudflare.com/cdn-cgi/trace` 得到的 `colo`（实际执行机房）、响应头 `cf-placement`。
- **两个以上地区**：本机（经代理出口在美国西部）直接请求时入口固定为 LAX；另用两种方式让 Worker 在其他地区执行：① 显式放置（targeted placement）；② 由显式放置在 FRA / NRT 的探针 Worker 经 `/relay` 转发请求，使 off / smart 两个 Worker 的入口机房分别为 FRA、NRT。
- 每组 60 个请求（60 个首次建连样本、300 个复用连接样本），顺序执行。原始数据在 `scripts/probes/latency/results/`。

本机环境：两个 `cloudflared` 副本的 Tunnel 连接都注册在 LAX（`lax01/08/10/13`），即从 Cloudflare 看，数据库「位于」LAX；每次数据库往返都包含 LAX ↔ 开发者本机（经本机代理）这一段。

### 结果（Worker 内测得的数据库往返，单位 ms，p50 / p95）

| 入口机房 | 执行机房 | 放置 | `cf-placement` | 首次建连 | 复用连接 |
|---|---|---|---|---|---|
| LAX | LAX | 关 | — | 320 / 1576（第 1 轮）；482 / 501（第 2 轮） | 159 / 166；161 / 167 |
| LAX | LAX | Smart | `local-LAX` | 479 / 501 | 162 / 166 |
| LAX | FRA | 显式 `aws:eu-central-1` | `remote-FRA` | 704 / 911 | 312 / 398 |
| LAX | NRT | 显式 `aws:ap-northeast-1` | `remote-NRT` | 670 / 705 | 262 / 272 |
| FRA（经 relay） | FRA | 关 | — | 782 / 889 | 312 / 458 |
| FRA（经 relay） | FRA | Smart | `local-FRA` | 786 / 938 | 314 / 323 |
| NRT（经 relay） | NRT | 关 | — | 695 / 851 | 264 / 281 |
| NRT（经 relay） | NRT | Smart | `local-NRT` | 694 / 726 | 264 / 277 |

对照组（`prepare: false`）：LAX 执行时首次 323 / 377、复用 319 / 347；FRA 执行时首次 630 / 727、复用 621 / 719。

所有测量与预热（Smart Placement 预热约 3,500 个请求）中没有失败请求。

### 结论

1. **链路可用**：LAX、FRA、NRT 三个执行位置经 Hyperdrive（关缓存）查询本机 `saas_staging` 均成功。
2. **单次往返由「执行机房 → Tunnel 接入点（LAX）→ 本机」决定**：LAX 执行约 160 ms（几乎全部是 LAX ↔ 本机），FRA 约 310 ms，NRT 约 265 ms；不同执行位置之间的差值（约 +150 / +105 ms）就是执行机房到 LAX 的距离。
3. **Smart Placement 在本场景下没有效果**：入口为 LAX 时决定为 `local-LAX`（本来就在 Tunnel 接入点，合理）；入口为 FRA / NRT 时，在约 70 分钟、约 3,000 个请求后仍为 `local-FRA` / `local-NRT`，没有把 Worker 移到 LAX，延迟与关闭时相同。原因未查实，可能是：Smart Placement 主要依据 `fetch` 子请求的耗时，而 Hyperdrive 走的是 TCP socket；探针每个请求还有一次发往本地机房的 `fetch`（trace），可能把判断拉向「留在本地」；流量规模较小。
4. **首次建连的额外开销来自 prepare，而不是与 Hyperdrive 建连**：`prepare: true` 时首次查询约 2–3 次往返、之后每次 1 次往返；`prepare: false` 时每次查询都是约 2 次往返。首次查询是 2 次还是 3 次往返在两轮测量之间不同（LAX 第 1 轮 320、第 2 轮 482），原因未查实（可能与 Hyperdrive 到源站的连接池状态有关）。

### 对设计的影响（建议）

- 保持 `createDb` 的 `prepare: true`（§2）：同一请求内的重复查询只需 1 次往返；改为 `false` 会让每次查询多一次往返。
- 请求内顺序执行的查询次数直接放大延迟（阶段一每次约 160–310 ms）。后续 change 应尽量合并查询（CTE、`returning`、一个事务内少次往返），避免在一个请求中串行多次读库；这一点在阶段二数据库离用户较远时同样适用。
- 不依赖 Smart Placement 把访问数据库的 Worker 移到数据库附近。阶段二若用户与数据库不在同一地区，当时建议评估显式放置，现已采用，见本节开头的「现行做法」。
<!-- template-only:end -->
