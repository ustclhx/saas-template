import { createExecutionContext, createMessageBatch, env, getQueueResult } from 'cloudflare:test'
import type { WorkflowStep as CloudflareStep } from 'cloudflare:workers'
import { NonRetryableError as CloudflareNonRetryableError } from 'cloudflare:workflows'
import { describe, expect, it, vi } from 'vitest'
import {
  classifyKvError,
  cloudflareTransactionalEnqueue,
  createCloudflareBackgroundTasks,
  createCloudflareKv,
  createCloudflareQueue,
  createCloudflareQueueBatch,
  createCloudflareRequestMetadata,
  createCloudflareScheduler,
  createCloudflareWorkflow,
  createCloudflareWorkflowStep,
} from '../src/cloudflare/index.ts'
import { isWorkflowInstanceMissing, NonRetryableError, requireCapability } from '../src/index.ts'

describe('Cloudflare capability adapters', () => {
  it('preserves queue delivery ids, per-message retry/ack and producer delays', async () => {
    const batch = createMessageBatch('email', [
      { id: 'ack-id', timestamp: new Date(), body: { kind: 'ack' }, attempts: 1 },
      { id: 'retry-id', timestamp: new Date(), body: { kind: 'retry' }, attempts: 3 },
    ])
    const adapted = createCloudflareQueueBatch(batch)
    expect(adapted.messages).toBe(batch.messages)
    adapted.messages[0]?.ack()
    adapted.messages[1]?.retry({ delaySeconds: 120 })
    const result = await getQueueResult(batch, createExecutionContext())
    expect(result.explicitAcks).toEqual(['ack-id'])
    expect(result.retryMessages).toEqual([{ msgId: 'retry-id' }])
    const binding = {
      send: vi.fn(async () => ({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } })),
      sendBatch: vi.fn(async () => ({
        metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      })),
    }
    const producer = createCloudflareQueue(binding)
    await producer.send({ kind: 'one' }, { delaySeconds: 30 })
    const messages = [{ body: { kind: 'two' }, delaySeconds: 60 }]
    await producer.sendBatch(messages)
    expect(binding.send).toHaveBeenCalledWith({ kind: 'one' }, { delaySeconds: 30 })
    expect(binding.sendBatch).toHaveBeenCalledWith(messages)
    expect(cloudflareTransactionalEnqueue().available).toBe(false)
  })

  it('normalizes workflow state and surfaces missing instances and terminal events', async () => {
    let state: InstanceStatus = { status: 'complete', output: { taskId: 'task' } }
    const sendEvent = vi.fn(async () => {})
    const instance = {
      id: 'task',
      status: async () => state,
      sendEvent,
      terminate: vi.fn(async () => {}),
    } as unknown as WorkflowInstance
    const binding = { create: vi.fn(async () => instance), get: vi.fn(async () => instance) }
    const workflow = createCloudflareWorkflow(binding)
    const handle = await workflow.create({ id: 'task', params: { taskId: 'task' } })
    expect(binding.create).toHaveBeenCalledWith({ id: 'task', params: { taskId: 'task' } })
    expect(await handle.status()).toEqual({ status: 'completed', output: { taskId: 'task' } })
    await expect(handle.sendEvent({ type: 'media-done', payload: null })).rejects.toMatchObject({
      code: 'WORKFLOW_TERMINAL',
    })
    expect(sendEvent).not.toHaveBeenCalled()
    state = { status: 'errored', error: { name: 'Error', message: 'failed' } }
    expect((await handle.status()).status).toBe('failed')
    state = { status: 'waiting' }
    await handle.sendEvent({ type: 'media-done', payload: { ready: true } })
    expect(sendEvent).toHaveBeenCalledWith({ type: 'media-done', payload: { ready: true } })
    // 句柄存在但状态 unknown：状态不明，不当成实例不存在（不能据此退款）
    state = { status: 'unknown' }
    await expect(workflow.get('missing')).rejects.toMatchObject({ code: 'WORKFLOW_UNKNOWN_STATUS' })
    await expect(isWorkflowInstanceMissing(workflow, 'missing')).rejects.toMatchObject({
      code: 'WORKFLOW_UNKNOWN_STATUS',
    })
  })

  it('只把绑定的 instance.not_found 归为实例不存在；权限错误与超时原样抛出', async () => {
    const failing = (error: Error) =>
      createCloudflareWorkflow({
        create: vi.fn(),
        get: vi.fn(async () => {
          throw error
        }),
      } as unknown as Parameters<typeof createCloudflareWorkflow>[0])
    for (const message of [
      'WorkflowError: (instance.not_found) Instance not found',
      'instance.not_found',
    ]) {
      await expect(failing(new Error(message)).get('missing')).rejects.toMatchObject({
        code: 'WORKFLOW_NOT_FOUND',
      })
      expect(await isWorkflowInstanceMissing(failing(new Error(message)), 'missing')).toBe(true)
    }
    const denied = failing(new Error('Authentication error'))
    await expect(isWorkflowInstanceMissing(denied, 'task')).rejects.toThrow('Authentication error')
    const running = createCloudflareWorkflow({
      create: vi.fn(),
      get: vi.fn(async () => ({ id: 'task', status: async () => ({ status: 'running' }) })),
    } as unknown as Parameters<typeof createCloudflareWorkflow>[0])
    expect(await isWorkflowInstanceMissing(running, 'task')).toBe(false)
    await expect(
      isWorkflowInstanceMissing({ get: () => new Promise(() => {}) }, 'task', 5),
    ).rejects.toThrow('Workflow lookup timed out')
  })

  it('treats terminate of an instance that already finished as done, and rethrows otherwise', async () => {
    let state: InstanceStatus = { status: 'running' }
    const raced = new Error(
      'WorkflowError: (instance.cannot_terminate) Cannot terminate instance since its on a finite state',
    )
    const instance = {
      id: 'task',
      status: async () => state,
      sendEvent: vi.fn(),
      terminate: vi.fn(async () => {
        throw raced
      }),
    } as unknown as WorkflowInstance
    const handle = await createCloudflareWorkflow({
      create: vi.fn(),
      get: vi.fn(async () => instance),
    }).get('task')
    // 调用方读到 running 后实例自行结束，terminate 才抛错
    state = { status: 'complete' }
    await expect(handle.terminate()).resolves.toBeUndefined()
    state = { status: 'running' }
    await expect(handle.terminate()).rejects.toBe(raced)
  })

  it('converts step retry/timeout milliseconds and the shared non-retryable signal', async () => {
    const doStep = vi.fn(
      async (_name: string, configOrCallback: unknown, callback?: () => Promise<unknown>) =>
        (typeof configOrCallback === 'function'
          ? configOrCallback
          : (callback as () => Promise<unknown>))(),
    )
    const sleep = vi.fn(async () => {})
    const event = { type: 'media-done', timestamp: new Date(), payload: { ready: true } }
    const waitForEvent = vi.fn(async () => event)
    const step = createCloudflareWorkflowStep({
      do: doStep,
      sleep,
      waitForEvent,
    } as unknown as CloudflareStep)
    expect(
      await step.do(
        'submit',
        { retries: { limit: 3, delayMs: 10_000, backoff: 'exponential' }, timeoutMs: 120_000 },
        async () => ({ jobId: 'job' }),
      ),
    ).toEqual({ jobId: 'job' })
    expect(doStep).toHaveBeenCalledWith(
      'submit',
      { retries: { limit: 3, delay: 10_000, backoff: 'exponential' }, timeout: 120_000 },
      expect.any(Function),
    )
    await step.sleep('poll', 30_000)
    expect(sleep).toHaveBeenCalledWith('poll', 30_000)
    expect(await step.waitForEvent('result', { type: 'media-done', timeoutMs: 900_000 })).toEqual(
      event,
    )
    expect(waitForEvent).toHaveBeenCalledWith('result', { type: 'media-done', timeout: 900_000 })
    const failure = step.do('fail', async () => {
      throw new NonRetryableError('stop')
    })
    await expect(failure).rejects.toMatchObject({ name: 'NonRetryableError', message: 'stop' })
    await expect(failure).rejects.toBeInstanceOf(NonRetryableError)
  })

  it('restores the shared non-retryable error and its code after the engine copies the rejection', async () => {
    // 模拟 CF 引擎：回调异常经 RPC 复制后只剩 name/message，再由 do() 拒绝。
    const engineErrors: unknown[] = []
    const copy = (error: unknown) => {
      engineErrors.push(error)
      const { name, message } = error as Error
      return Object.assign(new Error(message), { name })
    }
    const step = createCloudflareWorkflowStep({
      async do(_name: string, configOrCallback: unknown, callback?: () => Promise<unknown>) {
        try {
          return await (callback ?? (configOrCallback as () => Promise<unknown>))()
        } catch (error) {
          throw copy(error)
        }
      },
    } as unknown as CloudflareStep)
    const failure = step.do('submit', { retries: { limit: 2, delayMs: 10_000 } }, async () => {
      throw Object.assign(
        new NonRetryableError('Workers AI image generation failed (AiError 8007)'),
        { code: 'WORKERS_AI_GENERATION_FAILED' },
      )
    })
    const error = await failure.catch((e: unknown) => e)
    expect(error).toBeInstanceOf(NonRetryableError)
    expect(error).toMatchObject({
      code: 'WORKERS_AI_GENERATION_FAILED',
      message: 'Workers AI image generation failed (AiError 8007)',
    })
    // 引擎仍收到原生不可重试信号；其 rejection 作为 cause 供观测按 do 关联。
    expect(engineErrors[0]).toBeInstanceOf(CloudflareNonRetryableError)
    expect(engineErrors[0]).not.toHaveProperty('code')
    expect((error as Error).cause).toMatchObject({ name: 'NonRetryableError' })
    expect((error as Error).cause).not.toBeInstanceOf(NonRetryableError)

    // 重放时引擎直接拒绝而不执行回调：无原错误可还原，原样传播。
    const replayed = new Error('replayed engine failure')
    const replay = createCloudflareWorkflowStep({
      do: async () => {
        throw replayed
      },
    } as unknown as CloudflareStep)
    await expect(replay.do('submit', async () => null)).rejects.toBe(replayed)
  })

  it('classifies a step failure before choosing what the engine stores, and restores it on replay', async () => {
    const detail = 'fixture-detail'
    const databaseError = Object.assign(new Error(detail), {
      query: detail,
      params: [detail],
      cause: { code: '23505' },
    })
    let stored = { name: '', message: '' }
    const engine = (replaying: boolean) =>
      createCloudflareWorkflowStep({
        async do(_name: string, callback: () => Promise<unknown>) {
          try {
            if (!replaying) return await callback()
          } catch (error) {
            const { name, message } = error as Error
            stored = { name, message }
          }
          throw Object.assign(new Error(stored.message), { name: stored.name })
        },
      } as unknown as CloudflareStep)
    const attempt = (replaying: boolean, error: unknown) =>
      engine(replaying)
        .do('fixture', async () => {
          throw error
        })
        .catch((caught: unknown) => caught)

    const stop = Object.assign(new NonRetryableError(detail, { cause: databaseError }), {
      code: 'FIXTURE_STOP',
    })
    for (const replaying of [false, true]) {
      const failure = await attempt(replaying, stop)
      expect(failure).toBeInstanceOf(NonRetryableError)
      expect(failure).toMatchObject({ code: 'FIXTURE_STOP', message: 'database_error 23505' })
    }
    expect(stored.name).toBe('NonRetryableError')
    expect(stored.message).not.toContain(detail)

    expect(await attempt(false, databaseError)).not.toBeInstanceOf(NonRetryableError)
    expect(stored.message).toBe('database_error 23505')
    expect(stored.name).not.toBe('NonRetryableError')
  })

  it('keeps deployed UTC cron time and runs independent handlers even if one fails', async () => {
    const scheduler = createCloudflareScheduler({
      crons: ['0 4 * * *'],
      health: async () => ({ status: 'up', lastCronAt: '2026-10-12T04:00:00.000Z' }),
    })
    const definition = {
      id: 'first',
      cron: '0 4 * * *',
      timeZone: 'UTC',
      missedRun: 'skip',
    } as const
    scheduler.register(definition, async () => {
      throw new Error('maintenance failed')
    })
    const independent = vi.fn(async () => {})
    scheduler.register({ ...definition, id: 'second' }, independent)
    const at = Date.parse('2026-10-12T04:00:00.000Z')
    await expect(scheduler.scheduled({ cron: definition.cron, scheduledTime: at })).rejects.toThrow(
      AggregateError,
    )
    expect(independent).toHaveBeenCalledWith({ scheduledAt: new Date(at) })
    expect(() =>
      scheduler.register(
        { ...definition, id: 'unsupported', timeZone: 'Asia/Taipei' },
        independent,
      ),
    ).toThrow(expect.objectContaining({ code: 'SCHEDULE_UNSUPPORTED' }))
    expect(() =>
      scheduler.register({ ...definition, id: 'catch-up', missedRun: 'once' }, independent),
    ).toThrow(expect.objectContaining({ code: 'SCHEDULE_UNSUPPORTED' }))
    expect(await scheduler.health()).toEqual({
      status: 'up',
      lastCronAt: '2026-10-12T04:00:00.000Z',
    })
  })

  it('uses native KV text/JSON and preserves its minimum TTL', async () => {
    const kv = createCloudflareKv(env.CACHE as KVNamespace)
    await kv.put('platform-json', JSON.stringify({ enabled: true }), { expirationTtl: 1 })
    expect(await kv.get<{ enabled: boolean }>('platform-json', 'json')).toEqual({ enabled: true })
    expect(await kv.get('platform-json')).toBe('{"enabled":true}')
    await kv.delete('platform-json')
    expect(await kv.get('platform-json')).toBeNull()
  })

  it('classifies KV write failures into transient, same-key and non-retryable', () => {
    expect(classifyKvError(new Error('KV PUT failed: 429 Too Many Requests'))).toEqual({
      category: 'sameKeyRateLimit',
      code: '429',
    })
    expect(classifyKvError(new Error('KV DELETE failed: 503 Service Unavailable'))).toEqual({
      category: 'transient',
      code: '503',
    })
    expect(classifyKvError(new Error('Network connection lost.'))).toEqual({
      category: 'transient',
      code: 'network',
    })
    expect(classifyKvError(new Error('internal error; reference = x'))).toMatchObject({
      category: 'transient',
    })
    expect(
      classifyKvError(new Error('KV PUT failed: 414 UTF-8 encoded length exceeds 512')),
    ).toEqual({ category: 'fatal', code: '414' })
    expect(classifyKvError(new TypeError('Invalid expiration_ttl'))).toEqual({ category: 'fatal' })
  })

  it('retries KV writes per category and maps exhaustion to CACHE_UNAVAILABLE', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const sleeps: number[] = []
      const retry = { sleep: async (ms: number) => void sleeps.push(ms), random: () => 0 }
      const errors = [
        new Error('Network connection lost.'),
        new Error('KV PUT failed: 429 Too Many Requests'),
      ]
      const put = vi.fn(async () => {
        const error = errors.shift()
        if (error) throw error
      })
      const kv = createCloudflareKv({ put } as unknown as KVNamespace, retry)
      await kv.put('session', 'value')
      expect(put).toHaveBeenCalledTimes(3)
      expect(sleeps).toEqual([50, 1000])

      const limited = vi.fn(async () => {
        throw new Error('KV PUT failed: 429 Too Many Requests')
      })
      await expect(
        createCloudflareKv({ put: limited } as unknown as KVNamespace, retry).put('hot', 'v'),
      ).rejects.toMatchObject({ code: 'CACHE_UNAVAILABLE', status: 503 })
      expect(limited).toHaveBeenCalledTimes(3)
      expect(String(warn.mock.calls.at(-1)?.[0])).toContain('cache.kv.same_key_rate_limited')

      const down = vi.fn(async () => {
        throw new Error('KV DELETE failed: 500 Internal Server Error')
      })
      await expect(
        createCloudflareKv({ delete: down } as unknown as KVNamespace, retry).delete('k'),
      ).rejects.toMatchObject({ code: 'CACHE_UNAVAILABLE' })
      expect(down).toHaveBeenCalledTimes(4)

      const invalid = new TypeError('Invalid expiration_ttl')
      const bad = vi.fn(async () => {
        throw invalid
      })
      await expect(
        createCloudflareKv({ put: bad } as unknown as KVNamespace, retry).put('k', 'v'),
      ).rejects.toBe(invalid)
      expect(bad).toHaveBeenCalledTimes(1)

      // retry: false 只写一次：限流原样抛出，之后不再重放
      const once = vi.fn(async () => {
        throw new Error('KV PUT failed: 429 Too Many Requests')
      })
      await expect(
        createCloudflareKv({ put: once } as unknown as KVNamespace, retry).put('hot', 'v', {
          retry: false,
        }),
      ).rejects.toThrow('429')
      expect(once).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })

  it('routes lifecycle calls through the current request context', async () => {
    const waitUntil = vi.fn()
    const promise = Promise.resolve()
    createCloudflareBackgroundTasks({ waitUntil }).waitUntil(promise)
    expect(waitUntil).toHaveBeenCalledWith(promise)
    const request = new Request('https://example.test', {
      headers: { 'cf-connecting-ip': '203.0.113.1', 'cf-ray': 'diagnostic' },
    })
    const meta = createCloudflareRequestMetadata(request)
    expect(meta.clientIp).toBe('203.0.113.1')
    expect(meta.cfRay).toBe('diagnostic')
    expect(createCloudflareRequestMetadata(request).requestId).not.toBe(meta.requestId)
    expect(() =>
      requireCapability(cloudflareTransactionalEnqueue(), 'transactional enqueue'),
    ).toThrow(expect.objectContaining({ status: 503 }))
  })
})
