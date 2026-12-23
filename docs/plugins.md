# 插件开发与部署

插件是 `plugins/<id>` 下的 pnpm workspace 包，包名为 `@saas/plugin-<id>`。模板和衍生项目保留插件源码。构建按 `template.config.ts` 的 `plugins` 配置选择要挂载的路由、入口、Paraglide 文案和 Tailwind 扫描目录。

## 目录与清单

```text
plugins/<id>/
  package.json          # 插件自己使用的依赖
  plugin.ts             # definePlugin 的默认导出
  routes/               # TanStack 文件路由
  src/web/              # 页面组件、Server Functions 和 Web 入口
  src/worker/           # Cloudflare Web Worker 入口及其代码
  src/jobs/             # Cloudflare jobs 入口及其代码
  src/node/             # Node Web 和 jobs 入口
  messages/<locale>/    # 每个语言下按功能拆分的 JSON
  messages-admin/{en,zh}/  # 后台页面的文案（后台单独的中英文工程）
  test/                 # 插件测试
```

除包与清单外，按需要创建目录。清单保持静态，入口路径和插件依赖可直接填写，也可引用同文件的常量。配置 schema 可以导入，运行时代码放在入口模块。清单的路径均相对于插件目录。[清单类型与校验](../packages/config/src/plugins.ts)

| 字段 | 用法 |
|---|---|
| `id` | 小写短横线标识，与目录名、包名后缀和配置键一致。 |
| `targets` | 支持的目标列表，使用 `cloudflare` 或 `node`。双目标插件声明两者。 |
| `requires` | `plugins` 列出直接依赖的插件 id。`features` 列出需要开启的模板开关，如 `billing`、`credits`。 |
| `routes` | `dir` 指定文件路由目录。`mount: ''` 挂到根，非空前缀省略首尾斜杠。例如挂到根时，`routes/app/$slug/example.tsx` 使用 `/app/$slug/example`。 |
| `entries` | 按扩展点填写 `web`、`worker`、`workerExports`、`jobs`、`webNode`、`jobsNode` 的文件路径。 |
| `bindings` | 用 `web`、`jobs` 分别声明绑定。`kind` 支持 `ai`、`durable_object`、`hyperdrive`、`kv`、`queue`、`r2`、`rate_limit`、`service`、`workflow`。每项填写 `name` 和 `kind`，Durable Object 与 Workflow 还要填导出的 `className`。可降级的绑定可设 `optional: true`。 |
| `secrets` | 声明所需的密钥名称。实际值按环境配置。 |
| `messages` | 文案目录，例如 `messages`。目录内使用 `<locale>/<feature>.json`。 |
| `adminMessages` | 后台文案目录，取值固定为 `'messages-admin'`（清单校验，其他值报错；有该目录却没声明时 `pnpm check` 报错）。目录内固定 `en/`、`zh/` 两种语言，与站点开放的语言无关。插件后台页面（`routes/admin/**` 及其引用的模块）从 `@web/paraglide-admin/messages.js` 导入，不用站点文案；`adminNav`、`adminSections`、`adminPending` 的 `label` 写不带参数的后台文案键（字符串，类型检查核对键存在且无参数），由服务端按后台语言取字；`web.ts` 会进公开页的脚本，不导入后台文案（`check-admin-copy` 报错）。 |
| `config` | 校验 `plugins.<id>` 的 Zod schema。省略时启用值填 `{}`。 |

## 扩展点

入口默认导出约定的注册对象。Cloudflare `jobs` 入口可额外具名导出 Workflow 类，由 jobs Worker 导出。Web Worker 要导出的类（Durable Object 等）写在 `workerExports` 入口，不写在 `worker` 入口：Web Worker 入口启动时只 `export *` 各插件的 `workerExports`（生成文件 `plugins.worker-exports.gen.ts`），`worker` 入口与插件注册表（`plugins.worker.gen.ts`）到首个动态请求才加载，预渲染静态页命中时不为它们付启动成本。`workerExports` 只导出具名类（`export class X` 或 `export { X } from '…'`，不用 `export default`：生成文件的 `export *` 不转发默认导出）。构建后 `pnpm check:worker-budget` 核对默认构建的产物入口：wrangler 配置各环境（顶层与 `env.*`）里没有 `script_name` 的 Durable Object 与 Workflow 绑定，web 与 jobs 入口都要具名导出它的类，入口的具名导出也只能是这些类；带 `script_name` 的跨 Worker 绑定由别的 Worker 导出，不查。它只比对默认构建的那一份产物入口；某个环境在 wrangler 里单独配了 `main`（独立入口）时，那个入口漏导出类本检查看不出，要到构建该环境时由 wrangler 报错中断，这样配置的站要自己对该环境的产物核对。类模块会在每个新实例启动时求值，只导入类本身需要的代码。

