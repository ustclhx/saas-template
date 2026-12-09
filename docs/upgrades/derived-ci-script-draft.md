---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。 -->

## 概要

修复 0.17.0 生成或同步的项目每次 CI 的 lint 都失败：`.github/workflows/ci.yml` 最后一步运行 `pnpm test:create-project`，而衍生项目的 `package.json` 没有这个模板专用脚本。生成器现在按整步去掉调用模板专用脚本的步骤，Nightly 里只跑模板专用脚本的 `create-project-verify` job 也在生成时整个去掉（之前这个 job 在衍生项目里每晚仍会起数据库、装依赖，再跳过唯一一步）。生成器测试新增检查：生成副本里所有 workflow 调用的 `pnpm <脚本>`、`pnpm --filter <包> <脚本>` 都要在对应 `package.json` 里存在。

后台「作品审核」的发布时间列名去掉「（UTC）」：这一列一直按 `admin.timeZone` 显示，列名写 UTC 会让人读错几个小时。`pnpm check` 的 `check-admin-copy` 新增一条：后台列名（键含 `_col_`）不写 UTC。日期筛选、反馈统计范围、概况页的按日汇总和每日赠送仍按 UTC 日计算，相关说明保持不变。

## 必须执行的动作

无

## 配置变更

无

## 数据库变更

无

## 部署顺序

无

## 验证

同步后 `.github/workflows/ci.yml` 里没有 `pnpm test:create-project`，`.github/workflows/nightly.yml` 里没有 `create-project-verify`（job、`needs` 和手动触发说明里都没有），推送后 CI 的 lint 通过。同步只在这两处与本地改动冲突、把这一步或这个 job 留下时，手动删掉。项目自己在后台列名里写了 UTC 的，`pnpm check` 会报出，按报错去掉。

## 回滚

回滚本版本代码即可。

## 已知问题

无
