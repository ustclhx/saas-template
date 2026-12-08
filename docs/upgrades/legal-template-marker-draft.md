---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。 -->

## 概要

PATCH，兼容。母版中英文法律页（隐私政策、服务条款、退款政策）去掉顶部「本页为模板示例……」「This is a template……」提示行，新站生成后不再带着它上线。新增检查 `scripts/check-legal-placeholders.mjs`（`pnpm check` 运行）：`apps/web/content/legal/` 下任何语言、任何子目录的法律页出现这类模板示例提示就失败，并指出文件和行。新建项目清单里的提醒改为核对法律页正文、更新日期和支持邮箱。

## 必须执行的动作

同步后跑 `pnpm check`。如果报法律页里还有模板示例提示（例如项目自己改过的中文法律页没随同步去掉提示行），删掉这些行，并确认正文已按本站实际情况修改。

## 配置变更

无

## 数据库变更

无

## 部署顺序

照常。
