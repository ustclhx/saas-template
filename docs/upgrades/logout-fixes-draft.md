---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: false
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。 -->

## 概要

修了退出登录与帐户页的三处问题：

- **顶部布局能退出登录了。** `ui.appLayout: 'topbar'` 的应用区原来没有任何退出入口，用户只能清浏览器数据。现在右上角有账户菜单（账户设置、退出登录），和侧边栏布局底部的菜单是同一个组件（`apps/web/src/features/app-shell/account-menu.tsx`），手机宽度和深浅色都可用。布局改由 `apps/web/src/features/app-shell/layouts.tsx` 的 `APP_LAYOUTS` 登记，`layouts.test.tsx` 会逐个布局打开账户菜单、点退出，漏了退出入口的布局测试失败。
- **退出登录以删掉服务端会话为准。** Better Auth 退出时先读缓存里的会话副本，读失败会跳过删除数据库会话，却仍返回成功、清掉浏览器 Cookie，复制出去的旧 Cookie 仍能用。现在退出由模板自己处理（`packages/auth/src/sign-out-guard.ts`）：先删数据库会话，删成功才清 Cookie 并返回成功，缓存副本清理失败只记日志；数据库删不掉时返回失败、保留 Cookie，页面提示「退出失败」，用户可以再点一次。退出相关日志只记固定错误类型和数据库错误码，不再带含会话令牌的原始异常。前端改为退出成功后才清本地的登录标记。**实际边界**：数据库会话删掉后，应用页面、server function、改资料与其他敏感接口、带页面账号标记的请求都立即拒绝旧 Cookie；但退出前复制出去的完整 Cookie 带着 Better Auth 的签名会话缓存，在缓存有效期（5 分钟）内调用 `/api/auth/get-session` 这类只读接口仍会返回旧用户，到期后也被拒。
- **旧标签页换号后不会把修改写进新账号。** 帐户页在 A 账号打开、另一个标签页换成 B 登录后，旧页面点保存原来会改 B 的资料（删号会删 B）。现在这些写入都带上页面加载时的用户 id：帐户页的资料、语言与时区、发验证邮件、改密码、两步验证、领取注册积分、删号，删除团队空间，以及帐户页和应用区的全局语言菜单（左下角或手机底部）。服务端按数据库里的实时会话核对：未登录或会话已失效返回 401，账号被封禁返回 403，与当前登录的账号不一致返回 409，页面提示「你已登录其他账号，本次操作未生效，请刷新页面查看当前账号。」公开页的语言切换不受影响。另外 `/api/auth/update-user` 现在按数据库实时判断会话（与改密码等一致）。

## 必须执行的动作

1. **只用模板布局与帐户页、没改过下列内容的项目**：无需动作，同步模板即可。
2. **自己写了应用区布局或页头的项目**（不用模板的 `sidebar-layout.tsx` / `topbar-layout.tsx`）：确认前台有退出登录入口。可直接放模板的 `AccountMenu` 组件；自己实现时退出要经 `features/auth/auth-client.ts` 的 `signOut()`，失败时提示 `m.app_shell_sign_out_failed()`。改过 `routes/app/$slug/route.tsx` 布局选择的，把自定义布局登记进 `APP_LAYOUTS`；新增布局取值时还要同步加进 `packages/config/src/template.ts` 的 `uiAppLayouts`（`APP_LAYOUTS` 的类型要求两者一致），`layouts.test.tsx` 会逐个布局检查退出入口。自己的页面显示某个账号的数据、页面上又有全局语言菜单时，用 `features/auth/page-account.ts` 的 `usePageAccount(user.id)` 登记本页账号。
3. **在帐户页加了自己的表单、或在别处复用了帐户页组件的项目**：
   - 帐户页上的组件不能再引入 `authClient`，改用 `accountAuthClient(user.id)`（`features/settings/account-writes.scan.test.ts` 会检查帐户页路由直接引入的组件）。
   - 组件新增了必填参数：`PasswordSection` 的 `user`、`SignupBonusSection` 的 `userId`、`DeletionSection` 的 `accountUserId`；`removeAccount`、`removeWorkspace`、`claimSignupBonus` 调用时要传 `accountUserId`。类型检查会指出漏改的地方。
   - 自己的 server function 也要防旧标签页写错账号时，入参加 `accountUserId`，在处理前调用 `server/account-user.ts` 的 `accountSwitched(context.user.id, data.accountUserId)`（为真时已设 409，返回带 `ACCOUNT_SWITCHED` 的结果），或直接用 `@saas/auth` 的 `assertAccountUser` 抛 409。
   - `saveLanguagePreference` 的入参从语言字符串改为 `{ locale, accountUserId? }`；自己调用它的地方要改。
   - 帐户页的组件会被 `account-writes.test.tsx` 的行为测试覆盖；新增写入入口时照着补一条。
4. **端到端测试里用接口或清 Cookie 代替点击退出的**：可改用 `e2e/fixtures.ts` 的 `signOutFromAccountMenu(page, 显示名)`。它核对退出后会话 Cookie 已清，再把退出前的完整 Cookie 放回，确认应用页面回到登录页、改资料接口返回 401；不断言 `get-session`（见上面的实际边界）。

## 配置变更

无

## 数据库变更

无

## 部署顺序

无

## 验证

- 应用区右上角（顶部布局）或侧边栏底部（侧边栏布局）点账户菜单 → 退出登录，进入登录页；手机宽度同样可用。
- 同一浏览器开两个标签页：一个停在帐户页，另一个退出后换账号登录；回到帐户页改名保存、用左下角语言菜单换语言，都提示账号已切换，新账号的名字和语言不变。
- 顶部布局在手机宽度下打开名字很长的团队空间，空间名截断，右上角账户菜单仍可点开。

## 回滚

只回退代码。

## 已知问题

无
