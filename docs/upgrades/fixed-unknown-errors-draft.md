---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: true
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。不兼容，按规则至少提升 MINOR。 -->

## 概要

### 未知错误统一返回固定错误

- 发生了什么：以前程序遇到意料之外的错误时，各处返回的内容不一致。
- 现在：服务端函数、页面数据和流式数据里，意料之外的错误统一返回同一个固定错误（`INTERNAL_ERROR`），页面显示现有的「出错了」一类的通用提示；原因看服务端日志与 Sentry，按响应头 `x-request-id` 查。积分不足、名称重复这类业务提示照旧。
- HTTP 接口、插件接口、智能体对话、后台 MCP 和后台任务各自返回自己的错误格式，判断哪些错误能公开用的是同一个函数 `isPublicAppError`。
- 后台任务的失败原因：能不能重试仍按原来的错误判断；引擎里保存的失败说明，遇到数据库错误时只写错误类型与错误码。
- 对你的影响：没有改过服务端函数的项目不受影响。有服务端函数直接抛出普通对象或字符串来传业务结果的，或页面按入参校验的说明文字判断的，要按「必须执行的动作」修改。

改法示例，页面从收到的错误上读取 `code`、`message` 与 `details`：

```ts
throw new AppError('UPLOAD_REJECTED', '说明文字', { status: 422, publicDetails: { reason: 'size' } })
```

## 必须执行的动作

1. 把服务端函数和页面数据里直接抛出的普通对象、字符串改成 `AppError`；没有这类写法的项目不用改。写法见概要里的示例；需要保密的详情放 `details`，不放 `publicDetails`；整条都不该让访客看到的错误，加 `expose: false`。
2. 页面里读取入参校验说明或字段位置来显示提示的，改成提交前在页面上校验，或让函数把校验结果作为返回值交回；入参校验失败现在也只返回 `INTERNAL_ERROR`。
3. 改过 `apps/web/src/start.ts` 的项目，合并时保留 `serializationAdapters` 第一项的 `serverErrors`。

## 配置变更

- `pnpm check` 新增 `scripts/check-public-errors.mjs`，只查两件事：`start.ts` 已注册统一出口；`apps`、`packages`、`plugins` 的源码不直接 `throw` 或 `Promise.reject` 字符串、模板字符串和对象字面量。先存进变量、或由函数返回后再抛出的普通值查不到，请自行搜索 `throw`。
- `pnpm --filter @saas/web test:front` 最后多跑一步 `apps/web/test/front/error-exit.mjs`，在构建产物上逐条核对错误出口。
- 不新增密钥、变量或部署绑定。

## 数据库变更

无

## 部署顺序

无特殊顺序，按平时流程发布。部署时正在执行的后台任务可以继续，之前保存的步骤结果照常读取。

## 验证

- 本地：`pnpm check` 应看到「错误出口检查通过」；构建后运行 `node apps/web/test/front/error-exit.mjs`，应逐条列出通过的出口。
- 部署后：各提交一次会触发业务提示的操作（如重复的名称），提示应与升级前相同。

## 回滚

回退代码即可，没有数据或线上资源变化。上一版本的页面从 `AppError` 只能收到说明文字，读不到 `code` 与 `details`：已按本版本改了页面判断的，要和函数里的写法一起回退。

## 已知问题

无
