---
name: template-sync
description: 在由本模板生成的衍生项目中采纳模板更新：只读预检基准、版本区间与升级说明，在本地同步分支上三方合并、移植模板迁移并验证；推送、开 PR、线上迁移与外部配置前先列动作清单并确认。
---

# 采纳模板更新

在衍生项目根执行（含 `.template-base.json` 与 `template.config.ts`）。技能接受 `--to <template-v版本|分支|SHA>`，
默认取最新的 `template-v*` 发布。技能也接受 `--branch <名称>`。第 1 节克隆目标模板后，完整阅读
克隆中的 `$TEMPLATE_DIR/docs/create-project.md`「采纳模板更新」与 `$TEMPLATE_DIR/docs/upgrades/README.md`；
迁移约定见 `$TEMPLATE_DIR/docs/02-project-structure.md` §4。项目里的同名文档停留在基准版本，不以它为准。
同步脚本同样始终取自**目标版本**的模板克隆，不运行项目里的旧副本。

## 1. 只读预检

1. 工作区：`git status --porcelain --untracked-files=all` 必须为空；记录当前分支与完整 SHA。有改动时停止，
   请使用者先提交或清理，不代为 stash 或丢弃。
2. 基准：读取 `.template-base.json`。文件不存在、校验失败或 `clean=false` 时转到第 6 节「基准推断」。
3. 克隆目标模板到临时目录，用该克隆查版本区间（不修改项目）：

```sh
TEMPLATE_DIR=$(mktemp -d)
git clone --filter=blob:none <repository> "$TEMPLATE_DIR"
git -C "$TEMPLATE_DIR" tag --list 'template-v*' --sort=-v:refname | head
git -C "$TEMPLATE_DIR" log --oneline <基准 commit>..<目标>
```

4. 升级说明：区间内每个版本读目标树的 `docs/upgrades/<版本>.md`，整理：
   - 按基准 `params` 过滤后的「必须执行的动作」，标明哪些涉及外部系统（新 secret、部署绑定或资源、
     GitHub variables/environment、线上迁移）；
   - `requiresDeployed` 边界：边界版本未在线上部署时，本次目标改为边界版本；
   - 「数据库变更」中的迁移、类别与锁表风险；项目若删除过模板迁移依赖的表，列出需要 `--skip-migration` 的 tag。
5. 输出预检报告：基准与目标（版本或 SHA）、提交数、待办动作、边界、待移植与拟跳过的迁移。
   默认停在这里，等使用者确认目标与跳过清单。

## 2. 在本地分支同步

使用者确认后执行。工具在本地同步分支上提交，分支名默认为 `template-sync/<目标短 SHA>`：

```sh
node "$TEMPLATE_DIR/scripts/template-sync.mjs" sync --project . --to <目标> \
  [--branch <名称>] \
  [--skip-migration <tag>]... [--confirm-deployed <版本>]... [--verify-db <空的隔离库 URL>] \
  [--trailer "Co-Authored-By: …"]...
```

- 项目约定提交尾注（如 `Co-Authored-By`）时用 `--trailer` 传入，两个同步提交都会带上，不必事后 amend。

- 同步已完成、基准已更新时，留在原同步分支并显式传入该分支的 `--branch`，即可同步到更晚的目标。
  0.10.2 起工具在本地 Git 配置中记录每轮同步的起点，轮内（应用模板变更之后、基准提交之前）解决冲突、修复验证的提交
  不影响续同步；第一轮起点之前或最后一个基准提交之后的其他提交、合并提交仍会被拒绝。没有轮次记录的分支
  （旧版工具创建）只能包含工具生成的同步提交。被拒绝时从项目主线另建同步分支。
- 新项目不带预发；基准记录没有 `staging` 参数的已有项目按带预发重新生成，同步不会删除它们的预发配置、工作流与脚本，拆除预发需另行决定。
- `--verify-db` 只能指向使用者提供的空的隔离库，绝不使用 staging/production 或开发主库。
  未提供时报告中数据库验证为跳过，需在交付中说明。
