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

1. 预发与生产部署的 Sentry 步骤改走 `scripts/deploy/sentry-release.sh`：三项 GitHub secret（`SENTRY_AUTH_TOKEN`、`SENTRY_ORG`、`SENTRY_PROJECT`）都没配时跳过并告警，不再让预发部署失败；只配一部分时报错退出。三项都配的项目行为不变。
2. `ai.text.enabled` 为 `false` 时，对话页、`/api/ai/chat`（含两个停止接口）、`/api/v1/chat/completions`、会话管理与上下文对话的服务端函数、选文字模型都返回 404，嵌入页面的 `SubjectChat` 不渲染。开着文字对话的项目不受影响。
3. 关掉文字对话的项目，对话相关的 e2e 自动跳过；jobs 的 AI 预扣回收测试固定按开启验证。
4. 生成器：锁文件排序去重、`.dev.vars.example` 保留模板内容、媒体与公开 API 测试按项目实际配置取样。

## 必须执行的动作

无。自己改过 `deploy-staging.yml` / `deploy-production.yml` 里 Sentry 步骤的项目，同步时改成调用 `bash scripts/deploy/sentry-release.sh upload|finalize`（`scripts/deploy/sentry-release.test.mjs` 会检查流水线不直接调用 `sentry-cli`）。

## 配置变更

无。

## 数据库变更

无。

## 部署顺序

无。

## 验证

没接 Sentry 的项目：合并后看预发部署的 Sentry 步骤显示警告并通过。关掉文字对话的项目：登录后访问 `/app/<空间>/chat` 与 `POST /api/ai/chat` 都是 404。

## 回滚

只回退代码。

## 已知问题

无。
