-- rollback-safe: 只新增带默认值或可空的列，旧代码不读也不写它们；补标只改新列
SET lock_timeout = '5s';--> statement-breakpoint
SET statement_timeout = '30s';--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "test_account" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "metrics_daily" ADD COLUMN "population_digest" text;--> statement-breakpoint
-- 已有的内置示例域名账号补标为测试账号（与 @saas/config 的 BUILTIN_TEST_EMAIL_DOMAINS 同一规则；
-- 配置里的测试域名迁移读不到，见升级说明）。不计入名单变化后，每日汇总按名单摘要自动重算。
UPDATE "user" SET "test_account" = true
WHERE lower(substring("email" from '@([^@]*)$')) ~ '(^|\.)(example\.com|example\.net|example\.org|test|example)$';
