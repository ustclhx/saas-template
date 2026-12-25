---
version: <待定>
previous: <待定>
date: <YYYY-MM-DD>
breaking: true
---

<!--
升级说明草稿（add-front-worker 任务 4.1），尚未发布。版本号、previous 与日期由协调者发版时确定，并入 docs/upgrades/<version>.md。
定价页预渲染的细节在同目录 upgrade-notes-draft.md（随 #800 合入），发版时两份合成一份。
标「待 … 合入后核对」的段落，在对应任务合入后逐句核对，再去掉标记。
-->

## 概要

MINOR，不兼容是。Cloudflare 上的网站从一个 Worker 改为两个，目的是让离服务器远的访客打开得更快。自托管不受影响，行为不变。

每个网站单独安排，执行前先列清单取得同意。「必须执行的动作」第 2–7 条只改代码和配置，不影响线上；第 1、8、9 条会动线上设置，第 10 条才切换。

- **前置 Worker**：很小，留在访客附近，是唯一对外的入口。首页、博客、法律页等提前生成的页面由它直接返回，不用等主程序启动。
- **主 Worker**：原来的整个程序，不再有公开地址，固定运行在数据库旁边。登录、工作台、账单这类要连续查好几次数据库的操作，不再每查一次就跨一次洋。

访客会看到的变化（日韩访客、美东数据库；以下是**估算**，每个站上线后要自己重测）：

- 首页等静态页在主程序没有预热时，约从 1 秒降到 0.3 秒；已预热时不变。
- 登录从提交到看见工作台快约 2 秒，注册快约 4 秒，账单页快约 2.8 秒，新对话开始回复快约 3 秒。
- 变慢的：完全不查数据库、又没有提前生成的页面，每次打开慢约 0.2 秒，如重置密码、验证邮箱、接受邀请、分享页、站点地图。只查一次数据库的接口基本不变。
- 已有智能体对话的用户如果当初在亚洲创建对话，这些旧对话可能会慢一些：对话的存放位置在创建时就定了，不会跟着搬。
- 定价页：打开更快，金额稍晚出现，见下节。

### 定价页的金额不再直接写在页面里（待 1.5 合入后核对）

定价页改为提前生成，页面里只有标题、说明和加载中的占位，金额在页面打开后再读取。对搜索的影响：

