---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。 -->

## 概要

后台时间改按站点时区显示：`template.config.ts` 新增 `admin.timeZone`（IANA 时区名，默认 `Asia/Shanghai`）。后台列表、详情和导出表格里的时间都按这个时区显示，格式为「月-日 时:分」，不是今年的带上年份（导出表格带完整年份）；不再显示 ISO 时间串和「UTC」后缀。每日汇总仍按 UTC 日切分，概况页脚的「数据到 …」按这个时区换算。

后台列表同时改为显示付款人邮箱与时间、状态与类型显示成文字徽标（`apps/web/src/features/admin/labels.ts`，文案在 `apps/web/messages-admin/{en,zh}/admin-labels.json`）。

## 必须执行的动作

1. 站点运营不在北京时间的，在 `template.config.ts` 设 `admin: { timeZone: '<时区>' }`（例如 `'America/New_York'`、`'UTC'`）；北京时间的站不用改。
2. 项目自己加的后台页面如果直接用 `toISOString()`、`toLocaleString()` 显示时间，改用 `apps/web/src/features/admin/ui.tsx` 的 `formatDateTime`；`pnpm check` 的 `check-admin-copy` 会列出这些位置。
3. 项目自己加的后台页面如果直接显示状态、类型等程序值，改用 `features/admin/labels.ts` 的对应函数和 `ui.tsx` 的 `AdminLabelBadge`。项目自己写入操作记录的动作名，在 `labels.ts` 的动作表里加一行并在 `admin-labels.json` 补中英文；没加的在操作记录里显示「其他操作」，原动作名在悬停提示里。

## 配置变更

`template.config.ts`：新增可选的 `admin.timeZone`，省略时为 `Asia/Shanghai`；填了不存在的时区名，启动和构建会报错。

## 数据库变更

无

## 部署顺序

无

## 验证

打开后台「操作记录」，时间显示为如「12-08 15:30」的本地时刻，动作显示为文字；打开付款列表能看到付款人邮箱，按邮箱搜索只出该用户的付款。

## 回滚

回滚本版本代码即可；`admin.timeZone` 不影响数据。

## 已知问题

无
