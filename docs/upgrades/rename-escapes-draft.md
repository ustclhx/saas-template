---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!--
升级说明草稿（包 scope 转义写法检查）。发版时由协调者改名为 <version>.md，补齐版本号、previous 与日期，
并把索引表中本草稿的「待发布」一行改为正式版本行。模板文件同步后即通过，项目自有文件只有命中时才需改，breaking 为 false。
-->

## 概要

PATCH，兼容。生成新项目时，生成器把包 scope 的原文写法（`@saas/`、`saas-`、`saas_`、`SAAS_`）改成新项目名，
但不会改在 `/`、`-`、`_` 前加了反斜杠的转义写法（正则里转义斜杠、SQL LIKE 里转义下划线）。这类写法在新项目里继续指向模板旧名，模板里已有四处：

- `scripts/check-ui.test.mjs` 的图表色提示用例：提示文字跟着改了名，断言仍找旧名，新项目 `pnpm check` 失败；
- `apps/web/vite.node.config.ts` 的 `noExternals`：新项目的工作区包匹配不到，自建部署构建不会把工作区源码打进产物；
- `scripts/orca/prune-dbs.sh`：新项目查的是旧名前缀的库，清不到自己的残留 worktree 数据库；
- `packages/ui/test/charts.guard.test.ts`：新项目里检查的是旧 scope，等于没检查。

四处都改成生成器会改名的原文写法。`pnpm check` 新增 `scripts/check-rename-escapes.mjs`（附 `node --test` 用例），
按本项目 `packages/shared` 的包名取 scope，在全部已跟踪文件里拦截上述转义写法。

没有数据库迁移，没有新增密钥、环境变量或部署绑定。

## 必须执行的动作

无。同步后运行 `pnpm check`；项目自有文件命中时按报错改写：正则改用 `new RegExp('^@scope/')`、字符串比较或
接受字符串的配置项，SQL 的 `LIKE 'scope\_%'` 改为 `~ '^scope_'`。

## 配置变更

无

## 数据库变更

无

## 部署顺序

无

## 验证

1. `node scripts/check-rename-escapes.mjs` 输出「包 scope 转义写法检查通过」。
2. 自建部署项目：`pnpm --filter <web 包名> build:node` 通过。

## 回滚

回退代码即可。

## 已知问题

字符类写法（如 `@saas[/]`）同样不会被改名，检查不拦截；只在故意要求不被改名的守护用例里使用。
