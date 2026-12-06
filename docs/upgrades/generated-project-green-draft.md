---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!--
升级说明草稿（生成的项目第一次推送就是绿的）。发版时由协调者改名为 <version>.md，补齐版本号、previous 与日期，
并把索引表中本草稿的「待发布」一行改为正式版本行。
-->

## 概要

PATCH，兼容。修了生成新项目时的七处缺陷（MemeWhirl 生成后碰到），已有项目同步后的变化：

1. 预发与生产部署的 Sentry 上传与完成两步都改走 `scripts/deploy/sentry-release.sh`（生产从 main 的发布工具目录调用，回滚到没有这个脚本的旧版本也能跑）：三项 GitHub secret（`SENTRY_AUTH_TOKEN`、`SENTRY_ORG`、`SENTRY_PROJECT`）都没配时跳过并告警，不再让预发部署失败；只配一部分时报错退出。三项都配的项目行为不变。
2. 文字对话关闭（`ai.text.enabled` 为 `false`，或计费关闭）时：三个对话页返回 404 并显示通用的未找到页；`/api/ai/chat`（含两个停止接口）、`/api/v1/chat/completions` 返回 404；会话管理、对象与临时上下文对话的服务端函数和选文字模型（省略 kind 与显式 text）的 HTTP 状态都是 404（以前是 200 里带错误）；计费、积分关闭时用到 `withBilling` / `withCredits` 的服务端函数同样回 HTTP 404；导航和嵌入页面的 `SubjectChat` 不显示。开着文字对话的项目不受影响。
3. 关掉文字对话的项目，对话相关的 e2e 自动跳过、改跑 `ai-text-disabled.spec.ts`；对话相关的 web 集成测试与 jobs 的 AI 预扣回收测试都显式开启文字能力来验证对话本身。
4. 生成器：锁文件排序去重；`apps/web/.dev.vars.example` 原样保留模板内容（含本地假值与说明），不再生成空值骨架，也不再凭空生成 jobs 的示例。媒体与公开 API 的测试固定按模板默认的媒体能力（图片和视频、默认服务商）和实际文件桶路径验证，项目只开视频或换服务商也能通过。

同步时留意（不是必须动作，只适用于对应情况）：

- 自己改过 `deploy-staging.yml` / `deploy-production.yml` 里 Sentry 步骤的项目，同步时上传和完成两步都改成调用脚本：预发 `bash scripts/deploy/sentry-release.sh upload|finalize`，生产 `bash "$RELEASE_TOOLS/../deploy/sentry-release.sh" upload|finalize`（`scripts/deploy/sentry-release.test.mjs` 检查流水线不直接调用 `sentry-cli`）。
- 生成后 `apps/web/.dev.vars.example` 是空值骨架的项目（MemeWhirl 这类），换成模板的版本，并把自己本地 `apps/web/.dev.vars` 里从旧示例带来的空值行删掉或填上，否则空值会盖掉 wrangler 变量。

## 必须执行的动作

无

## 配置变更

无。

## 数据库变更

无。

## 部署顺序

无。

## 验证

没接 Sentry 的项目：合并后看预发部署的 Sentry 步骤显示警告并通过。关掉文字对话的项目：跑 `apps/web/e2e/ai-text-disabled.spec.ts`（文字或计费任一关闭时都会跑：登录后三个对话页、四个接口和页面内调用的服务端函数都是 HTTP 404），或手动登录访问 `/app/<空间>/chat` 看到通用的未找到页。

## 回滚

只回退代码。

## 已知问题

无。