`worker` 入口的登记副作用（删号步骤、注册表等）写在默认导出的 `setup()` 里，不写在模块顶层：模块求值时抛错会被运行时记住，同一隔离环境内再次导入仍然失败，只能等新实例或修复后重新发布；`setup()` 由生成的 `setupWorkerPlugins()` 在本隔离环境里成功执行一次，抛错时下一次重试。`setup()` 只能是同步函数（类型为 `WorkerPluginSetup`，`async setup()` 类型检查不通过，运行时返回 Promise 也按失败处理），且只做按编号覆盖的登记，写到一半抛错后重试不会留下重复：删号步骤用 `registerDeletionStep(kind, '<插件 id>:<名字>', step)`，同一编号再次登记原位覆盖；`setXxx(...)` 这类单值赋值本身可重复。会失败的校验放在登记之前。不同插件之间的同名冲突照常报错（例如 agents 工具名重复）。首个动态请求会先完成这一步；Durable Object 与 Workflow 的实例不经 Web Worker 的 fetch 入口，用到这些登记前先 `await workerSetup()`（`@saas/platform/cloudflare/worker-setup`，agents 的 `AgentConversation.onChatMessage` 即如此），它与首个动态请求共用同一份初始化，只缓存成功结果。

| 入口 | 扩展点 |
|---|---|
| `web` | `appNav` 增加应用区导航（侧栏与顶栏布局共用），同 id 依模板、插件、项目的次序覆盖。`adminNav` 向后台栏目追加页内标签（`section` 只收核心栏目与已登记的插件栏目，写错或写旧分组名时类型检查报错，`pnpm check` 的插件检查报出对应新栏目），栏目内按 `order` 排序，详情页地址不在列表地址之下时用 `matches` 登记路径前缀；`adminSections` 声明插件自己的栏目（`id`、`label`、侧栏位置 `order`），id 先在 web.ts 里用 `declare module '@web/features/plugins/contract.ts' { interface AdminPluginSections { <id>: true } }` 登记，不能与核心栏目或其他插件的栏目同名；栏目里没有标签时不显示。`matches` 与核心后台页面、其他标签的地址或 matches 相同时，`pnpm check` 的插件检查报出是哪个插件的哪条 matches 与谁冲突（运行时该条不生效）。可选 `count` 在后台布局加载时读取，大于 0 时在标签旁显示数量，栏目显示其下各标签数量之和（读取失败不显示）；`count` 要读的模块经 `import()` 加载。`adminPending` 向后台概况「待处理」加项（`id`、`label`、`to`、可选 `visible`、`scope`；`order` 定位置：退款待审 10、投诉待处理 20、作品待审核 30、待本人确认 40），`count(db)` 只在服务端调用，用 `createServerOnlyFn` 包裹并按需 `import()`；缺省 `scope` 为 `'deployment'`（全署共用），声明 `scope: 'site'` 时须同时提供 `countUnassigned(db, knownSites)` 以确保多站批量概况中各站与未归属合计对平。`toolRenderers` 注册对话工具卡片，项目可覆盖。`sitemaps` 声明插件提供的站点地图根路径，由 `robots.txt` 输出完整网址。具名导出 `adminMcpTools` 注册管理员工具。 |
| `worker` | 可选同步 `setup()` 放按编号覆盖的登记副作用（见上文，不写在模块顶层）。`fetch(request, env, ctx)` 在网关与 TanStack Start 之前运行。返回 `Response` 即结束，返回 `undefined` 继续请求链。它晚于预渲染静态资源与环境校验，静态页命中时不会调用（模块也不会加载）；必须早于静态页生效的项目规则写在[项目闸门](02-project-structure.md#项目自有扩展文件)。 |
| `workerExports` | Web Worker 入口原样导出的具名类（Durable Object、Workflow 类，wrangler 按 `className` 绑定），每个新实例启动时求值；只具名导出类，不用 `export default`。 |
| `jobs` | `queues` 按基础队列名注册处理器，Cloudflare 同时匹配 `-production` 与（带预发时）`-staging` 后缀。`crons` 使用已有 `heartbeat`、`ten-minute`、`daily` 分组，每个任务必须声明 `safety`：会删除、销毁积分、外部写或群发时写明每轮上限、顺序与时间防护并登记到 [批量任务登记表](bulk-jobs.md)，否则写 `{ kind: 'none', reason }`。`holdSweepers` 按预扣来源注册清理器。 |
| `webNode` | Node Web 的 `fetch(request)`，采用同样的请求链约定。 |
| `jobsNode` | 共用 jobs 的队列、Cron 与清理器。`registerWorkflows` 装配 Node 持久任务，可以返回内部 HTTP 路由与停机时停止接收的回调。 |

插件可在 `web` 入口具名导出 `agentTools` 数组或返回数组的同步函数，使用 `@saas/ai` 的 `defineAgentTool` 定义工具。工具依赖服务端模块时，用 `createServerOnlyFn(() => tools)` 导出同步函数，将工具实现模块仅引用在函数体内。启用 `agents` 后，Cloudflare Worker 加载插件注册表时（首个动态请求，或对话实例首轮对话前）汇总工具，名称须与所有已启用插件和项目工具中的名称互不重复。有副作用的工具须声明 `needsApproval`，用 `ctx.idempotencyKey` 在业务写入边界去重，并在重放时返回已有结果。工具在对话实例（Durable Object）中执行，不在 web 请求运行时内：数据库用 `ctx.db`，Worker 绑定与变量、插件提供的 AI 任务工作流和限流器取自 `ctx.services`（类型 `AgentToolServices`，见 Web 契约）。提交长任务的工具立即返回 `@saas/ai` 的 `pendingTaskOutput(taskId)`；对话实例按 taskId 轮询 `ai_task`，终态时把该工具调用的输出改写为结果，不自动续轮。

后台栏目（侧栏位置 `order`）：概况 10、用户 20、订单与退款 30、作品审核（studio）40、模型 50、设置 60、操作记录 70、开发者 80。核心栏目 id 为 `users`、`orders`、`models`、`settings`、`audit`、`developer`；0.x 的 `group` 字段已删除（类型检查报错），按下表改成 `section`：

| 旧分组 `group` | 新栏目 `section` |
|---|---|
| `people`（用户与空间） | `users` |
| `billing`（计费） | `orders`；套餐可用模型类页面放 `models`，Webhook 类放 `developer` |
| `ai` | `models` |
| `operations`（运营） | 面向开发与对接的（API 令牌、待本人确认、Webhook）放 `developer`，记录类放 `audit`；也可用 `adminSections` 自建栏目 |

接口定义见 [Web](../apps/web/src/features/plugins/contract.ts)、[Cloudflare Web Worker](../apps/web/src/server/cloudflare/plugins.ts)、[Node Web](../apps/web/src/node/plugins.ts)、[jobs](../apps/jobs/src/plugins/contract.ts) 与 [Node jobs](../apps/jobs/src/node/plugins.ts)。

插件可在 `web` 入口直接具名导出 `adminMcpTools = createServerOnlyFn(() => ({ 'example.tool': exampleTool }))`。对象键是 MCP 工具名，必须使用以插件 ID 和 `.` 开头的字符串字面量，且全局唯一。用 `@web/features/admin/mcp-tool.ts` 的 `definePluginAdminMcpTool` 定义工具，只在回调内引用工具实现。生成器按部署目标汇总启用插件的工具，`admin-mcp` 启用时才会注册。写工具使用 `adminAction` 指定已登记的后台动作，支持 `dryRun` 的业务实现只预览，缓存等副作用通过 `ctx.afterCommit` 在提交后运行。敏感操作须同时实现 `confirm` 与 `execute`，由同一注册表提供确认后的执行器。[Studio 工具示例](../plugins/studio/src/web/admin-mcp-tools.ts) · [管理员 MCP](./admin-mcp.md)

## 依赖边界

- 核心的运行时代码与脚本经 `*.gen.ts` 接入插件。`apps/web/test`、`apps/jobs/test`、`apps/web/e2e` 可用包名或相对路径直接导入插件做集成验证。依赖插件的用例须检查 `template.config.ts` 的 `plugins`，并在插件未启用时跳过。
- 插件通过 `requires.plugins` 声明其他插件，通过各共享包的公开入口复用能力。Cloudflare 专用导入，如 `cloudflare:workers` 与 `agents`，限于插件的 Cloudflare `worker` 或 `jobs` 入口代码。浏览器端的连接 hook `agents/react` 与 `@cloudflare/ai-chat/react` 例外，可在插件页面中使用。
- 共享包中只供某个插件使用的实现不得被核心运行时代码引用，否则停用该插件后仍会进入产物。媒体服务商的注册表与适配器只供 media 插件与 jobs 使用，核心用 `@saas/ai` 的轻量服务商目录；`pnpm check:deps` 中的 `scripts/check-media-imports.mjs` 静态检查这条边界，生成器自检（`pnpm test:create-project:verify`）再扫描停用插件后的产物。
- `@web/*` 指向 `apps/web/src/*`。插件路由、`src/web`、清单声明的 `web`、`worker`、`webNode` 入口及其导入链可由 Web 构建解析该别名。`jobs`、`jobsNode` 入口及其导入链和未归属 Web 入口的共享代码禁止使用该别名。类型导入遵守同样规则。

## 启用、停用与部署

1. 在 `template.config.ts` 的 `plugins` 中加入插件 id 与配置，例如 `plugins: { example: {} }`。同时启用其 `requires` 声明的插件和模板开关。
2. Cloudflare 部署时，按清单在对应的 `apps/web/wrangler.jsonc` 或 `apps/jobs/wrangler.jsonc` 顶层、`env.staging`、`env.production` 分别补齐所需绑定。绑定名与种类须一致，环境资源名与 ID 按各自部署填写。跨 Worker 的 Durable Object 或 Workflow 绑定指向实际导出类的 Worker。配置所需密钥后重新构建并部署。Node 使用插件自己的 Node 入口校验运行时配置。

   运行时，web 不把插件绑定并入全站环境校验：某个启用插件的必需绑定缺失或形状不对时，只有该插件的入口返回 503（如 admin-mcp 的 `/api/admin/mcp`、agents 的 `/agents/*`；media 经 `ai.workflow` 能力报告不可用），公开页面和其他插件照常，`/api/health` 的 `plugins` 字段列出各插件状态，日志记 `plugin.bindings_invalid`（只含插件 id 与绑定名）。漏配由部署前的 `pnpm check`（`scripts/check-plugins.mjs`）按环境拦截。新插件的入口须用 `pluginUnavailable(runtime, '<id>')` 自行检查，不要依赖全站校验。
3. 停用时，删除 `plugins` 中的键，调整依赖该插件的开关和其他插件，移除专属的 Wrangler 绑定并保留仍在使用的共享绑定。重新构建与部署后，插件路由返回 404，构建产物移除该插件的入口和文案。

Cloudflare 使用声明了 `cloudflare` 的插件。`pnpm build:node` 只打包启用且支持 `node` 的插件，并提示已排除的仅 Cloudflare 插件。使用生成器创建 selfhost 项目时，只能选择支持 `node` 的插件。启停和目标筛选在构建时生效。数据库表与迁移统一由 `packages/db` 管理。

只部署 Cloudflare 的项目可以删除 Node 入口。删除 `apps/web/src/node/plugins.ts` 或 `apps/jobs/src/node/plugins.ts` 后，插件生成器不再写出该侧的 `*.node.gen.*`，并移除之前生成的旧文件。两目标共用的契约不引用 Node 配置类型。

## 内置插件

| 插件 | 部署目标 | 功能与依赖 |
|---|---|---|
| `media` | Cloudflare、Node | 图片和视频任务，依赖 `billing` 与 `credits`。[媒体任务](./06-ai.md#4-图片--视频异步任务) |
| `studio` | Cloudflare、Node | 图片和视频创作、作品库、公开画廊、举报与后台审核。依赖 `media`、`billing` 与 `credits`。模板默认启用。[Studio 创作站](./06-ai.md#9-studio-创作站) |
| `agents` | Cloudflare | 持久对话、多步工具和人工确认，依赖 `billing` 与 `credits`。web 提供 `AGENT_CONVERSATION` SQLite Durable Object，jobs 复用现有清理 Cron 处理 PG 预扣。[Agent 对话](./06-ai.md#8-agent-对话pluginsagents) |
| `admin-mcp` | Cloudflare、Node | 平台管理员个人令牌、MCP 后台数据读取及设置与模型更新。模板默认启用。[管理员 MCP](./admin-mcp.md) |

生成 Cloudflare 项目时可用 `--plugins agents` 选择 Agent。web 的 `AGENT_CONVERSATION` 绑定指向同一 Worker 内的 `AgentConversation`，并用 `agents-v1` SQLite 类迁移。jobs 沿用先部署的顺序。`plugins.agents` 可配置 `maxSteps`、`maxTurnCredits`、`maxPersistedMessages`、`retentionDays` 与 `defaultAgent`。详见 [插件清单](../plugins/agents/plugin.ts) 与 [配置 schema](../plugins/agents/src/config.ts)。

Studio 的 Web 入口通过 `sitemaps` 将 `/sitemap-gallery.xml` 加入 `robots.txt`，通过 `adminMcpTools` 提供 `studio.works.list` 与 `studio.works.moderate`。Cloudflare 与 Node 共用作品和审核业务逻辑，分别接入各自的公开媒体请求链。[插件清单](../plugins/studio/plugin.ts) · [Web 入口](../plugins/studio/src/web/web.ts)

`admin-mcp` 使用 `packages/db` 的 `admin_api_token` 表，启用时应用数据库迁移。Cloudflare web 各环境需配置 `RL_ADMIN_MCP` 限流绑定，默认每分钟 120 次，额度按各环境的绑定配置。Node 用 `plugins['admin-mcp'].rateLimitPerMinute` 调整额度。令牌有效期上限由 `plugins['admin-mcp'].maxTokenDays` 设置，默认 365 天。停用并重新部署后，管理页和 MCP 端点返回 404。[插件清单](../plugins/admin-mcp/plugin.ts)

新增或改动 MCP 工具能力时，同一 PR 更新工具的英文 `description`、`params` 中每个输入参数的说明，以及[管理员 MCP 工具表](./admin-mcp.md#工具与权限)中的工具名、scope 和参数。无参数的工具声明 `params: {}`。

## 新增插件与验证

1. 新建 `plugins/<id>/package.json` 和 `plugin.ts`，声明入口、配置、绑定及所需依赖。在 `apps/web/package.json` 与 `apps/jobs/package.json` 声明该插件的 `workspace:*` 依赖，运行 `pnpm install` 更新锁文件。
2. 按扩展点实现入口并添加路由或文案。注册文件、类型化路由树和 Tailwind 扫描目录由构建与类型检查生成；修改来源文件以更新它们。
3. 启用插件后运行 `pnpm check`、`pnpm check:deps`、`pnpm typecheck`、`pnpm test` 与 `pnpm build`。`pnpm check` 校验清单路径、各环境的所需绑定和已停用插件的类引用。支持 Node 时再运行 `pnpm build:node`。
4. 核心测试（`apps/web/src`、`apps/web/test`、`packages`）不写死插件的路由、文案键、栏目 id 或插件 id：断言按 `webPlugins` / `templateConfig.plugins` 实际启用的插件分支（`it.skipIf`），夹具按测试数据断言类型。`pnpm check:without-plugins`（CI 整套检查时 `test-web` job 最后一步）去掉全部可选插件跑 web 类型检查与单元测试守着。
5. 停用插件后重新构建要部署的目标，验证页面与接口返回 404。可用 `node scripts/plugins/check-artifacts.mjs --absent <插件特有标识> --only <本次构建目标>` 检查产物。`--only` 接受逗号分隔的 `web,web-node,jobs,jobs-node` 子集。