- `--confirm-deployed` 只在使用者核实线上健康接口返回的版本后才加；不得凭推测越过边界。
- 退出码：0 为已是最新或同步完成；1 为冲突或验证失败；2 为预检失败（未改动项目）。

基准和目标先由各自版本的生成器生成。合并前，两份临时副本共用目标副本锁定的 Biome 版本和配置，
并执行相同的格式化、import 整理和 Wrangler 占位 ID 编号。后处理可重复执行。
项目文件仍与旧生成结果逐字节一致时，以原始基准应用该文件的模板变更。

## 3. 读报告与处理冲突

报告路径打印在终端（`<git 目录>/template-sync/<短 SHA>.md`）。逐项核对：已应用变更、冲突文件、模板已删除的保留文件、
`PROJECT_SETUP.md` 变化、锁文件版本变化、移植与跳过的迁移、升级说明待办与迁移核对告警、验证结果。

冲突逐个处理：先比较模板侧（`git diff refs/template-sync/base refs/template-sync/target -- <文件>`）
与项目侧改动，向使用者说明取舍后再改；不得整体采用任一方，不得删除冲突文件了事。
首次同步到带前置 Worker 的版本时，工具先把主 Worker 配置里的域名搬到 `apps/web/wrangler.front.jsonc`，再合并。只自动搬 staging、production 环境里 `custom_domain: true` 的 `routes`；
其他写法会在改动任何文件之前一次列全并停下，按提示改好、提交后重跑。项目有 `AUTH_NEAR_DB` 绑定的，先把主 Worker 该环境的 `placement` 写成 `{ "mode": "off" }`、保留绑定，提交后再同步。写入中途失败时工具停在同步分支、不还原文件：先看 `git status` 和同步分支上的新提交，把使用者自己的改动存到别处，再按打印的步骤恢复并重跑。核对报告的「注意」：
每个环境的域名恰好出现在前置一处；仍是 `.invalid` 占位的环境先向使用者确认域名，不自行编造。旧闸门 `project-gate.ts` 没改过的已自动删除，
改过的报「需人工迁移」：按 `apps/web/scripts/old-project-gate.ts` 的对照把规则搬到 `apps/web/src/front/project.ts`，再删除旧文件并提交。
报告「模板已删除、项目中保留的文件」不会被自动删除：逐个检查项目是否仍引用，列出拟删清单，
经使用者确认后再 `git rm` 并提交；验证因这些文件失败时，提交后按下文重跑。全部解决并提交后，在同步分支上保留原参数（包括已指定的 `--branch` 和 `--to`）重跑第 2 节，
工具会跳过文件合并、继续迁移移植与验证。`PROJECT_SETUP.md` 的新增清单项按需手动吸收。

## 4. 迁移核对与验证

- 移植的模板迁移在 `packages/db/migrations` 末尾，文件名带 `tpl_`；核对其在项目自有迁移之后、
  journal `when` 递增，且报告中 `drizzle-kit generate` 无变化。
- 依赖安装和迁移核对结束后，工具运行 `pnpm dedupe --check`。检查失败时在同步分支运行
  `pnpm dedupe`，提交 `pnpm-lock.yaml` 的变更后重跑同步。类型检查和单元测试通过后，工具运行
  `pnpm build` 验证生产构建。
