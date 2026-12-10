---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: true
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。含必须执行的动作，按不兼容次版本发布。 -->

## 概要

修了退出登录与帐户页的三处问题：

- **顶部布局能退出登录了。** `ui.appLayout: 'topbar'` 的应用区原来没有任何退出入口，用户只能清浏览器数据。现在右上角有账户菜单（账户设置、退出登录），和侧边栏布局底部的菜单是同一个组件（`apps/web/src/features/app-shell/account-menu.tsx`），手机宽度和深浅色都可用，团队名很长时会截断。布局改由 `apps/web/src/features/app-shell/layouts.tsx` 的 `APP_LAYOUTS` 登记，`layouts.test.tsx` 会逐个布局打开账户菜单、点退出，漏了退出入口的布局测试失败。
- **退出登录以删掉服务端会话为准。** Better Auth 原生退出时先读缓存里的会话副本，读失败会跳过删除数据库会话，却仍返回成功、清掉浏览器 Cookie，复制出去的旧 Cookie 仍能用。现在退出由模板自己处理（`packages/auth/src/sign-out-guard.ts`，代替原生退出）：先按会话令牌删一次数据库会话；删成功后清理缓存里的会话副本（清理失败只记日志，不影响退出），再清 Cookie 并返回成功；数据库删不掉时返回失败、保留 Cookie，页面提示「退出失败」，用户可以再点一次。退出相关日志只记固定错误类型和数据库错误码，不带含会话令牌的原始异常。前端改为退出成功后才清本地的登录标记。**实际边界**：退出后，应用页面和所有写入（server function、改资料与其他敏感接口、带页面账号标记的请求）立即拒绝旧会话；默认的 `/api/auth/get-session` 在签名会话缓存有效期（5 分钟）内仍可能返回旧会话信息，到期后也返回空。会话缓存就是为了不每次查库，这一点有意保留。
- **旧标签页换号后不会把修改写进新账号。** 帐户页在 A 账号打开、另一个标签页换成 B 登录后，旧页面点保存原来会改 B 的资料（删号会删 B）。现在这些写入都带上页面加载时的用户 id：帐户页的资料、语言与时区、发验证邮件、改密码、两步验证、领取注册积分、删号，删除团队空间，以及帐户页和应用区的全局语言菜单（左下角或手机底部）。与当前登录的账号不一致时返回 409，页面提示「你已登录其他账号，本次操作未生效，请刷新页面查看当前账号。」会话缺失或封禁时各入口的表现：帐户页的 Better Auth 写入和全局语言菜单返回 401（会话失效）或 403（被封禁），页面提示后保持原状态，语言不切换；删号、删除团队空间和领取注册积分按原有逻辑转到登录页。公开页的语言切换不带账号标记，未登录时照常切换。`/api/auth/update-user` 现在按数据库实时判断会话（与改密码等一致）。
- 语言菜单（`@saas/ui` 的 `LanguageMenu`，前台与后台共用）选择后总会收起：原来切换失败时菜单仍展开，盖住旁边的失败提示。桌面浮动语言菜单的失败提示限制了宽度、加了底色，并带关闭按钮：窄桌面上提示仍会浮在左侧表单之上，关掉后下面的内容即可点击。应用区的写入请求（POST，如 server function）不再按当前账号的语言改浏览器的语言 Cookie。语言 Cookie 是各标签页共用的，另一标签页打开页面时仍会改它；所以「账号已切换」等提示和关闭按钮按本页渲染时的语言显示（`features/i18n/page-locale.ts` 的 `usePageLocale()`）。旧页面上其余随后重新渲染的文字仍可能变成新账号的语言，刷新页面即恢复。
- 删除账号 / 团队空间区块自己的标题、说明和按钮，以及团队设置页上「删除团队空间」的链接，改为中英文文案键（`account_deletion_*`），中文界面按中文显示；服务端返回的拒绝原因（如需要重新登录）仍是英文。

