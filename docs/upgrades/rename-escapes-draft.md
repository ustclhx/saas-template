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
但不会改在 `/`、`-`、`_` 前加了反斜杠的转义写法（正则里转义斜杠、SQL LIKE 里转义下划线）。这类写法在新项目里继续指向模板旧名，衍生项目里出错或失效的有三处：

- `scripts/check-ui.test.mjs` 的图表色提示用例：提示文字跟着改了名，断言仍找旧名，新项目 `pnpm check` 失败；
- `apps/web/vite.node.config.ts` 的 `noExternals`：新项目的工作区包匹配不到，自建部署构建不会把工作区源码打进产物；
- `packages/ui/test/charts.guard.test.ts`：新项目里检查的是旧 scope，等于没检查。

这几处都改成生成器会改名的原文写法（`noExternals` 由含原文 scope 的变量拼出带开头锚点的正则，匹配范围不变）。
另外生成器的下划线前缀改名修正了带连字符项目名的再次生成：源名也先把连字符换成下划线，
从 `review-scope` 这类项目再生成时，`review_scope_`、`REVIEW_SCOPE_` 前缀也会改成新名（以前原样保留）。

`pnpm check` 新增 `scripts/check-rename-escapes.mjs`（附 `node --test` 用例），
按本项目 `packages/shared` 的包名取 scope，与生成器共用 `scripts/lib/scope-prefixes.mjs` 的前缀规则
（下划线前缀里连字符换成下划线），在仓库内的普通文本文件里拦截上述转义写法；符号链接不跟随。

没有数据库迁移，没有新增密钥、环境变量或部署绑定。

## 必须执行的动作

无

## 配置变更

无

## 数据库变更

无

## 部署顺序

无

## 验证

1. 同步后运行 `node scripts/check-rename-escapes.mjs`，输出「包 scope 转义写法检查通过」。项目自有文件命中时按报错改写：
   正则改用由含原文 scope 的字符串变量拼出的 `new RegExp`，或直接比较字符串；SQL 的 LIKE 转义改为 `~ '^scope_'`。
2. 自建部署项目：`pnpm --filter <web 包名> build:node` 通过。

## 回滚

回退代码即可。

## 已知问题

字符类写法（如 `@saas[/]`）同样不会被改名，检查不拦截；只在故意要求不被改名的守护用例里使用。
