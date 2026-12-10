-- rollback-safe: 新列都可空或带默认值，旧代码不读也不写；两列整数只加宽，旧代码照常读写（读到的文本由 Drizzle 转回数字）
-- 迁移器把全部待跑迁移放进同一个事务，锁一直持有到提交：先改只有后台读写的汇总表，
-- 把登录要用的 "user" 放到最后，缩短登录等待；失败时整体回滚，可原样重跑。
-- 本地实测 10 万用户整段约 0.3 秒（期间登录读 "user" 要等），单条语句超过 10 秒就放弃，不让登录久等
SET lock_timeout = '5s';--> statement-breakpoint
SET statement_timeout = '10s';--> statement-breakpoint
-- template-contract: 已部署 0.18.0；一天的积分消耗与超额合计可能超过 32 位，两列从 integer 扩成 bigint（改类型按收缩处理，见升级说明）
-- squawk-ignore changing-column-type, prefer-bigint-over-int -- reason: 只把整数扩成 bigint，旧代码读写不受影响，metrics_daily 每天一行、重写很快；两列快照空间数与同表 total_workspaces 一致用 integer，空间数不会接近上限
ALTER TABLE "metrics_daily" ALTER COLUMN "credits_consumed" SET DATA TYPE bigint, ALTER COLUMN "overage_absorbed" SET DATA TYPE bigint, ADD COLUMN "snapshot_workspaces" integer, ADD COLUMN "snapshot_paid_workspaces" integer, ADD COLUMN "funnel_digest" text, ADD COLUMN "population_digest" text;--> statement-breakpoint
-- 已有各天的空间数、付费空间数还没按新名单重算过，正是同一次快照的值
UPDATE "metrics_daily" SET "snapshot_workspaces" = "total_workspaces", "snapshot_paid_workspaces" = "paid_workspaces";--> statement-breakpoint
ALTER TABLE "metrics_cohort_weekly" ADD COLUMN "population_digest" text;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "test_account" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- 已有的内置示例域名账号补标为测试账号（与 @saas/config 的 BUILTIN_TEST_EMAIL_DOMAINS、normalizeEmailDomain 同一规则：
-- 域名去首尾空白、转小写、去一个尾点；配置里的测试域名迁移读不到，见升级说明）。
-- 不计入名单变化后，每日汇总按名单摘要自动重算。
UPDATE "user" SET "test_account" = true
WHERE regexp_replace(lower(btrim(substring("email" from '@([^@]*)$'),
  E' \t\n\x0b\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff')), '\.$', '')
  ~ '(^|\.)(example\.com|example\.net|example\.org|test|example)$';