可选：端到端测试里用接口或清 Cookie 代替点击退出的，可改用 `e2e/fixtures.ts` 的 `signOutFromAccountMenu(page, 显示名)`。它核对退出后会话 Cookie 已清，再把退出前的完整 Cookie 放回，确认应用页面回到登录页、改资料接口返回 401；不断言 `get-session`（见上面的实际边界）。

## 必须执行的动作

1. **自己调用 `saveLanguagePreference` 的项目**（模板里的调用已改好）：入参从语言字符串改为对象 `{ locale, accountUserId? }`，例如 `saveLanguagePreference({ data: { locale } })`；在显示某个账号数据的页面上调用时带上该账号的 `accountUserId`。返回值可能是 `{ ok: false, code }`（`ACCOUNT_SWITCHED`、`SESSION_REQUIRED`、`USER_BANNED`），此时不要切换本地语言。入参已声明为对象类型，旧的字符串写法在 `pnpm typecheck` 时报错（`preference.types.test.ts` 守着）；同步后跑一次类型检查即可找出全部漏改的调用。
2. **自己写了应用区布局或页头的项目**（不用模板的 `sidebar-layout.tsx` / `topbar-layout.tsx`）：确认前台有退出登录入口。可直接放模板的 `AccountMenu` 组件；自己实现时退出要经 `features/auth/auth-client.ts` 的 `signOut()`，失败时提示 `m.app_shell_sign_out_failed()`。改过 `routes/app/$slug/route.tsx` 布局选择的，把自定义布局登记进 `APP_LAYOUTS`；新增布局取值时还要同步加进 `packages/config/src/template.ts` 的 `uiAppLayouts`（`APP_LAYOUTS` 的类型要求两者一致），`layouts.test.tsx` 会逐个布局检查退出入口。自己的页面不在模板帐户页或应用区布局内、又显示某个账号的数据且页面上有全局语言菜单时，用 `features/auth/page-account.ts` 的 `usePageAccount(user.id)` 登记本页账号；在模板布局内的子页不必再登记（重复登记也无妨，子页卸载不影响外层布局的登记）。
3. **在帐户页加了自己的表单、或在别处复用了帐户页组件的项目**：
   - 帐户页上的组件不能再引入 `authClient`，改用 `accountAuthClient(user.id)`（`features/settings/account-writes.scan.test.ts` 会检查帐户页路由直接引入的组件）。
   - 组件新增了必填参数：`PasswordSection` 的 `user`、`SignupBonusSection` 的 `userId`、`DeletionSection` 的 `accountUserId`；`removeAccount`、`removeWorkspace`、`claimSignupBonus` 调用时要传 `accountUserId`。类型检查会指出漏改的地方。
   - 自己的 server function 也要防旧标签页写错账号时，入参加 `accountUserId`，在处理前调用 `server/account-user.ts` 的 `accountSwitched(context.user.id, data.accountUserId)`（为真时已设 409，返回带 `ACCOUNT_SWITCHED` 的结果），或直接用 `@saas/auth` 的 `assertAccountUser` 抛 409。新增写入入口时在 `account-writes.test.tsx` 照着补一条。
   - 测试里按英文定位删除区块文字（如 `'Delete account'`、`'Type DELETE to confirm'`）的，改用文案键 `account_deletion_*`。

## 配置变更

无

## 数据库变更

无

## 部署顺序

无

## 验证

- 应用区右上角（顶部布局）或侧边栏底部（侧边栏布局）点账户菜单 → 退出登录，进入登录页；手机宽度同样可用。
- 同一浏览器开两个标签页：一个停在帐户页，另一个退出后换账号登录；回到帐户页改名保存、用左下角语言菜单换语言，都提示账号已切换，新账号的名字和语言不变。
- 同样两个标签页，另一个只退出不再登录；回到帐户页用语言菜单换语言，提示会话已过期，页面语言不变。
- 顶部布局在手机宽度下打开名字很长的团队空间，空间名截断，右上角账户菜单仍可点开。

## 回滚

只回退代码。

## 已知问题

无
