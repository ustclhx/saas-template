import { beforeEach, describe, expect, it, vi } from 'vitest'
import { checkConversationAccess } from '../src/core/conversation.ts'
import { AgentConversation } from '../src/worker/agent.ts'
import { createAgentTurnDeps } from '../src/worker/deps.ts'

// 核对空间成员资格的顺序与范围。SDK 换成替身：只保留连接、历史、确认状态与广播，
// 收到的消息直接改写历史或确认状态，据此判断消息有没有交给 SDK。

vi.mock('../src/core/conversation.ts', () => ({ checkConversationAccess: vi.fn() }))
vi.mock('../src/worker/deps.ts', () => ({ createAgentTurnDeps: vi.fn(() => ({ db: {} })) }))
vi.mock('../src/worker/services.ts', () => ({ createToolServices: () => ({}) }))
vi.mock('@sentry/cloudflare', () => ({ captureException: vi.fn() }))
vi.mock('@cloudflare/ai-chat', () => ({
  AIChatAgent: class {
    connections: FakeConnection[] = []
    messages: unknown[] = []
    approval = 'requested'
    onMessage: unknown
    ctx: unknown
    constructor(ctx: unknown) {
      this.ctx = ctx
      this.onMessage = async (_connection: FakeConnection, raw: string) => {
        const event = JSON.parse(raw)
        if (event.approved === undefined) this.messages = [...this.messages, event]
        else this.approval = event.approved ? 'approved' : 'denied'
      }
    }
    getConnections() {
      return this.connections.filter(({ readyState }) => readyState === WebSocket.OPEN)
    }
    async persistMessages(messages: unknown[]) {
      this.messages = messages
      for (const connection of this.getConnections()) connection.received.push(messages)
    }
  },
}))

class FakeConnection {
  readyState: number = WebSocket.OPEN
  closed: number | undefined
  received: unknown[] = []
  id: string
  constructor(id: string) {
    this.id = id
  }
  close(code: number) {
    this.readyState = WebSocket.CLOSING
    this.closed = code
  }
}

interface Instance {
  connections: FakeConnection[]
  messages: unknown[]
  approval: string
  onMessage(connection: FakeConnection, message: string): Promise<void>
  persistMessages(messages: unknown[]): Promise<void>
}

const check = vi.mocked(checkConversationAccess)
const allowed = { kind: 'ok' } as Awaited<ReturnType<typeof checkConversationAccess>>

function instance(...connections: FakeConnection[]) {
  const ctx = {
    id: { name: 'c1' },
    storage: { kv: { get: () => ({ userId: 'u1', workspaceId: 'w1' }) } },
  }
  const Conversation = AgentConversation as unknown as new (ctx: unknown, env: unknown) => Instance
  const agent = new Conversation(ctx, {})
  agent.connections = connections
  return agent
}

beforeEach(() => {
  check.mockReset()
  vi.mocked(createAgentTurnDeps).mockClear()
})

const FAILURES = [
  ['资格不通过', 1008, () => check.mockResolvedValue({ kind: 'denied' })],
  ['查库失败', 1013, () => check.mockRejectedValue(new Error('database unavailable'))],
] as const

describe('收到的消息', () => {
  it.each(FAILURES)('%s：连续两条都不交给 SDK', async (_name, code, fail) => {
    fail()
    for (const second of [{ id: 'm2' }, { approved: true }]) {
      const connection = new FakeConnection('a')
      const agent = instance(connection)
      await Promise.all([
        agent.onMessage(connection, JSON.stringify({ id: 'm1' })),
        agent.onMessage(connection, JSON.stringify(second)),
      ])
      expect(connection.closed).toBe(code)
      expect(agent.messages).toEqual([])
      expect(agent.approval).toBe('requested')
    }
  })

  it('资格通过：每条各核对一次，按顺序处理', async () => {
    check.mockResolvedValue(allowed)
    const connection = new FakeConnection('a')
    const agent = instance(connection)
    await Promise.all([
      agent.onMessage(connection, JSON.stringify({ id: 'm1' })),
      agent.onMessage(connection, JSON.stringify({ id: 'm2' })),
      agent.onMessage(connection, JSON.stringify({ approved: true })),
    ])
    expect(check).toHaveBeenCalledTimes(3)
    expect(agent.messages).toEqual([{ id: 'm1' }, { id: 'm2' }])
    expect(agent.approval).toBe('approved')
    expect(connection.closed).toBeUndefined()
    // 每次新建数据库客户端都会多占一条连接，同一实例只能建一次
    expect(createAgentTurnDeps).toHaveBeenCalledTimes(1)
  })
})

describe('主动写回', () => {
  it.each(FAILURES)('%s：只关闭核对开始时已打开的连接', async (_name, code, fail) => {
    fail()
    const [before, during] = [new FakeConnection('a'), new FakeConnection('b')]
    const agent = instance(before)
    const saved = agent.persistMessages(['reply'])
    agent.connections.push(during)
    await saved
    expect(check).toHaveBeenCalledTimes(1)
    expect(before.closed).toBe(code)
    expect(before.received).toEqual([])
    expect(during.closed).toBeUndefined()
    expect(during.received).toEqual([['reply']])
    expect(agent.messages).toEqual(['reply'])
  })

  it('没有连接时不查库，照常保存', async () => {
    const agent = instance()
    await agent.persistMessages(['reply'])
    expect(check).not.toHaveBeenCalled()
    expect(agent.messages).toEqual(['reply'])
  })
})
