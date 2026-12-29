-- rollback-safe: 只给 "user" 加一个带常量默认值的列、新建一张表，旧代码不读也不写
SET lock_timeout = '5s';--> statement-breakpoint
SET statement_timeout = '10s';--> statement-breakpoint
-- 已有账号一律为 false：不自动补发，仍可自己领取
ALTER TABLE "user" ADD COLUMN "signup_bonus_auto_eligible" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- 有的衍生项目已有同名同结构的表，直接沿用
CREATE TABLE IF NOT EXISTS "signup_bonus_ip_claim" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"net_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "signup_bonus_ip_claim_net_time_idx" ON "signup_bonus_ip_claim" USING btree ("net_hash","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "signup_bonus_ip_claim_created_at_idx" ON "signup_bonus_ip_claim" USING btree ("created_at","user_id");
