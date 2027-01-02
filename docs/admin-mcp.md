# 管理员 MCP

`admin-mcp` 插件提供 `/api/admin/mcp`。平台管理员用个人令牌读取后台数据，修改运行时设置和已有 AI 模型，或发起需要管理员确认的积分调整与退款审核。端点使用无会话的 Streamable HTTP，以 POST 接收 MCP 请求并返回 JSON。[启停与部署](plugins.md#内置插件)

## 创建令牌

1. 以目标环境的平台管理员身份登录，打开后台「API 令牌」(`/admin/api-tokens`)，选择「创建令牌」。
2. 填写能区分用途的名称，最多 100 字符。保留 `admin:read`。修改设置或模型、标记测试账号、审核作品，以及发起[需要管理员确认的操作](#需要管理员确认的操作)（积分调整、退款审核等）时附加 `admin:write`，预览也需要此权限。有效期默认 90 天，上限默认 365 天，部署可设置更短上限。
3. 将一次性显示的完整令牌存入个人钥匙串。列表显示令牌前缀和元数据，数据库仅保存令牌的 SHA-256 摘要。创建和吊销都会写入审计。

每位管理员管理自己的令牌。端点每次请求都核验令牌、有效期和所属用户当前的管理员角色与封禁状态。令牌只用于本环境的管理员 MCP。轮换时先在客户端验证新令牌，再吊销旧令牌。泄露时立即吊销。已吊销或已过期的令牌会在列表置灰保留 30 天，审计仍可关联其 ID。

## 命令行签发与轮换

首次部署成功后，可运行 `pnpm growth:provision --env production --only admin-token` 查看计划，核对后加 `--apply`。命令只签发名为 `growth-bot`、scope 为 `admin:read` 的令牌。引导管理员必须存在、角色为 `admin`、未封禁且邮箱已验证。签发与吊销各自在同一个事务内写入令牌变更及审计，审计包含 `via: 'cli'`，令牌值和哈希留在审计之外。

后台的 step-up 防止被盗的管理员会话签发令牌。命令行入口持有权限更强的目标数据库直连凭据，且仅能签发只读令牌，因此不需要会话 step-up。有效期默认 90 天，`--days` 可设为 `1..min(365, maxTokenDays)` 的整数，较低的部署上限同样约束默认期限。

计划与执行模式都先检查目标库和钥匙串条目是否可写。条目重复、读取失败或同名条目由手工创建而非 `account=growth` 时会阻塞。同一次运行选择两个环境时，若解析出的数据库主机与库名相同，则在连接前阻塞。单环境运行须自行核对输出的主机与库名。 [项目命名、连接凭据与钥匙串](runbooks/growth-provision.md#钥匙串与环境变量)

已有令牌有效且通过端点验证时可继续使用，距到期不足 14 天或指定 `--rotate` 时轮换。执行顺序如下。

1. 签发新令牌，用它调用目标端点 `ping` 并核对 `pong`。
2. 将新令牌写入钥匙串并读回核对。
3. 吊销引导管理员名下其余同名的 `growth-bot` 令牌。若钥匙串中被替换的有效令牌属于另一位管理员，也吊销该令牌，审计原因是 `replaced-in-keychain`。

`ping` 或钥匙串写入失败时，命令吊销新令牌，保留旧令牌。如果钥匙串已改动，命令写回原值。签发前已确认条目不存在时，回滚会删除本次新建的条目。恢复钥匙串失败时，命令会注明条目已改动，并提示原令牌前缀（原令牌存在时）。回滚吊销失败时，按输出中的新令牌前缀到后台 `/admin/api-tokens` 吊销。若只有最后一步的旧令牌吊销失败，新令牌已经可用，可重跑处理残留的同名令牌，或按提示在后台吊销被替换的令牌。

## 连接 Claude Code

在项目目录执行以下命令，将域名换成目标环境的地址。将 `ADMIN_MCP_TOKEN` 从钥匙串注入启动 Claude Code 的进程环境。下例中的单引号使客户端配置保留变量引用。真值只交给目标环境的 MCP 客户端。

```sh
claude mcp add --transport http --scope local admin-mcp https://app.example.com/api/admin/mcp \
  --header 'Authorization: Bearer ${ADMIN_MCP_TOKEN}'
```

在同一环境运行 `claude mcp list`，或在会话里打开 `/mcp`，确认 `admin-mcp` 已连接。调用 `settings.list` 验证只读权限。其他客户端同样选择 Streamable HTTP，将令牌放进 `Authorization: Bearer …` 请求头。[Claude Code MCP 文档](https://code.claude.com/docs/en/mcp)

| HTTP 状态 | 检查项 |
|---|---|
| `401` | 检查是否注入了目标环境的令牌。过期、吊销、管理员降级或封禁均返回此状态。 |
| `403` | 浏览器发送的 `Origin` 须与部署的 `APP_URL` 同源。CLI 可以省略此头。 |
| `404` | 检查当前地址及该部署是否启用插件。 |
| `405` | 使用 HTTP 传输。端点只接受 POST。 |
| `413` | 请求体上限为 256 KiB。 |
| `429` | 每令牌默认每分钟 120 次请求。等限流窗口重置后再试。 |

## 工具与权限

调用前用 `tools/list` 获取当前部署的输入 schema 和各参数的说明。下表中的 `?` 表示可选参数。分页工具支持 `offset` 和 `limit`，默认从 0 开始取 50 条，每页最多 50 条。日期筛选使用 UTC `YYYY-MM-DD`，包含两端。工具调用被拒时查看 MCP 结果中的错误码，例如 `INSUFFICIENT_SCOPE`。

| 工具 | Scope | 参数与用途 |
|---|---|---|
| `ping` | `admin:read` | `{}`。验证工具调用，返回 `pong`。 |
| `sites.list` | `admin:read` | `{}`。列出当前部署在 `template.config.ts` 中声明的业务站点，返回 `multiSite` 与 `sites`（每项含 `id`、`name`、可选 `names`、规范主域名 `host` 与完整域名列表 `hosts`）；单站部署返回 `multiSite: false`、`sites: []`。 |
| `settings.list` | `admin:read` | `{}`。列出登记的运行时设置及其值，密钥项显示设置状态。 |
| `settings.get` | `admin:read` | `{ key }`。读取设置值与定义，功能模型项在 `resolution` 中返回解析结果。密钥项用 `isSet` 表示是否已设置。`source` 为 `database`、`default` 或 `fallback`；`fallback` 表示已存值不符合当前定义，正在使用默认值。 |
| `features.models` | `admin:read` | `{}`。列出功能模型的种类、沿用顺序和解析结果。 |
| `models.list` | `admin:read` | `{ offset?, limit?, kind?, order? }`。查询后台模型目录及显示名 `displayName`（未设置时为 `null`）、启用状态、参数、定价和有序备用链 `fallbacks`（`[{ modelKey, paramMap? }]`，未配置时为 `[]`）。排序可用 `sort`、`sort_desc`、`key`、`key_desc`。需启用计费。 |
| `models.get` | `admin:read` | `{ key }`。读取单个模型（显示名、类型、服务商、启用状态、参数、定价与有序备用链），并为每个备用返回兼容性报告 `fallbackReports`：`[{ modelKey, errors, unsupportedValues, droppedFields, converted }]`。`errors` 为阻止保存的问题（提示词无法传递、张数或时长按标准单位无法对应、备用必填字段无来源也无默认值）；`unsupportedValues` 列出主模型哪些参数取值会让请求跳过该备用（`{ param, standard?, values, reason? }`）；`droppedFields` 为不传给备用的主模型专属参数；`converted` 为按标准媒体参数换算的字段。被引用模型后来改了 schema 时，问题也以 `errors` 返回而不报错。文本备用的报告为空。需启用计费。 |
| `users.search` | `admin:read` | `{ offset?, limit?, q?, emailDomain?, testAccount?, site? }`。`q` 按邮箱、姓名或 ID 模糊搜索；`emailDomain` 只返回邮箱域名等于它或是它子域的账号（不带 `@`，与注册时自动标记同一规范化规则，不匹配姓名和前缀相同的其他域名），按域名批量标记前用它翻完所有页并核对地址；`testAccount` 为 `true` 只返回测试账号，`false` 排除测试账号；多站部署可传 `site` 按已配置站点筛选并在响应中回显 `site`（单站或未知站点返回 `INVALID_TOOL_ARGUMENTS`），多站行附带 `site`。每行含 `testAccount`（是否标为测试账号）与 `countedInMetrics`（是否计入后台统计，测试账号与管理员为 `false`）。 |
| `users.get` | `admin:read` | `{ id }`。读取单个用户及其空间、登录方式，含 `testAccount` 与 `countedInMetrics`。 |
| `workspaces.list` | `admin:read` | `{ offset?, limit?, q?, status?, site? }`。按名称、slug、ID、状态（`active`、`deleted`）或站点筛选空间。多站部署传 `site` 时回显 `site`（单站或未知站点返回 `INVALID_TOOL_ARGUMENTS`），多站行附带 `site`。 |
| `orders.list` | `admin:read` | `{ offset?, limit?, workspaceId?, q?, status?, sort?, site? }`。查询后台的一次性购买订单，每行带付款人邮箱 `payerEmail` 与创建时间 `createdAt`，需启用计费。`q` 按付款人邮箱（包含）、订单号、平台订单号或空间编号搜索；`status` 为 `all`（默认）、`paid`、`pending`、`refunded`、`failed`；`sort` 为 `time_desc`（默认）、`time_asc`、`amount_desc`、`amount_asc`；多站部署可传 `site` 按空间所属站点筛选并回显 `site`（单站或未知站点返回 `INVALID_TOOL_ARGUMENTS`），多站行附带 `site`。 |
| `credits.ledger` | `admin:read` | `{ offset?, limit?, workspaceId }`。读取指定空间的积分流水，每条带所属批次的 `grantId`（无批次时为 null）和 `purpose`（应用在预扣积分时写入的用途标识，如 `report-full`；没写时为 null，模板自带功能不写），需启用积分。 |
| `credits.grants` | `admin:read` | `{ offset?, limit?, workspaceId, status? }`。读取指定空间的积分批次（来源、总额、剩余、状态、过期时间），`status` 可选 `active`/`expired`/`revoked`；`credits.adjust` 收回时的 `grantId` 取自这里。需启用积分。 |
| `audit.list` | `admin:read` | `{ offset?, limit?, actor?, workspaceId?, action?, from?, to?, site? }`。查询审计日志。只对 `log.meta` 脱敏，项目在行上附加的字段（如多站点的 `site`）原样返回；多站部署可传 `site` 按归属站点筛选并回显 `site`（单站或未知站点返回 `INVALID_TOOL_ARGUMENTS`）。 |
| `metrics.summary` | `admin:read` | `{ from?, to?, site? }`。读取后台业务指标汇总，默认最近七个完整 UTC 日；多站部署可传 `site` 读取单站汇总并回显 `site`（单站或未知站点返回 `INVALID_TOOL_ARGUMENTS`）。不含测试账号与管理员（第 4 版口径，见[后台统计口径](analytics.md#9-后台统计口径)）；付费空间与每月订阅收入是每日快照，不回算；`paidConversion` 用最后一天的付费空间数除以同一次快照记下的空间数，没有快照时为 `null`。 |
| `metrics.dashboard` | `admin:read` | `{ range?, site? }`。读取与后台概况同一份数据：`range` 为 7、30（默认）或 90 天（90 天按周合并）；多站部署可传 `site` 读取指定站点汇总，并在响应中回显 `site` 及 `unassignedHistory`（同区间是否存在非零未归属历史行），单站或未知站点返回 `INVALID_TOOL_ARGUMENTS`。返回 5 个关键数字（本期、上期、较上期变化与走势；收入按币种分别给出 `delta` 与 `spark`，含只发生退款的币种）、按天或按周的序列、注册到付款漏斗、最近 4 个已过完第 1 周的注册周的留存、数据截止时间 `dataThrough` 与首个汇总日 `firstMetricDay`。较上期 `delta`：上期为 0 时一律为 `null`；新注册、收入、付款人数、积分用掉、付费转化都要求两段里首个用户注册以来的每一天都有汇总行，本期或上期缺汇总日、或有任一天不是第 4 版或没按现在的不计入名单算过时为 `null`（名单刚变、下一轮汇总前为 `null`；重算只到近 90 天，所以升级后、或标记一个更早注册的账号后约 90 天内 90 天区间没有这几项的较上期）；付费转化另要求两段在同一次漏斗刷新里、按现在的名单核实；付款人数本身从付款记录去重现算，涨跌按同一完整性条件。漏斗没在整段区间按同一次刷新、现在的名单核实（分子分母同一快照）时 `funnel.activated`、`funnel.paid` 与 `paidConversion` 为 `null`（不是 0），`paidConversion.spark` 的每一点按同样条件可为 `null`，调用方按缺值显示；序列每段另有按原付款类型拆开的 `refundsOneTime`、`refundsSubscription`，以及覆盖天数 `days` 和 `partial`：90 天按周时区间首尾不满 7 天的周、首个有汇总数据（`firstMetricDay`）从周中开始的那周为 `true`，后者 `days` 从 `firstMetricDay` 算起（数值只含这几天，画图时应与整周区分，不当成下跌），按天时恒为 `false`。全部数字不含测试账号与管理员（第 4 版口径，见[后台统计口径](analytics.md#9-后台统计口径)）；账号被标记或管理员身份变化后，下一轮每日汇总补完近 90 天，尚未重算的旧行仍返回旧值，90 天以前的行不重算；内容已清理的天如果必须重算，生成次数、超额、漏斗激活与留存补不回来。金额按币种分开、不换算，不含邮箱或用户编号。付款人按空间现任所有者归属：空间转让后，转让前的付款按新所有者统计。 |
| `metrics.dashboard_by_site` | `admin:read` | `{ range? }`。在单个可重复读只读事务中一次读取部署合计概况（`deploymentDashboard`，未就绪时为 `null`）、顶层共同汇总截止时刻（`dataThrough`，未就绪时为 `null`）、全部已配置站点的分站概况与分站待处理（`sites[]`，每项含 `id`、`name`、`names?`、`host`、`hosts`、`dataThrough`、`dashboard`、`pending`）、去重后的部署级待处理（`deploymentPending`；单站部署包含全部启用的待处理项，多站部署含全署共用项及缺省未声明 `scope` 的插件项）、多站未归属待处理（`unassignedPending`，覆盖全部 `scope: "site"` 项的未归属计数，契约在类型上要求按站项提供 `countUnassigned` 以保证各站 + 未归属 = 全量；单站为空数组）、`unassignedHistory`（含流量、存量、旧快照与未归属周留存检测）、`laggingSites` 与 `partialCoverage`，返回带 `siteScopeVersion: 1` 与 `multiSite` 标记。共同截止日（`to`）在「有过汇总行」的范围（部署 + 非空已配置分站）间取真正都有行的最大日期（≤ 昨天）；从未有行的空站列入 `laggingSites` 且不拖垮其余范围的共同日；凡 `dataThrough` 为 `null` 的范围（空站、非空范围间不存在任何共同日，或单站尚无汇总行）其 `dashboard` / `deploymentDashboard` 载荷整体返回 `null`（保留站点 `id`、`dataThrough: null`、`laggingSites`、`partialCoverage`），绝不以 0 代替未知总数；同时核对共同日漏斗水位 `funnelThrough` 一致，与共同水位不一致的范围其漏斗激活/付费与付费转化给 `null` 而不沿用更晚的漏斗。`range` 为 7、30（默认）或 90 天。 |
| `ops.pending` | `admin:read` | `{ site? }`。现取待处理数量：退款待审（启用计费时）及启用插件提供的项（作品待审核、投诉待处理、待本人确认）。省略 `site` 时返回 `{ items }`（全量）；多站部署传 `site` 时按站点拆分并返回 `{ site, items, deploymentItems }`（`items` 仅含该站的 `scope: "site"` 项，`deploymentItems` 为部署共用项，如待本人确认），单站或未知站点返回 `INVALID_TOOL_ARGUMENTS`。每项含 `id`、`label`、`to`、`count`，有筛选的项另带 `search`（如退款待审为 `{ offset: 0, status: "pending" }`），跳转时把 `search` 作为 `to` 的地址参数一起带上，只用 `to` 会丢失筛选；没有筛选的项不带 `search`。读取失败的项 `count` 为 `null`。 |
| `confirmations.get` | `admin:read` | `{ id }`。查询需要管理员确认的操作的状态（`pending`、`done`、`failed`、`rejected`、`expired`）、摘要与结果。只能查询同一管理员的令牌发起的记录，不返回执行参数与密钥。 |
| `settings.set` | `admin:write` | `{ key, value, dryRun? }`。校验并保存登记的设置，返回新旧值。密钥值在结果中脱敏。`ai.mediaProviders`（媒体服务商启用列表，`null` 沿用模板配置）另拒绝未登记的服务商 ID，错误信息指出该 ID。[启用列表](06-ai.md#启用列表运行时设置-aimediaproviders)。**改动密钥类设置时返回 `needs_owner_confirm`，经管理员确认后才写入。** |
| `users.set_test_account` | `admin:write` | `{ userIds, testAccount, dryRun? }`。把 1–100 个账号标为测试账号（`testAccount: true`）或取消标记。只影响后台统计与服务端统计事件，不影响登录、积分、付款和权限，可随时撤回，所以直接执行、不需要管理员确认。返回每个账号的新旧值；任一 ID 不存在时整批不写，错误信息列出这些 ID。已注销账号照常可标，ID 不分大小写。按域名标记时先用 `users.search { emailDomain }` 翻完所有页并核对地址，预览只显示新旧标记，不能发现名单选错。每个账号写一条 `user.test_account.set` 操作记录。 |
| `models.update` | `admin:write` | `{ key, displayName?, enabled?, paramsSchema?, pricing?, fallbacks?, dryRun? }`。修改已有模型，至少提供一个可修改字段。显示名去掉首尾空白后最多 60 个字符，传空字符串或 `null` 清除，省略则保留现值。参数 schema 和定价分别传入完整 JSON 对象，结果包含各字段的新旧值。`fallbacks` 整体替换备用链（传 `[]` 清除）：至多 2 个已登记模型，与主模型同类型、服务商与主模型及彼此不同；媒体参数按字段的 `x-standard` 标注经标准媒体参数换算（画面比例、时长秒数、张数等），其余参数可用 `paramMap` 改名为备用字段（如 `{ "image_size": "size" }`），标准对应优先于 `paramMap`；主文本模型支持工具调用时备用也须支持。校验与后台模型编辑页共用，只有兼容性报告有 `errors` 时才返回 `MODEL_FALLBACK_INVALID` 并指出模型与字段；取值无法表达与专属字段只作提示。校验了备用链时（改 `fallbacks`、`paramsSchema` 或 `pricing`，含 `dryRun`）结果带 `fallbackReports`，结构同 `models.get`；改 `paramsSchema` 或定价时现有备用链按新配置重新校验。**定价改变时返回 `needs_owner_confirm`，经管理员确认后才写入**。只改显示名、启停、参数或备用链时直接写入（备用不改变用户价格）。需启用计费。 |
| `credits.adjust` | `admin:write` | `{ workspace, kind, amount?, expiresAt?, grantId?, reason, site?, dryRun? }`。为空间增加积分（`kind: "grant"`，需 `amount`，`expiresAt` 为可选 ISO 时间）或收回一个有效批次的剩余积分（`kind: "revoke"`，需 `grantId`）。`workspace` 为空间 ID 或 slug。多站部署可传 `site`，发起预览/待确认以及确认执行（先持积分空间锁再以 `organization FOR SHARE` 复检的事务内）均复检空间归属该站：不匹配返回 `WORKSPACE_NOT_FOUND`（错误响应不回显 `site`），单站或未知站点返回 `INVALID_TOOL_ARGUMENTS`；仅成功响应（预览、`needs_owner_confirm` 与确认完成结果）回显 `site`。始终经管理员确认后执行。需启用积分。 |
| `refunds.review` | `admin:write` | `{ requestId, decision, approvedAmount?, reviewNote?, dryRun? }`。审核待处理的退款申请：`approve`（`approvedAmount` 缺省为剩余可退金额，最小货币单位）或 `reject`（需 `reviewNote`，会通知用户）。通过与驳回都经管理员确认后执行。需启用计费。 |
| `media.task` | `admin:read` | `{ workspaceId, taskId }`。读取一个图片或视频任务的状态、主模型 `modelKey`、当前服务商与模型，以及服务商尝试记录 `providerAttempts`（每次尝试的服务商、模型、作业 ID、失败分类 `failure.kind` 与错误码、时间）和受理时跳过的候选 `skippedCandidates`（每项含 `failure`、说明 `reason`，以及 `param_unsupported` 涉及的标准参数名 `params`，不含取值；旧任务的 `units_mismatch` 已并入 `param_unsupported`），用于查看备用模型切换。不返回参数、提示词与产出。需启用 media 插件。 |
| `studio.works.list` | `admin:read` | `{ tab?, site?, page?, cursor? }`。读取 Studio 审核队列，含作品提示词、作者空间、审核状态和举报原因计数。`tab` 支持 `pending`（默认）、`reported`、`hidden`、`removed`。`site` 缺省时查看所有站点；多站部署可传已配置站点 ID 筛选并在成功响应中回显 `site`（单站部署传任意 `site` 或多站传未知站点一律返回 `INVALID_TOOL_ARGUMENTS`）。`page` 从 1 开始，每页 50 条，也可保持同一 `tab` 与 `site` 并传入上次返回的 `nextCursor`。`page` 与 `cursor` 只能选一个。需启用 Studio。 |
| `studio.works.moderate` | `admin:write` | `{ workId, action, reason?, dryRun? }`。按作品 UUID 执行 `approve`（通过）、`remove`（下架）、`restore`（恢复）、`feature`（精选）或 `unfeature`（取消精选）。`remove` 必传 `reason`，去掉首尾空白后须为 1–200 字符。`dryRun: true` 返回拟变更及审核后的版本。正式操作直接执行，采用后台相同的审核规则。需启用 Studio。 |

写工具可处理设置、模型、测试账号标记、积分调整、退款审核及 Studio 作品审核。除测试账号标记外，用户、空间、订单、积分流水、审计和指标工具提供只读访问。不提供封禁或删除用户、模拟登录、创建管理员令牌，以及退款审核以外的支付平台写操作。

### 预览、写入与读回

1. 先通过 `settings.get` 或 `models.list` 读取现值并核对目标环境。[设置定义与项目扩展](02-project-structure.md#运行时设置定义) · [模型参数和定价](06-ai.md#2-模型注册表)
2. 调用写工具并显式传入 `dryRun: true`。例如用 `settings.set` 预览 `{"key":"ai.model.article-summary","value":"model-key","dryRun":true}`，将键和值换成已登记功能和当前环境中的模型键。预览执行校验，返回新旧值并写审计，业务数据与缓存不变。
3. 核对预览符合预期后，用相同参数和 `dryRun: false` 写入。保存后刷新相关缓存，再用对应的读工具确认结果。遇到 `CACHE_INVALIDATION_FAILED` 时，业务写入已提交。调用中断或缓存刷新失败时，先读回再决定后续操作。

## 需要管理员确认的操作

令牌只能证明调用者持有凭据，不能证明「此刻是管理员本人同意」。因此下列写入不会在 MCP 调用时执行，而是由令牌所属管理员在后台重新验证身份后确认（openspec `add-admin-step-up`）：

- `settings.set` 写入密钥类设置（`settings.list` 中 `secret: true` 的项，值与现值相同时不算改动）；
- `models.update` 改变定价；
- `credits.adjust` 与 `refunds.review` 的全部正式调用。

`dryRun: true` 照常只预览，不创建确认记录。只读令牌调用这些工具仍返回 `INSUFFICIENT_SCOPE`。

### 返回格式

正式调用返回普通结果（不是错误）：

```json
{
  "status": "needs_owner_confirm",
  "confirmationId": "0193…",
  "confirmUrl": "https://app.example.com/admin/confirm/0193…",
  "expiresAt": "2026-11-25T08:30:00.000Z",
  "summary": "Grant 100 credits to workspace Acme (0193…). Reason: …",
  "message": "This action requires an administrator to confirm it in the admin console before it runs. …"
}
```

- 记录 30 分钟内有效。创建时已把 AI 传入的标识（空间 slug、模型键等）解析为内部 ID，并保存目标现值快照；确认时只执行保存的内容，不再解析原始输入。
- 每个令牌同时最多 20 条待确认记录，超出返回 `CONFIRMATION_LIMIT_REACHED`。
- 密钥参数加密保存，确认页只显示是否设置与末 4 位；记录执行、失败、被拒绝或过期后即无法再解出。
- 工具参数中不存在任何「已确认」字段，附加 `confirmed` 等未声明的参数返回 `INVALID_TOOL_ARGUMENTS`。

### 给 agent 的处理建议

1. 收到 `needs_owner_confirm` 时，把 `summary` 与 `confirmUrl` 原样交给令牌所属管理员，说明需要其用该管理员账号登录后打开链接确认（非管理员账号打开只会看到 404，其他管理员只能查看与拒绝）；**在确认前不要把操作视为已完成**，也不要重复调用（每次调用都会新建一条记录）。
2. 管理员处理后，用 `confirmations.get` 查询：
   - `done`：已执行，`result` 给出执行结果（如 `adjustmentId`、退款申请 ID 与状态、设置或模型的新旧值）。退款通过后的支付平台处理沿用现有退款流程，最终状态以后台退款页为准。
   - `failed`：未执行，`result.code` 说明原因：`TOKEN_REVOKED`（发起令牌已吊销、过期或所属管理员已失效）、`STALE_TARGET`（确认前目标已变化：设置或模型被他人修改、退款申请状态变化、`credits.adjust` 收回的批次剩余变化）、`SECRET_UNAVAILABLE`（密钥参数已不可解）或业务校验错误码。按需读取现值后重新发起。
   - `rejected`：管理员拒绝，不要自动重试。
   - `expired`：30 分钟内无人处理，如仍需要则重新发起。
   - `pending`：仍在等待，不要轮询过频。

### 后台确认

确认链接 `confirmUrl` 打开后台确认页 `/admin/confirm/<id>`：展示操作内容（目标、当前值与执行后）、发起令牌名称与前缀、发起时间与剩余有效期。
设置、模型与退款按发起时的快照校验，确认前目标被改动即不执行（`STALE_TARGET`）。积分调整是增量（且有幂等 `adjustmentId`），不因余额变化阻断：确认页按打开时的实时余额显示「积分余额 当前 → 执行后」，并注明发起时余额；收回批次仍要求该批次剩余未变。
后台「运营」分组的「待确认」(`/admin/confirmations`) 按待确认 / 历史两栏列出全部记录，导航项上显示待确认数量。
只有发起令牌所属的管理员能确认执行，且确认前需要完成后台重新验证（step-up）；其他管理员可以查看与拒绝。确认与拒绝都用带条件的状态更新，并发点击只会生效一次；确认时在同一事务内重新检查发起令牌与目标快照。纯数据库操作（积分、设置、模型）与确认在同一事务提交；退款审核在退款决策事务内完成确认，提交后再调用支付平台。

过期在读取时惰性处理，残留记录由现有的每日清理（UTC 03:00）置为过期，并删除 30 天前结束的记录，不新增定时任务。

### 查看审计

在后台「审计日志」(`/admin/audit`) 按操作人和动作筛选。读工具、预览及被拒的工具调用使用 `admin.mcp.call`。设置写入使用 `setting.updated`，模型写入使用 `ai.model_updated`、`ai.model_enabled` 或 `ai.model_disabled`。展开「查看详情」核对令牌所属管理员、`via: "mcp"`、`tokenId`、工具名、脱敏参数摘要及结果。写入记录还包含与后台一致的变更前后值，模型参数 schema 以哈希摘要记录。

Studio 审核成功写入对应的 `studio.work.approve`、`studio.work.remove`、`studio.work.restore`、`studio.work.feature` 或 `studio.work.unfeature` 审计。用作品 ID 查询目标，详情中的 `via: "mcp"` 和 `tokenId` 标明调用来源。

需要确认的操作另有：

- `admin.confirmation.requested`：MCP 调用创建待确认记录时写入，操作人为令牌所属管理员，`targetId` 为确认记录 ID，meta 含调用信息与摘要。
- `admin.confirmation.confirmed` / `admin.confirmation.failed` / `admin.confirmation.rejected`：确认执行、执行失败与拒绝，操作人为处理的管理员。
- 业务审计（如 `credits.adjust`、`setting.updated`、`ai.model_updated`、`billing.refund_rejected`）的 meta 合并 `via: "mcp"`、`tokenId`、`tool`、`confirmationId`、`confirmedBy` 与 `stepUpMethod`（确认人当时的重新验证方式）。按确认记录 ID 搜索 `targetId` 或 meta 即可串起发起、确认与执行。
