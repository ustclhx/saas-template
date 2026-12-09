---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: true
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。 -->

## 概要

降低 GitHub Actions 用量（[CI 规范](../ci.md) §1、§2、§5、§7、§8）：PR 每次推送只跑快检查（lint、类型检查、单元测试）；给 PR 打「可以合并」标签后才跑整套检查（构建、集成测试、Node 目标、端到端冒烟），之后同一 PR 的推送继续跑整套。新增总检查 `CI result`，只改文档的 PR 也会出结果（只做文档与技能校验，不跑测试）；未打标签时它显示为 `CI quick checks`，加其他标签只出一个秒级的 `CI ignored label`，不打断正在跑的整套检查。三个 Selfhost workflow 在 PR 和 main 上都只在改到自建部署相关文件时运行，打 `template-v*` 标签与手动触发时必跑。Nightly 可用仓库变量 `NIGHTLY_FREQUENCY=weekly` 改为每周一次，合并模板同步（`.template-base.json` 变化）后自动跑一次，手动触发可只跑指定 job。Nightly 的两套 e2e 改为可复用 workflow（`e2e-full.yml`、`e2e-multi-tenant.yml`），可交给注册在私有仓库的自建 Mac 跑；公开仓库本身不注册自建执行机。staging 与生产部署排队时逐个保留（`queue: max`），连续合并不再丢掉中间那次部署。项目要在仓库里建标签并改合并习惯，因此标为不兼容。

## 必须执行的动作

1. 在仓库建标签「可以合并」：`gh label create 可以合并 --color 0E8A16 --description "跑合并前整套检查"`。
2. 合并习惯改为：快检查通过、审阅后给 PR 打「可以合并」，等 `CI result` 通过再合并。没打标签就合并时 main 会回退全量 CI，部署前仍会跑完整套，只是更慢。
3. 设了分支保护的项目，把 CI 的必需检查改为 `CI result`（替换原来逐个 CI job 的名字）；`UI copy review recorded` 不变。衍生项目没有 `Template release checks` 这个 workflow，不要把它设为必需检查。

## 配置变更

- 可选仓库变量 `NIGHTLY_FREQUENCY`：`weekly` 时 Nightly 每周一次（北京时间周一 03:00），不设时每天一次。
- 可选仓库变量 `NIGHTLY_E2E_ON_MAC`：`true` 时定时 Nightly 跳过两套 e2e，由私有仓库里的 Mac 跑（安装见 `docs/runbooks/self-hosted-runner.md`，`.github/mac-e2e/nightly-mac.yml` 复制到私有仓库并替换 `OWNER/REPO`）；不设时照常在 GitHub 机器上跑。

## 数据库变更

无

## 部署顺序

无

## 验证

开一个改代码的 PR：只出现 `CI quick checks`，`build` 不跑生产构建，`node-*` 与 `e2e-smoke` 跳过；给它加一个无关标签，只多出 `CI ignored label`。打「可以合并」后新一次运行全部 job 通过并出现 `CI result` 与 `tested-tree`；合并后 main 的 CI 复用（`reuse`）并照常触发 staging 部署。

## 回滚

回退本版的 `.github/workflows/`（含新增的 `e2e-full.yml`、`e2e-multi-tenant.yml`）、`.github/actions/`（含新增的 `start-postgres`、`stop-postgres`）、`.github/actionlint.yaml`、`.github/mac-e2e/`、`scripts/ci/plan.mjs`、`scripts/ci/workflows.test.mjs` 与 `package.json` 的 `check:docs`，并恢复分支保护原来的必需检查名；用了 Mac 的项目先删变量 `NIGHTLY_E2E_ON_MAC`。

## 已知问题

无
