-- rollback-safe: 只新增两张分站汇总表、一个新表索引与两个可空列（ADD COLUMN IF NOT EXISTS），旧代码不读也不写，原汇总表主键与数据不变
-- 迁移器把全部待跑迁移放进同一个事务：先建新表与新表索引，最后才短暂锁 "user" 与 "organization" 加可空列
SET lock_timeout = '5s';--> statement-breakpoint
SET statement_timeout = '10s';--> statement-breakpoint
CREATE TABLE "metrics_cohort_weekly_site" (
	"cohort_week" date NOT NULL,
	-- squawk-ignore prefer-bigint-over-smallint -- reason: 距注册周的周数，最多约 12 周，与 metrics_cohort_weekly 一致用 smallint
	"week_offset" smallint NOT NULL,
	"site" text NOT NULL,
	-- squawk-ignore prefer-bigint-over-int -- reason: 单周单站注册人数，与 metrics_cohort_weekly 一致用 integer
	"cohort_size" integer NOT NULL,
	-- squawk-ignore prefer-bigint-over-int -- reason: 单周单站留存人数不超过该周注册人数，与 metrics_cohort_weekly 一致用 integer
	"retained" integer NOT NULL,
	"population_digest" text,
	"data_through" timestamp with time zone NOT NULL,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "metrics_cohort_weekly_site_cohort_week_week_offset_site_pk" PRIMARY KEY("cohort_week","week_offset","site")
);
--> statement-breakpoint
CREATE TABLE "metrics_daily_site" (
	"day" date NOT NULL,
	"site" text NOT NULL,
	-- squawk-ignore prefer-bigint-over-int -- reason: 各项计数列与 metrics_daily 保持完全一致的类型
	"registrations" integer NOT NULL,
	-- squawk-ignore prefer-bigint-over-int -- reason: 与 metrics_daily 保持完全一致的类型
	"total_users" integer NOT NULL,
	-- squawk-ignore prefer-bigint-over-int -- reason: 与 metrics_daily 保持完全一致的类型
	"total_workspaces" integer NOT NULL,
	-- squawk-ignore prefer-bigint-over-int -- reason: 与 metrics_daily 保持完全一致的类型
	"paid_workspaces" integer NOT NULL,
	-- squawk-ignore prefer-bigint-over-int -- reason: 与 metrics_daily 保持完全一致的类型
	"snapshot_workspaces" integer,
	-- squawk-ignore prefer-bigint-over-int -- reason: 与 metrics_daily 保持完全一致的类型
	"snapshot_paid_workspaces" integer,
	"mrr_by_currency" jsonb NOT NULL,
	"credits_consumed" bigint NOT NULL,
	-- squawk-ignore prefer-bigint-over-int -- reason: 与 metrics_daily 保持完全一致的类型
	"daily_grant_count" integer DEFAULT 0 NOT NULL,
	"daily_grant_credits" bigint DEFAULT 0 NOT NULL,
	"overage_absorbed" bigint NOT NULL,
	"overage_by_model" jsonb NOT NULL,
	-- squawk-ignore prefer-bigint-over-int -- reason: 与 metrics_daily 保持完全一致的类型
	"text_completed" integer NOT NULL,
	-- squawk-ignore prefer-bigint-over-int -- reason: 与 metrics_daily 保持完全一致的类型
	"text_failed" integer NOT NULL,
	-- squawk-ignore prefer-bigint-over-int -- reason: 与 metrics_daily 保持完全一致的类型
	"text_aborted" integer NOT NULL,
	-- squawk-ignore prefer-bigint-over-int -- reason: 与 metrics_daily 保持完全一致的类型
	"media_succeeded" integer,
	-- squawk-ignore prefer-bigint-over-int -- reason: 与 metrics_daily 保持完全一致的类型
	"media_failed" integer,
	"revenue_one_time" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"revenue_subscription" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"refunds_one_time" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"refunds_subscription" jsonb DEFAULT '{}'::jsonb NOT NULL,
	-- squawk-ignore prefer-bigint-over-int -- reason: 与 metrics_daily 保持完全一致的类型
	"paying_users" integer DEFAULT 0 NOT NULL,
	"credits_granted" bigint DEFAULT 0 NOT NULL,
	-- squawk-ignore prefer-bigint-over-int -- reason: 与 metrics_daily 保持完全一致的类型
	"cohort_activated" integer DEFAULT 0 NOT NULL,
	-- squawk-ignore prefer-bigint-over-int -- reason: 与 metrics_daily 保持完全一致的类型
	"cohort_paid" integer DEFAULT 0 NOT NULL,
	"funnel_through" timestamp with time zone,
	"funnel_digest" text,
	-- squawk-ignore prefer-bigint-over-smallint -- reason: 汇总口径版本号，与 metrics_daily 一致用 smallint
	"metrics_version" smallint DEFAULT 1 NOT NULL,
	"population_digest" text,
	"data_through" timestamp with time zone NOT NULL,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "metrics_daily_site_day_site_pk" PRIMARY KEY("day","site")
);
--> statement-breakpoint
CREATE INDEX "metrics_daily_site_site_day_idx" ON "metrics_daily_site" USING btree ("site","day");--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "site" text;--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN IF NOT EXISTS "site" text;
