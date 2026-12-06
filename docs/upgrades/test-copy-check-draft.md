---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!--
升级说明草稿（测试里不许写死界面文字）。发版时由协调者改名为 <version>.md，补齐版本号、previous 与日期，
并把索引表中本草稿的「待发布」一行改为正式版本行。
-->

## 概要

PATCH，兼容。`pnpm check` 新增 `scripts/check-test-copy.mjs`：端到端（`apps/web/e2e`、`plugins/*/e2e`）和单元测试（`*.test.ts`、`*.test.tsx`）里的字符串、模板字符串的固定开头、正则 `^` 之后的固定前缀，若与 `messages/en` 或 `messages/zh` 里任一文案完全相同，或长度至少 12 个字符且是某条文案的开头，就报错，报出文件、行号和文案键。改法：单元测试用 `m.<键>()`，端到端用 `e2e/fixtures.ts` 的 `message('<键>')`。这样改文案时测试跟着变，不会等夜间检查才发现。

模板现有的写死处记在 `scripts/check-test-copy.baseline.json`（文件 → 原文 → 次数），只许减少：CI 的 `lint` 任务新增一步 `node scripts/check-test-copy.mjs --base <目标提交>`，目标已有基线时任何一项变大都失败；目标还没有基线（首次采用）时，基线不得超过在目标提交上实际扫描的结果，本次新写死的文字收不进基线；读不到目标提交直接报错。与文案碰巧相同的测试数据登记在 `scripts/check-test-copy.allow.json`（文件、原文、原因），相比目标新增的例外须在合并请求说明的「测试写死文案例外」一栏逐条写出文件路径与原文，否则同一步失败；界面断言不许登记成例外，审查逐条核对。

## 必须执行的动作

同步后运行一次 `node scripts/check-test-copy.mjs`。项目自己的测试若有写死的界面文字会报错，二选一：

1. 改用文案键（推荐）；
2. 首次采用本检查时运行一次 `node scripts/check-test-copy.mjs --freeze-baseline`，把项目当前存量记进基线；已有基线文件时这条命令拒绝执行。合并前 CI 会在目标提交上实际扫描一次，基线超出的部分（本次新写死的）仍会失败。同步会带来模板的基线文件：在同步分支上先删掉它再冻结，项目自己的存量随之记入；合并前对照的是项目目标提交上的实际扫描，同步本身新写死的部分仍会被拦下。

## 配置变更

`.github/workflows/ci.yml` 的 `lint` 任务在 `pnpm check` 后新增「Test copy baseline must not grow」一步；衍生项目同步时一并采纳。

## 数据库变更

无

## 部署顺序

无，只影响本地与合并前检查。

## 验证

`pnpm check` 通过；在任一测试里写一句 `'<某条文案原文>'`，检查应报出该行和文案键。

## 回滚

从根 `package.json` 的 `check` 中去掉 `node scripts/check-test-copy.mjs` 与其测试文件，并删去 `.github/workflows/ci.yml` 中「Test copy baseline must not grow」一步。

## 已知问题

- 按单行字面量识别：跨行拼接的字符串、来自变量或函数参数的文字不会被发现。
- 全小写、没有空格的英文（如 `image`、`unavailable`）当作标识符或数据，不检查；模块名与路径（`@项目名/ui`、`./x.ts`）、行尾注释不检查。
- 与文案完全相同的普通测试数据（如列名 `Date`）也会命中，计入基线或登记例外。
