import { defaultLanguageModelFactory, type TextModelEnv } from '@saas/ai'
import { createCloudflareDatabase, createCloudflareRateLimiter } from '@saas/platform/cloudflare'
import type { RateLimitCounter } from '@saas/platform/cloudflare/rate-limit-counter'
import templateConfig from '../../../../template.config.ts'
import { agentsConfig } from './config.ts'
import type { AgentTurnDeps } from './runner.ts'
import { createSpikeModel } from './spike-model.ts'

// Durable Object 内的依赖装配（openspec add-ai-agents 任务 4.3）。实例不在 web 的请求运行时中，
// 由实例从绑定创建一次并放在实例字段；不放模块级变量（决策 11）。

/** 实例用到的绑定与变量（web wrangler 中已声明，类型见 apps/web/src/env.d.ts） */
export interface AgentEnv extends TextModelEnv {
  readonly HYPERDRIVE: Hyperdrive
  readonly HYPERDRIVE_CACHED: Hyperdrive
  readonly RATE_LIMITER?: DurableObjectNamespace<RateLimitCounter>
  readonly AI?: unknown
  readonly SENTRY_ENVIRONMENT?: string
  /** 仅本地开发：`1` 时所有 agent 轮次改用脚本化测试替身模型（不访问外部服务，用于 e2e） */
  readonly AGENTS_SCRIPTED_MODEL?: string
}

/**
 * 空闲多少秒后断开数据库连接。实例在事件之间不回收连接，打开的连接会占用数据库连接数并让实例最长
 * 15 分钟不能休眠；取值小于休眠前的 10 秒空闲
 * （https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/ ，2026-12-25 核对）。
 */
const DB_IDLE_TIMEOUT_SECONDS = 5

export function createAgentTurnDeps(
  env: AgentEnv,
  captureError: AgentTurnDeps['captureError'],
): AgentTurnDeps {
  const db = createCloudflareDatabase(env, { idle_timeout: DB_IDLE_TIMEOUT_SECONDS }).business()
  const modelEnv: TextModelEnv = {
    ...env,
    // 与 web 运行时一致：Cloudflare 默认经 AI Gateway 出站
    AI_TEXT_EGRESS: env.AI_TEXT_EGRESS ?? 'gateway',
  }
  return {
    db,
    rateLimiter: createCloudflareRateLimiter(env.RATE_LIMITER),
    pastDueGraceDays: templateConfig.billing.pastDueGraceDays,
    workersAi: env.AI !== undefined,
    multiTenant: templateConfig.tenancy.multiTenant,
    overage: templateConfig.billing.overage,
    failedReplyRefund: templateConfig.ai.text.failedReplyRefund,
    maxSteps: agentsConfig.maxSteps,
    maxTurnCredits: agentsConfig.maxTurnCredits,
    languageModel:
      env.SENTRY_ENVIRONMENT === 'development' && env.AGENTS_SCRIPTED_MODEL === '1'
        ? () => createSpikeModel()
        : (model) => defaultLanguageModelFactory(model, modelEnv),
    captureError,
  }
}
