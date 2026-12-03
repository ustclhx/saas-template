---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!--
升级说明草稿（模板同步验证改用干净环境）。发版时由协调者改名为 <version>.md，补齐版本号、previous 与日期，
并把索引表中本草稿的「待发布」一行改为正式版本行。没有必须执行的动作，breaking 为 false。
-->

## 概要

PATCH，兼容。模板同步工具的验证步骤以 CI 模式跑 `pnpm test`，本意是只跑单元测试；但测试库解析在 CI 模式下仍会读取工作区根目录的
`.env.worktree`，于是连上该工作区自己的库跑集成测试。那个库里常留着同步间隙浏览器测试和截图写入的数据，本机数据库连接也可能不够，
同步验证因此随机失败（衍生项目同步 0.14.0 时 11 次里 9 次失败）。本版起：

1. 设置了 `CI` 时，测试库只认进程环境里显式传入的连接串，不再读取 `.env.worktree`。当前 shell 没有设置 `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` 与 `MIGRATION_DATABASE_URL` 时，`CI=1 pnpm test` 在工作区里只跑单元测试，与文档原有说法一致；同步工具的验证会先清除这两项，因此只跑单元测试。进程环境里配置了这两项时，CI 模式照常跑集成测试（GitHub Actions 的测试作业即如此）。单独运行的 Node 集成配置（如 `apps/jobs` 的 `test:node:integration`）不经此解析，行为不变。
2. 测试解析到连接串时打印实际使用的库名（以前只在本地回落时打印）。测试连接串的库名只接受两种写法：只写在路径里，或只写一个 `database` 查询参数（路径为空或与之相同）。重复的 `database`、`dbname` 等别名、空值、与路径不一致的参数，以及路径里带百分号编码的库名都会报错，并说明怎么改；以前路径写隔离库、参数指向开发库的连接串能通过隔离检查。
3. 同步工具的验证步骤失败时，把该步骤的完整输出写到报告同目录的日志文件（`<报告名>.<序号>-<步骤>.log`），报告里给出路径；命令步骤与迁移验证（`drizzle-kit generate`、空库迁移）都适用，空库迁移失败时连同被包裹的数据库错误（错误码、详情、提示）一起记录。以前报告只记最后一行。

没有数据库迁移，没有新增密钥、环境变量或部署绑定。

## 必须执行的动作

无

## 配置变更

测试连接串在库名上用了重复参数、`dbname` 别名或与路径不一致的 `database` 参数的，改为只在路径里写库名。
其余无。依赖「`CI=1` 加 `.env.worktree`」在本机跑集成测试的，改为不设 `CI`，或在当前 shell 显式导出
`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` 与 `MIGRATION_DATABASE_URL`。GitHub Actions 的测试作业本来就在进程环境里给出连接串，不受影响。

## 数据库变更

无

## 部署顺序

无

## 验证

1. 在有 `.env.worktree` 的工作区、当前 shell 没有设置 `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` 与 `MIGRATION_DATABASE_URL` 的前提下，运行 `CI=1 pnpm --filter <db 包名> test`：日志里没有「使用测试库」字样，集成项目被跳过。
2. 不设 `CI` 再跑一次：日志打印 `.env.worktree` 指向的库名，集成测试照常运行。
3. 下一次模板同步时，验证步骤只跑单元测试；若有步骤失败，报告里该步骤的说明带「完整输出：<日志路径>」。

## 回滚

回退代码即可，无数据或配置需要还原。

## 已知问题

同步工具的验证仍只覆盖单元测试。传 `--verify-db` 空库只验证迁移路径，集成测试仍需按同步说明第 4 节单独手动运行。
