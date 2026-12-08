---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: true
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。 -->

## 概要

母版中英文法律页（隐私政策、服务条款、退款政策）去掉顶部「本页为模板示例……」「This is a template……」提示行，新站生成后不再带着它上线。新增检查 `scripts/check-legal-placeholders.mjs`（`pnpm check` 运行）：`apps/web/content/legal/` 下任何子目录的法律页出现母版底稿那两句提示原文（逐字，只容许换行和空格差异）就失败，并指出文件和行；正文里别的说法一律不管；读不了的目录也报错。新建项目清单里的提醒改为核对法律页正文、更新日期和支持邮箱。项目自己保留了这类提示行时，同步后 `pnpm check` 会失败，因此标为不兼容。

## 必须执行的动作

1. 同步后运行 `pnpm check`。
2. 如果报「以下法律页仍包含模板示例提示」，删除列出的提示行，并确认这些法律页正文已按本站实际情况修改（必要时请法律专业人士审阅）。只有法律页仍带模板提示的项目需要做这一步。

## 配置变更

无

## 数据库变更

无

## 部署顺序

无

## 验证

`pnpm check` 通过；打开站点各语言的隐私政策、服务条款、退款政策，页首不再有模板示例提示。

## 回滚

回退本版的 `scripts/check-legal-placeholders.mjs`、`scripts/check-legal-placeholders.test.mjs`，以及 `package.json` 的 `check` 脚本中对这两个文件的调用（检查本身和 `node --test` 列表里的测试）即可；法律页正文去掉的只是提示行，不需要恢复。

## 已知问题

无
