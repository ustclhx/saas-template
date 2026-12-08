---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: true
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。 -->

## 概要

降低 GitHub Actions 用量（[CI 规范](../ci.md) §1、§2、§5、§7、§8）：PR 每次推送只跑快检查（lint、类型检查、单元测试）；给 PR 打「可以合并」标签后才跑整套检查（构建、集成测试、Node 目标、端到端冒烟），之后同一 PR 的推送继续跑整套。新增总检查 `CI result`，只改文档的 PR 也会出结果；未打标签时它显示为 `CI quick checks`。三个 Selfhost workflow 在 PR 和 main 上都只在改到自建部署相关文件时运行，打 `template-v*` 标签与手动触发时必跑。Nightly 可用仓库变量 `NIGHTLY_FREQUENCY=weekly` 改为每周一次，合并模板同步（`.template-base.json` 变化）后自动跑一次，手动触发可只跑指定 job。端到端可经仓库变量 `SAAS_E2E_RUNNER=self-hosted` 放到自建 macOS 执行机，不设时仍在 GitHub 机器上跑。项目要在仓库里建标签并改合并习惯，因此标为不兼容。

## 必须执行的动作

1. 在仓库建标签「可以合并」：`gh label create 可以合并 --color 0E8A16 --description "跑合并前整套检查"`。
2. 合并习惯改为：快检查通过、审阅后给 PR 打「可以合并」，等 `CI result` 通过再合并。没打标签就合并时 main 会回退全量 CI，部署前仍会跑完整套，只是更慢。
3. 设了分支保护的项目，把必需检查改为 `CI result`（替换原来逐个 CI job 的名字）；`Template release checks`、`UI copy review recorded` 不变。

## 配置变更

- 可选仓库变量 `NIGHTLY_FREQUENCY`：`weekly` 时 Nightly 每周一次（北京时间周一 03:00），不设时每天一次。
- 可选仓库变量 `SAAS_E2E_RUNNER`：`self-hosted` 时端到端放到自建执行机（安装见 `docs/runbooks/self-hosted-runner.md`），不设时在 GitHub 机器上。

## 数据库变更

无

## 部署顺序

无

## 验证

开一个改代码的 PR：只出现 `CI quick checks`，`build` 不跑生产构建，`node-*` 与 `e2e-smoke` 跳过。打「可以合并」后新一次运行全部 job 通过并出现 `CI result` 与 `tested-tree`；合并后 main 的 CI 复用（`reuse`）并照常触发 staging 部署。

## 回滚

回退本版的 `.github/workflows/`、`.github/actions/`（含新增的 `start-postgres`、`stop-postgres`）与 `scripts/ci/plan.mjs`、`scripts/ci/plan.test.mjs`，并恢复分支保护原来的必需检查名。

## 已知问题

无