- 验证失败时修复并提交后重跑；基准记录只在无冲突且验证全部通过时更新到目标。
- 工具内的 `pnpm test` 以 CI 模式运行并清除数据库连接串，只覆盖单元测试；CI 模式下测试不读取工作区的
  `.env.worktree`，不会连上留有其他数据的工作区库。手动用 `CI=1 pnpm test` 只跑单元测试时，当前 shell 不能
  设置那两项连接串（设置了就会照常跑集成测试）；`--verify-db` 只验证迁移路径，不跑集成测试。验证步骤失败时，报告给出完整输出的日志路径
  （与报告同目录），排查先读该日志；集成测试日志会打印所用库名。在同步分支上手动运行
  `pnpm test`（复现失败或补跑集成测试）前，必须先为当前目录准备隔离库：库名 `<项目>_wt_<名称>` 或
  `<项目>_test`，按 `infra/local/initdb/02-db-grants.sql` 授权，连接串写入仓库根已忽略的 `.env.worktree`
  或在当前 shell 导出 `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`（app）与
  `MIGRATION_DATABASE_URL`（migrator），二者指向同一库；只需单元测试时用 `CI=1 pnpm test`。
  测试会对该库执行全部迁移，绝不指向开发主库、staging 或 production，也不设置 `ALLOW_TEST_ON_DEV_DATABASE`。
  项目的测试配置尚未包含隔离检查（基准早于该防护，且同步分支未合入）时，旧配置会在没有 `.env.worktree`
  时回退到开发库，未准备隔离库前不得运行 `pnpm test`。用完删除该库与 `.env.worktree`。
- 升级说明里的数据库风险（锁表、全表更新、不可逆数据迁移）写入交付说明，供上线时安排窗口与备份。

## 5. UI 截图对比（同步涉及 `packages/ui` 或基线 token 时）

先判断本次区间是否改动共享组件或基线 token：

```sh
git diff --stat refs/template-sync/base refs/template-sync/target -- packages/ui apps/web/src/styles
```

有输出时，合并前做截图对比，结果写入同步报告：

1. 列出页面：组件预览页 `/dev/ui`（只在本地开发开放）与项目关键页（首页、定价、登录、app 主页、
   项目视觉规范中列出的页面）。`/dev/ui` 返回 404（模板版本尚无预览页或未开启）时跳过该页，报告中记为未验收。
2. 基线截图取同步前的本地 main（`pnpm dev`）或正式环境当前版本；对比截图取同步分支，在本地启动 web（`pnpm dev`）。
   每页在 390 与 1440 宽、浅色与深色下截图，写入 `EVIDENCE_DIR`（未设置时用已忽略的 `test-results/evidence/`）：

```sh
WEB_PACKAGE=$(node -p "JSON.parse(require('fs').readFileSync('apps/web/package.json','utf8')).name")
OUT=${EVIDENCE_DIR:-$PWD/test-results/evidence}/template-sync && mkdir -p "$OUT" && OUT=$(cd "$OUT" && pwd)
pnpm --filter "$WEB_PACKAGE" exec playwright screenshot --viewport-size=390,844 --full-page --color-scheme=dark "<页面地址>" "$OUT/<页面>-390-dark.png"
```

3. 核对项目复制过的模板组件：列出本次区间内变化的模板组件，与 `docs/design/forks.md` 登记的来源文件取交集，
   逐个列入报告，并对照上游改动手动合并到 `packages/ui/src/project/` 中的副本：

```sh
git diff --name-only refs/template-sync/base refs/template-sync/target -- packages/ui/src/components
test -f docs/design/forks.md && cat docs/design/forks.md
```

4. 逐页对照项目视觉规范（`docs/design/visual-system.md` 与 `docs/design/prototypes/` 中的副本）。偏差在项目层修正：
   品牌 token 写入 `apps/web/src/styles/brand.css`，结构差异写进 `packages/ui/src/project/` 的包装或副本；
   **不修改模板组件与基线 token**。修正提交到同步分支后重跑第 2 节。
5. 报告列出每页差异、forks 交集与处理方式、修正方式、仍待使用者确认的视觉变化；未能截图的页面记为未验收。

## 6. 基准推断（无记录或记录不可信）

```sh
node "$TEMPLATE_DIR/scripts/template-sync.mjs" infer-base --project . \
  [--generation-commit <完整 SHA>] [--since YYYY-MM-DD --until YYYY-MM-DD] [--param key=value]...
```

