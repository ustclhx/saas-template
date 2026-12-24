import { getCreditBalance } from '@saas/credits'
import { aiAgentTurn, type Database, scoped } from '@saas/db'
import { and, desc, eq, type SQL } from 'drizzle-orm'
import { toTurnView } from './turns.ts'

/** 对话页带回的最近轮次数（回答下方的本轮摘要） */
const TURN_LIMIT = 50

export const turnFields = {
  id: aiAgentTurn.id,
  conversationId: aiAgentTurn.conversationId,
  status: aiAgentTurn.status,
  steps: aiAgentTurn.steps,
  creditsCharged: aiAgentTurn.creditsCharged,
  modelKey: aiAgentTurn.modelKey,
  errorCode: aiAgentTurn.errorCode,
  toolCalls: aiAgentTurn.toolCalls,
}

/**
 * 一个对话的最近轮次（时间正序）与当前可用余额。
 * 先读轮次、读完再读余额，不能并行：页面看到「已结算」就停止补读，此时余额必须已是结算后的。
 */
export async function conversationTurns(
  db: Database,
  owner: { workspaceId: string; userId: string; conversationId: string },
) {
  const rows = await scoped(db, owner.workspaceId)
    .select(aiAgentTurn, {
      fields: turnFields,
      where: and(
        eq(aiAgentTurn.userId, owner.userId),
        eq(aiAgentTurn.conversationId, owner.conversationId),
      ) as SQL,
    })
    .orderBy(desc(aiAgentTurn.id))
    .limit(TURN_LIMIT)
  const balance = await getCreditBalance(db, owner.workspaceId)
  return { turns: rows.reverse().map(toTurnView), balance: Math.floor(balance.available) }
}
