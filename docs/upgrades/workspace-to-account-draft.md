---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: true
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。 -->

## 概要

普通用户看到的「工作区」「工作空间」「空间」（Workspace）统一改叫「账户」（Account），中英文一起改。只改文字，功能、布局、网址、代码命名、文案键名、后台与 admin MCP 都不变。

各站照下表同步叫法：

| 原来 | 现在 | 指什么 |
| --- | --- | --- |
| 个人空间 / Personal workspace | 个人账户 / Personal account | 注册时自动开通、只属于本人的账户 |
| 团队空间 / Team workspace | 团队账户 / Team account | 可邀请成员共用的账户 |
| 空间设置 / Workspace settings | 账户设置 / Account settings | 当前账户的设置页 `/app/<slug>/settings` |
| 账户设置、账号设置 / Account settings | 个人资料与安全 / Profile & security | 登录者本人那页 `/account`（资料、密码、两步验证、删除登录账号） |
| 账户菜单 / Account menu | 个人菜单 / Profile menu | 打开本人那页和退出登录的菜单 |
| 切换工作区 / Switch workspace | 切换账户 / Switch account | 在个人账户与团队账户之间切换 |
| 前往我的空间 / Go to my workspace | 返回工作台、进入工作台 / Go to dashboard | 回到应用首页 |
| 删除账号 / Delete account | 删除登录账号 / Delete user account | 删除自己用来登录的账号 |
| Delete team workspace、Delete workspace | 删除团队账户 / Delete team account | 删除整个团队账户 |

注意：「账户设置」换了指向，以前指本人那页，现在指当前账户的设置页。

「账号已切换」的提示改成「你已换用其他账号登录，本次操作未生效……」，免得和切换个人账户／团队账户混淆。

团队设置、新建团队与切换账户原来写死在组件里，只有英文；现在进了文案文件 `workspace.json`，中文用户看到中文。删除区常见的拒绝原因也按当前语言显示（`account_deletion_error_*`）。删除确认写全了后果：删除登录账号时团队账户保留，但本人在团队账户（含已退出或已删除的）中发起的对话、生成任务和已发布的作品也会删除；删除团队账户时已发布的作品立即取消发布，删除满 30 天后开始永久清理仍保留的内容。退款政策同样分开写两种删除，不退款的规则不变。行为都没有变，只是说清楚。

「账户设置」页有了自己的浏览器标题，不再沿用「账户名 · 账户」。成员角色在这些页面、工作台首页和邀请页显示为「所有者 / 管理员 / 成员」。

`pnpm check` 新增 `scripts/check-account-wording.mjs`：用户能看到的文字再出现旧叫法就报错，并写明该用什么词。博客与指南正文不在检查范围（这些词在文章里常有别的意思），由作者自己复核。

## 必须执行的动作

1. 跑 `node scripts/check-account-wording.mjs`，把项目自己写的文案按上表改掉。词义不同的（例如「发挥空间」「书房空间布局」、第三方产品名里的 Workspace）或只给管理员看的文字，在 `scripts/check-account-wording.allow.json` 登记文件、原文和原因。
2. 改过模板文案的项目，同步时会在 `apps/web/messages/`、`plugins/*/messages/` 产生冲突：保留项目自己的句子，只把用词换成上表的新叫法。
3. 有中英文之外语言的项目：补新增键的译文，即 `workspace.json` 的 32 个 `workspace_*` 键和 `account.json` 的 4 个 `account_deletion_error_*` 键（`reauth`、`sole_owner`、`not_found`、`permission`）；其他改过的键按新叫法重译，没有删除旧键。删除确认 `account_deletion_intro_*` 的意思也补全了（见概要），不能只换用词。检查只认得中文旧叫法和英文 workspace，其他语言里的旧叫法要自己查。
4. 自己写了导航、页头或菜单的项目：当前账户的设置用 `m.app_workspace_settings()`，本人那页用 `m.app_shell_account_settings()`，不要再自己写「账户设置」；同一个菜单里不能有两个相同的名字。
5. 自己改过 `features/workspace/components.tsx`、`features/deletion/deletion-section.tsx` 或邀请邮件的项目：把写死的文字换成同名文案键。删除、转让、移除成员写全称「团队账户」或「登录账号」。`m.account_deletion_intro_workspace()` 现在要传 `{ name }`（团队名），漏传时类型检查会报错。
6. 项目自己的帮助文档、法律页、客服回信里对这些入口的称呼按上表改。公开页的标题、H1 与网址不用改。
7. 测试里按旧文字断言的改用 `m.<键>()` 或 `message('<键>')`；`node scripts/check-test-copy.mjs` 会指出写死的地方。

8. 接口返回的英文 `message` 也换了叫法，例如 `CREDIT_DEBT` 从「Workspace has unpaid credit debt」变成「Account has unpaid credit debt」，登录、删除、文件、对话与公开接口都有同类变化。错误码、状态码、网址、请求与响应字段、事件名都没变。在项目代码、测试快照和翻译映射里查找按英文原文比较的地方（`git grep -niE "workspace (not found|has unpaid|limit|seats|is read-only|writes|storage)"`），改成按错误码 `code` 判断；有外部调用方的，提醒对方也按错误码判断。

## 配置变更

`template.config.ts` 首页「如何开始」第一步的示例文字不再提「空间」「workspace」。项目自己的 `template.config.ts` 按第 1 条改。

## 数据库变更

无

## 部署顺序

无

## 验证

- 登录后看左侧导航（或顶部链接）与个人菜单：「账户设置」打开当前账户的设置页，「个人资料与安全」打开本人那页，两处名字不同；中英文、手机宽度都看一遍。
- 「个人资料与安全」页底部是「删除登录账号」，团队的「账户设置」页底部是「删除团队账户」。
- 发一封团队邀请邮件，主题和正文写的是「团队账户」。

## 回滚

只回退代码。

## 已知问题

- API 密钥页仍只有中文、注册积分区块仍只有英文，本次只改了其中的叫法。
- 公开页的搜索标题与描述仍写「AI 工作空间」（AI workspace），那是产品类别的说法，已登记为例外。
