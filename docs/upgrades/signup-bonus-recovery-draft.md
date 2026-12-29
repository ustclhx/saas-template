---
version: <由协调者发版时确定>
previous: <上一模板版本>
date: YYYY-MM-DD
breaking: true
---

<!-- 发布时并入 <version>.md，填写版本号、previous 与日期，更新索引。不兼容，按规则至少提升 MINOR。 -->

## 概要

### 新用户的注册积分不再漏发，同一网络限领份数

- 发生了什么：以前注册积分只在个别登录方式上自动发；发放时出一次错，用户就登录不了，或之后也不会再补。
- 现在：邮箱已验证的新用户，不论用哪种方式登录，登录后都会自动到账；这次没发成，下次登录补上。发放出错不再影响登录。
- 登录途中关掉页面或断网，服务端照样在后台处理完。
- 同一网络 30 天内默认最多发 3 份，后台「运行时设置」可改，留空为不限。没有这项限制的站点升级后就会开始限制。
- 升级前注册的账号不会自动补发，没领过的仍可在「个人资料与安全」页自己领。
- 账户页的注册积分区块：领过的显示已到账数额，不再有领取按钮；文字改为跟随页面语言。未验证时按钮叫「发送验证邮件」，与上方邮箱验证区块同名，自己写的浏览器测试要先限定区块再点。
- 隐私政策新增一条：为防止重复领取，保留网段的编码 35 天。

## 必须执行的动作

1. 先核对可信代理，再部署。网站放在反向代理后面时，`TRUSTED_PROXY_CIDRS` 必须列出真实代理的确切地址，否则全站访客会被算成同一个网络，发完 3 份就没人能领到。做法见 [代理接入](../runbooks/selfhost-proxy.md)；不能马上配好的，部署后立即在后台「运行时设置」把「同一网络的注册赠送份数」留空；部署到留空之间登录、因份数已满没领到的新用户，之后不会自动补，要自己到「个人资料与安全」页领取。（适用：target=selfhost）
2. 改过 `createAuth` 或 `createWebAuth`、用到 `onEmailVerified` 的项目：这个参数已删除。把自己加的奖励移到 `apps/web/src/server/auth.ts` 的登录后统一处理里，不要写回认证钩子。那里的处理每个新账号可能执行多次，自己的奖励要能重复执行而不重复发。
3. 项目里已经有注册积分补发、同网络限领或 `signup_bonus_ip_claim` 表的：只保留模板这一套，删掉自己的表定义和发放逻辑，改用 `@saas/db` 导出的 `signupBonusIpClaim`；自己的份数设置改填到 `billing.signupBonusPerNetwork`（不接受 0，停发请把 `billing.signupBonusCredits` 设为 0）。
4. 改过隐私政策的项目：把 `apps/web/content/legal/` 中英文的「注册积分防滥用」一条合入自己的版本。注册赠送为 0 的站点不用加。

## 配置变更

- 新增运行时设置 `billing.signupBonusPerNetwork`：1–10000 的整数或 `null`（不限），默认 3。后台「运行时设置」和 Admin MCP 的 `settings.set` 都能改。
- 网段编码的密钥由已有的 `BETTER_AUTH_SECRET` 派生，不新增密钥；更换它会让同网络计数重新开始。
- 每日 04:00 的计费触发器多一个清理任务 `signup_bonus_ip_claim_cleanup`，不新增 Cron。
- 认证：`createAuth` 的 `onEmailVerified` 换成 `onAccountActive`；`createWebAuth` 新增 `background`。

## 数据库变更

### 0037_recover_signup_bonus

- 类别：扩展
- 兼容上一版本代码：是
- 锁表与耗时：给 `user` 加一个带常量默认值的列，不改写已有行，短暂锁表，通常 1 秒内完成；新建一张空表与两个索引。等锁超过 5 秒或单条语句超过 10 秒，整批回滚，可重跑
- 回滚：只回退代码，保留新列与新表，旧代码不读写它们

`user.signup_bonus_auto_eligible`：已有账号都是 false，新注册的为 true。新旧版本并存时由旧版本建的账号是 false，不会自动补，可以自己领。`signup_bonus_ip_claim` 已存在时沿用原表，列须与模板一致（`user_id`、`net_hash`、`created_at`）。

## 部署顺序

无特殊顺序，按平时流程发布，迁移先于代码执行。

## 验证

- 本地：`pnpm --filter @saas/billing exec vitest run --project postgres src/signup.postgres.test.ts`，以及 `pnpm --filter @saas/web exec vitest run --project integration test/signup-bonus.test.ts`。
- 部署后：用一个新邮箱注册并验证，账户页的注册积分区块显示已到账；到数据库核对 `session.ip_address` 是访客的公网地址，不是代理地址。

## 回滚

只回退代码。已发的积分和网段记录都保留，不影响旧版本。要立刻放开同网络限制，在后台把份数留空即可，不用回滚。

## 已知问题

- 用户在登录请求没走完时关掉页面，服务端会在后台继续处理完；平台限时内没做完的，下次登录补上。