- 能执行脚本的搜索引擎（如 Google）仍能读到金额和套餐报价，但官方提醒，由脚本生成的商品数据会让购物类抓取变慢、变不稳（[说明](https://developers.google.com/search/docs/appearance/structured-data/generate-structured-data-with-javascript)，2026-12-24 核对）。
- 不执行脚本的抓取工具（包括一部分 AI 爬虫）看不到金额。
- 不接受这个变化的站，从 `apps/web/src/features/marketing/prerender.ts` 的 `PRERENDERED_PREFIXES` 去掉 `/pricing`：金额仍随页面返回，代价是日韩访客每次打开慢约 0.2 秒，主程序没有预热时约多等 1 秒。
- 自己的定价页还是旧写法、没有「加载中」状态的站，必须先去掉 `/pricing`，否则会把示例金额当成真价格显示。

### 取代 0.27.0 升级说明的第 2–4 条

从 0.27.0 之前直接升到本版本的，跳过那三条里的旧做法，按本文执行：

- 第 2 条的 `devWorkerFirst`（`apps/web/scripts/check-static-routing.ts`）已被取代：本地开发时，源码和 `public/` 里的文件由开发服务器直接提供，其余才到 Worker，不用再登记只给本地开发用的路径。`run_worker_first` 现在写在 `wrangler.jsonc` 与 `wrangler.front.jsonc` 两份里，内容必须一致。
- 第 3、4 条的 `apps/web/src/server/project-gate.ts` 已取消，规则改写在 `apps/web/src/front/project.ts`。`staticFirst` 一并取消。
- 仍然有效的：第 1、5、6 条；第 3 条读预渲染页改用 `staticAsset`；第 4 条删掉 `_redirects`，只是规则改放到新文件。

## 必须执行的动作

1. 先准备好退路：确认线上正在运行的提交，已经把公开域名写在 `apps/web/wrangler.jsonc` 对应环境的 `routes` 里。域名是在控制台手工绑定、配置里没有的，先按旧结构补上并正常发布一次。没有这样一个版本，切换后就退不回去。（适用：target=cloudflare）
2. 同步代码。同步工具只自动搬一种写法：`apps/web/wrangler.jsonc` 的 `env.staging`、`env.production` 里，`routes` 每条都是 `{ "pattern": "<主机名>", "custom_domain": true }`。顶层的 `routes`、任何一层的 `route`、带路径或通配符的普通路由、另加的环境，以及你已有自己的 `wrangler.front.jsonc`，都会在改动任何文件之前一次列全并停下：按提示改好、提交，再重跑。自己加过 `AUTH_NEAR_DB` 绑定的，先在该环境写 `"placement": { "mode": "off" }`、保留绑定，提交后再同步。项目还没有 `apps/web/src/front/project.ts` 时由同步工具交付一份空的；已经有自己写的，保留你的，不会被覆盖。同步报告的「注意」会写明搬了哪些域名、哪个环境还缺域名，逐条看完再往下做。
3. 把 `apps/web/src/server/project-gate.ts` 里的规则移到 `apps/web/src/front/project.ts`，然后删掉旧文件并提交。没改过的旧文件由同步工具删掉，这条可跳过；改过的会列为冲突「需人工迁移」，原文件不动。旧文件还在时构建会停下，并写明怎么移。
   - 跳转、按域名选预渲染目录、非本站语言返回 404：放进 `gateProjectRequest(request, env)`。第二个参数现在直接是 `env`，不再是 `{ env, envValid }`。
   - 爬虫访问上报、整站 noindex：放进 `finalizeResponse`，它能读到最终状态码，用 `context.waitUntil` 发送。
   - 这里拿不到数据库、会话和主 Worker 的密钥，只能做轻量判断；大小有上限，由 `pnpm check:worker-budget` 检查。（适用：target=cloudflare）
4. 核对公开域名已从 `apps/web/wrangler.jsonc` 移到 `apps/web/wrangler.front.jsonc` 的同一环境。同步工具会把各环境的 `routes` 连同注释整段搬过去，值不变，裸域、www 和其他自有域名一起搬。下面两种要自己动手：没有用同步工具的，自己剪切过去并保留 `custom_domain: true`；仍是 `.invalid` 占位域名的（原来的配置里没写域名），填上真实域名。主 Worker 各环境的 `"workers_dev"`、`"preview_urls"` 都是 `false`，不留 `routes`；同步工具会一律关掉，原来开着的写进报告，切换后原来的 `workers.dev` 地址不再可用。`APP_URL` 仍写在主 Worker 与 jobs：原来就用自有域名的不用改；预发原来只用 `workers.dev` 的，先定好预发自己的域名，再一起改四处并保持一致：前置 `env.staging` 的 `routes`、web 与 jobs 的 `env.staging` 里的 `APP_URL`、预发发布工作流里的地址，其余准备见「部署顺序」。（适用：target=cloudflare）
5. 核对前置的名称和指向（同步工具已把 `MAIN` 改成你的主 Worker 名称，并带上 `account_id`）：`name` 不能与主 Worker 或 jobs 相同；`services` 里的 `MAIN` 指向同一环境的主 Worker，不加其他字段。主 Worker **保留原名**，改名会牵动智能体对话数据、密钥和任务流程。（适用：target=cloudflare）
6. 填主 Worker 的运行位置。`apps/web/wrangler.jsonc` 每个环境写 `"placement": { "region": "<地区>" }`，值按数据库所在地从 `scripts/deploy/placement-regions.json` 取。表里没有你的数据库地区时，按 `docs/07-infrastructure.md` §0「主 Worker 的运行位置」实测后补一条，不要凭地区同名去猜。第一次切换先写 `{ "mode": "off" }`，见「部署顺序」。（适用：target=cloudflare）
7. 自己加过 `AUTH_NEAR_DB` 绑定（把登录转到另一个 Worker）的，填了地区后删掉这个绑定，检查不允许两者并存；登录相关的业务修复照常保留。（适用：target=cloudflare）
8. 钩子里用到密钥（如爬虫上报）的，把名称写进 `apps/web/wrangler.front.jsonc` 对应环境的 `"secrets": { "required": ["<名称>"] }`，并在 `apps/web` 目录运行 `pnpm exec wrangler secret put <名称> --config wrangler.front.jsonc --env production` 录入。登记了没录入，部署会失败。没用到密钥的跳过。（适用：target=cloudflare）
9. 给发布用的 Cloudflare 令牌补权限：每个公开域名所在 Zone 的 Workers Routes **Write**，以及账号的 Hyperdrive Read；新增还没归任何 Worker 的域名时，再加 Zone Read 与 DNS Read。Workers Scripts Write 原来就有。只给 Workers Routes Read 也能通过发布前核对，却会在上传代码之后失败，所以换完要自己看一眼。（适用：target=cloudflare）
10. 按「部署顺序」完成首次切换。（适用：target=cloudflare）

## 配置变更

- 新增 `apps/web/wrangler.front.jsonc`：前置 Worker 的名称、公开域名、指向主 Worker 的绑定。能写哪些字段由 `pnpm check` 限定。
- `apps/web/wrangler.jsonc`：去掉 `routes`；各环境必须写 `workers_dev: false`、`preview_urls: false` 和 `placement`。
- 新增 `apps/web/src/front/`，其中 `project.ts` 归项目所有。删除 `apps/web/src/server/project-gate.ts` 与 `staticFirst`。
- 新增 `scripts/deploy/deploy-web.mjs`、`scripts/deploy/placement-regions.json`；`verify-activation.mjs` 改为核对三个 Worker。发布工作流不再单独运行 `wrangler deploy` 部署网站，自己改过工作流或写过部署脚本的要跟着换。
- 删除 `apps/web` 的 `deploy:staging`：它只部署主 Worker，不处理域名和前置。手动发布按 deploy-cloudflare 技能 §4 执行；jobs 的同名脚本保留。
- `scripts/worker-budget.json` 新增 `front`：压缩后 20 KiB、本机启动 50 毫秒。项目钩子确实需要更多的，先去掉重依赖，再按实测调高并写明原因。
- `/api/health` 新增 `front`（前置的版本；为 `null` 说明请求没有经过前置），响应头新增 `x-front-commit`。
- 预渲染清单加入定价页，新增项目自有文件，见 `upgrade-notes-draft.md`。〔待 1.5 合入后核对〕
- 模板同步：首次同步到本版本时先搬域名再合并，之后的同步保留你在前置里写的名称、域名和主 Worker 指向。配置文件读不懂、写法不能自动搬或搬完核对不符时，会在改动任何文件之前停下；写入中途失败时停在同步分支、不还原任何文件，原分支不变，按打印的步骤恢复后重跑。推断基准版本时，域名改从前置配置读取。
- 发版前的绑定变化检查把 `wrangler.front.jsonc` 一并算进去，并按环境分别比较。
- 用已有项目再生成新项目时，Worker、队列、桶、KV、Hyperdrive 的名称与 ID、域名和统计归属都按新项目重建或留空，不会指向来源项目的线上资源。
- 新生成的 Cloudflare 项目自带前置；正式域名填在 `wrangler.front.jsonc`，运行位置填在 `wrangler.jsonc`，两处都是占位值，不填就不能发布。
- 新生成的自托管项目不带前置的源码、配置、用例和发布工作流。链接检查和关键样式核对（`apps/web/scripts/check-links.mjs`、`check-critical-css.mjs`）要自己给出网站地址，自动检查里不跑链接检查。
- 自动检查的构建一项新增 `test:front`，只在完整检查时运行，见 `docs/ci.md`。

## 数据库变更

无

## 部署顺序

首次切换分两次发布，两次之间核对通过再继续。不要合并成一次：分开做，出了问题能分清是哪一步造成的。

1. **第一次：换入口，运行位置写 `off`。** 照平时流程发布即可，发布脚本会自己认出域名还归主 Worker，按下面的先后执行：
   1. 改动数据库之前先只读核对：每个域名归谁、有没有同名 DNS 记录、有没有别的路由占用。不合格就停下，什么都不改。
   2. 部署前置并接过域名；每个域名都连续 3 次证明由前置处理后，才继续。
   3. 部署主 Worker，它从此没有公开地址；最后核对三个 Worker 的版本与域名归属。
2. 按「验证」核对静态页、登录、付款回调。
3. **第二次：打开运行位置。** 把 `placement` 改成第 6 条选定的地区，单独发布一次，再核对速度。
4. 之后的日常发布不用管先后：脚本先更新主 Worker，再更新前置。

中途失败时按提示处理，然后重跑同一次发布，脚本会重新读取域名现在归谁再决定下一步。关于域名：

- 域名从主 Worker 转到前置，是在同一个 Cloudflare 账号里改归属，不需要改 DNS，也不用先删掉旧绑定。
- 已有同名 DNS 记录时，流水线里的 wrangler 会**直接覆盖**它，而不是绑定失败，所以发布脚本查到就停。先弄清那条记录的用途再处理。控制台的行为不同：已有同名 CNAME 时不能创建（[官方说明](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)，2026-12-25 核对）。
- 域名在 Cloudflare 的跳转规则里先被跳走的，前置接不到请求，发布会停下；处理办法见 `docs/07-infrastructure.md` §0。

带预发的项目：先在预发做完全部步骤，再安排正式站。预发还在用 `workers.dev` 地址的，先给它定一个自有域名，绑到现有的预发主 Worker，改好 web 与 jobs 的 `APP_URL`、预发发布工作流里的地址、文件桶跨域、第三方登录和支付的测试回调，确认正常后再切换；切换后 `workers.dev` 地址不再可用。

## 验证

1. 本地：`pnpm check`、`pnpm build`、`pnpm check:worker-budget` 通过；`pnpm --filter @saas/web preview:front` 打开的就是访客看到的网站，逐个试你移过来的跳转、多域名和语言规则。`pnpm --filter @saas/web test:front`（需要 Docker）在构建产物上测两个 Worker 的配合。
2. 每个公开域名打开 `/api/health`：`version` 与 `front.version` 都是本次提交，响应头有 `x-front-commit`。
3. 主 Worker 在控制台里没有任何域名、路由和 `workers.dev` 地址。
4. 首页、博客、定价页、登录、第三方登录、上传、对话、一次付款回调各走一遍；开着爬虫上报的，用伪装的爬虫标识访问一个静态页，确认后台收到记录。
5. 打开运行位置后，`/api/health` 的响应头 `cf-placement` 是对照表里的机房，`db.latencyMs` 接近对照表的数值；首页速度没有变化。

## 回滚

- **从 main 的手动发布入口重新发布上一个正常的提交**，主 Worker 与前置会一起换回去，不要只退其中一个。退回没有前置的旧版本时，由旧的网站 Worker 取回域名，多出来的前置 Worker 不再接到访客，删除它之前先取得同意。
- 不要给旧提交推送新标签：旧提交自带的发布流程没有新的核对。
- 只想撤回运行位置：把 `placement` 改回 `{ "mode": "off" }`，发布一次。
- 退回前流水线会核对数据库迁移能否兼容旧代码；本版本没有数据库变更。退回旧版本后，移到 `front/project.ts` 的规则由旧版本自己的 `project-gate.ts` 继续执行，所以不要在旧结构上改规则后忘了同步到新文件。

## 已知问题

- 上面的秒数来自本地计数加推算，不是真实日韩访客的实测。
- 亚洲创建的旧智能体对话不会搬到数据库旁边，可能比以前慢。
- 分享卡片的图片缓存集中到数据库附近的一处，离它远的访客重复打开时稍慢。
- 数据库地区不在对照表里的站，填地区之前必须先实测，否则发布会停下；可以先写 `{ "mode": "off" }`，只得到静态页变快的好处。
