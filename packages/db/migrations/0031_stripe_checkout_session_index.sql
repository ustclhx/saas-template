-- rollback-safe: 只新增部分索引，旧代码不依赖它，照常读写 webhook_event
SET lock_timeout = '5s';--> statement-breakpoint
SET statement_timeout = '30s';--> statement-breakpoint
-- squawk-ignore require-concurrent-index-creation -- reason: drizzle 迁移在事务内执行无法 CONCURRENTLY；webhook_event 每笔付款事件一行、表小，部分索引只含 Stripe 结账完成通知，构建只扫描一次、数秒内完成；期间新通知写入短暂等待，Stripe 会重投失败的通知
CREATE INDEX "webhook_event_stripe_checkout_session_idx" ON "webhook_event" USING btree (("payload"->'data'->'object'->>'id'),"received_at") WHERE "webhook_event"."provider" = 'stripe' and "webhook_event"."type" = 'checkout.session.completed';