默认从最早的根提交还原参数并确定搜索时间窗。若生成结果并入已有仓库，用
`--generation-commit <完整 SHA>` 指定保存生成结果的提交。该提交必须是 HEAD 或 HEAD 的祖先。
`--param domain=acme.example` 和 `create-project --domain acme.example` 一样会补上 `https://`，
也可填写不带末尾斜线的 HTTPS origin，例如 `https://acme.example`。生成器接受末尾斜线并在记录中去掉。

推断在临时目录解包生成提交，并用同步工具同一套后处理规则归一化该快照与所有候选副本，再计算差异。
输出还原的参数、来源、前 5 个候选的差异摘要和需人工核对的二进制文件。候选按文本差异行数、
二进制差异文件数从少到多排序，再按提交日期从新到旧和 SHA 排序。阈值只比较文本差异行数。
选定后用 `--write <候选完整 SHA>` 写入 `.template-base.json`。候选超过阈值且使用者核对后仍决定采用时，
同时传入 `--write <候选完整 SHA> --force`，工具会显示分数与警告。审阅记录并由使用者确认后再提交，
然后回到第 1 节。

## 7. 交付与授权边界

完成条件：同步分支无冲突、验证全部通过、基准记录指向目标；报告与待办清单交给使用者。
以下动作必须先列出具体清单并获得明确确认，确认范围变化需再次确认：推送同步分支、开 PR、合并；
任何环境的数据库迁移；升级说明中的外部动作（创建队列等资源、写 secret、GitHub variables/environment）。
secret 只列名称与配置位置，不读取、不输出、不写入其值；报告中的邮箱与本机路径不进入公开 PR。
外部动作可交给 `deploy-cloudflare` 或 `deploy-selfhost` 技能按其流程执行。

## 8. 发现模板缺陷时反馈

同步或日常开发中发现疑似模板缺陷（含「模板修改了已发布迁移」）时，起草脱敏报告：模板版本与 SHA、运行目标、启用的插件、
最小复现、本项目里已用的修法；不含密钥、云资源 ID、账号、本机路径和真实用户数据。先给使用者看，经同意后再提交到模板仓库
或交给模板维护会话。

## 常见故障

| 现象 | 处理 |
| --- | --- |
| 预检报基准 clean=false 或缺失 | 运行第 6 节基准推断 |
| 旧生成器拒绝参数 | 基准过旧或参数被手改；核对 `.template-base.json` 的 params，必要时重新推断 |
| 同步分支已存在 | 切到工具创建的分支。未完成时用原参数续跑；已完成时按第 2 节显式指定该分支和更晚的目标。同名分支来自项目时，另选 `--branch` |
| 模板修改了已发布迁移 | 同步停止；按第 8 节向模板反馈，不手改迁移 |
| 迁移因缺表失败 | 项目删除了该表；确认后用 `--skip-migration`，并检查依赖它的代码 |
| `drizzle-kit generate` 有变化 | 合并后 schema 与迁移不一致，多为冲突解决遗漏 schema 文件 |
| 同步后按钮圆角、颜色与项目规范不符 | 按第 5 节截图对比，在 `brand.css` 或项目组件中修正，不改模板组件 |
| 构建报 `src/server/project-gate.ts` 已停用 | 模板改为前置 Worker 对外。按报错把跳转、选页规则移到 `apps/web/src/front/project.ts` 的 `gateProjectRequest`，爬虫上报与整站 noindex 移到 `finalizeResponse`，再删旧文件；项目已有的 `front/project.ts` 保留 |
| `pnpm check` 报主 Worker 不能有域名或公开地址、没有写 `placement`，或 `AUTH_NEAR_DB` 与 `placement` 并存 | 公开域名从 `apps/web/wrangler.jsonc` 移到 `apps/web/wrangler.front.jsonc` 的同一环境，值不变；按数据库所在地区填运行位置；主 Worker 已放到数据库旁边时删掉 `AUTH_NEAR_DB` 绑定。首次切换到前置要单独发布，先按升级说明列清单并取得确认 |
| 停在 `requiresDeployed` 边界 | 先部署边界版本，核实健康版本后用 `--confirm-deployed` 继续 |
