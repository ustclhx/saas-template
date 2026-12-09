---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。 -->

## 概要

生成器去掉调用模板专用脚本的 workflow 步骤时（#701），若调用写在短横线同一行（`- run: pnpm test:create-project`），原来会跳过当前步骤往上删错步骤或中断生成。现在先判断当前行本身是否就是步骤；单行、带 `if`、多行三种写法都有回归测试。只影响用模板生成新项目，已有项目同步时不用做任何事。

## 必须执行的动作

无

## 配置变更

无

## 数据库变更

无

## 部署顺序

无

## 验证

`pnpm test:create-project` 通过。

## 回滚

只回退代码。

## 已知问题

无
