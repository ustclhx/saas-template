import {
  createExecutionContext,
  createScheduledController,
  waitOnExecutionContext,
} from 'cloudflare:test'
import { env, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers'
import { NonRetryableError } from '@saas/platform'
import { instrumentWorkflowWithSentry, withSentry } from '@sentry/cloudflare'
import { DrizzleQueryError } from 'drizzle-orm'
import { afterEach, expect, it, vi } from 'vitest'
import * as mediaRunner from '../../../plugins/media/src/jobs/media-runner.ts'
import templateConfig from '../../../template.config.ts'
import * as jobsModule from '../src/index.ts'
import { sentryOptions } from '../src/sentry.ts'

const worker = jobsModule.default
const AiMediaWorkflow = Reflect.get(
  jobsModule,
  'AiMediaWorkflow',
) as typeof import('../../../plugins/media/src/jobs/workflow.ts').AiMediaWorkflow
const workflowTest = it.runIf(Boolean(templateConfig.plugins.media))

afterEach(() => vi.restoreAllMocks())

function sentryEvents(send: ReturnType<typeof vi.spyOn<typeof globalThis, 'fetch'>>) {
  return send.mock.calls
    .flatMap(([, init]) => String(init?.body).split('\n'))
    .map((line) => JSON.parse(line))
    .filter((line) => line.exception)
}

function workflowFixture() {
  const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 200 }))
  const ctx = createExecutionContext()
  // 原生 WorkflowEntrypoint 构造器不接受 SDK 的 ctx Proxy；夹具复用真实 run 与 SDK。
  class WorkflowFixture {
    constructor(
      _ctx: ExecutionContext,
      readonly env: Cloudflare.Env,
    ) {}
    run = AiMediaWorkflow.prototype.run
  }
  const Instrumented = instrumentWorkflowWithSentry(
    sentryOptions,
    WorkflowFixture as unknown as typeof AiMediaWorkflow,
  )
  const workflow = new Instrumented(ctx, {
    ...env,
    SENTRY_DSN: 'https://fixture@example.test/1',
    SENTRY_ENVIRONMENT: 'staging',
    APP_VERSION: 'fixture-commit-sha',
  })
  const event = {
    instanceId: 'workflow-fixture',
    payload: { taskId: 'task-fixture', requestId: 'workflow-request' },
    timestamp: new Date(),
  } as WorkflowEvent<{ taskId: string; requestId: string }>
  return { send, ctx, workflow, event }
}

workflowTest.each(['run', 'runner'] as const)(
  'reports a step failure once through the SDK when caught by %s',
  async (caughtBy) => {
    const { send, ctx, workflow, event } = workflowFixture()
    const original = new Error('fixture step failure')
    const wrapped = new Error('fixture engine wrapper')
    const step = {
      async do(
        _name: string,
        optionsOrCallback: unknown,
        maybeCallback?: (...args: unknown[]) => Promise<unknown>,
      ) {
        const callback = (maybeCallback ?? optionsOrCallback) as (
          ...args: unknown[]
        ) => Promise<unknown>
        try {
          return await callback({ attempt: 4, config: { retries: { limit: 3 } } })
        } catch {
          throw wrapped
        }
      },
    } as unknown as WorkflowStep
    vi.spyOn(mediaRunner, 'runMediaTask').mockImplementationOnce(async (_taskId, step, deps) => {
      try {
        const fail = async () => {
          throw original
        }
        return await (caughtBy === 'run'
          ? step.do('fixture-step', fail)
          : step.do('fixture-step', { retries: { limit: 3, delayMs: 1 } }, fail))
      } catch (error) {
        if (caughtBy === 'run') throw error
        deps.observer?.captureException(error)
        return { taskId: 'task-fixture', status: 'failed' }
      }
    })
    const run = workflow.run(event, step)
    if (caughtBy === 'run') await expect(run).rejects.toBe(wrapped)
    else await expect(run).resolves.toMatchObject({ status: 'failed' })
    await waitOnExecutionContext(ctx)
    expect(sentryEvents(send)).toHaveLength(1)
    expect(sentryEvents(send)[0]).toMatchObject({
      dist: 'jobs',
      release: 'fixture-commit-sha',
      tags: { requestId: 'workflow-request' },
      exception: {
        values: [{ value: original.message, mechanism: { type: 'auto.faas.cloudflare.workflow' } }],
      },
    })
  },
)

workflowTest('still reports a run error after a handled step failure', async () => {
  const { send, ctx, workflow, event } = workflowFixture()
  const outside = new Error('fixture outside step')
  const step = {
    do: async (_name: string, callback: () => Promise<unknown>) => callback(),
  } as unknown as WorkflowStep
  vi.spyOn(mediaRunner, 'runMediaTask').mockImplementationOnce(async (_taskId, step) => {
    await step
      .do('fixture-step', async () => {
        throw new Error('fixture handled step failure')
      })
      .catch(() => null)
    throw outside
  })
  await expect(workflow.run(event, step)).rejects.toBe(outside)
  await waitOnExecutionContext(ctx)
  expect(sentryEvents(send)).toHaveLength(2)
  expect(sentryEvents(send).at(-1)).toMatchObject({ tags: { requestId: 'workflow-request' } })
})

workflowTest.each(['状态读取', '失败补偿'] as const)(
  '%s失败时上报原异常，交给引擎的错误只留类型与错误码',
  async (place) => {
    const { ctx, workflow, event } = workflowFixture()
    const original = new DrizzleQueryError(
      'fixture-detail',
      ['fixture-detail'],
      Object.assign(new Error('fixture-detail'), { code: '23505' }),
    )
    const captured: unknown[] = []
    const step = {
      do: async (_name: string, callback: () => Promise<unknown>) => callback(),
    } as unknown as WorkflowStep
    vi.spyOn(mediaRunner, 'runMediaTask').mockImplementationOnce(async (_taskId, step, deps) => {
      const observer = deps.observer as NonNullable<typeof deps.observer>
      const capture = observer.captureException
      observer.captureException = (error) => {
        captured.push(error)
        capture(error)
      }
      if (place === '状态读取') throw original
      return step.do('fail-and-notify', async () => {
        throw original
      })
    })
    const failure = await workflow.run(event, step).catch((error: unknown) => error)
    await waitOnExecutionContext(ctx)
    expect(failure).toMatchObject({ message: 'database_error 23505' })
    expect(String((failure as Error).stack)).not.toContain('fixture-detail')
    // 步骤内的失败由步骤适配层先换成可保存的错误，步骤外的在顶层上报后才换
    expect(captured).toHaveLength(1)
    if (place === '状态读取') expect(captured[0]).toBe(original)
  },
)

workflowTest('reports a step engine rejection when its callback never failed', async () => {
  const { send, ctx, workflow, event } = workflowFixture()
  const engineError = new Error('fixture engine validation failure')
  vi.spyOn(mediaRunner, 'runMediaTask').mockImplementationOnce(async (_taskId, step) =>
    step.do('invalid-step', async () => ({ taskId: 'task-fixture', status: 'failed' })),
  )
  await expect(
    workflow.run(event, {
      do: async () => {
        throw engineError
      },
    } as unknown as WorkflowStep),
  ).rejects.toBe(engineError)
  await waitOnExecutionContext(ctx)
  expect(sentryEvents(send)).toHaveLength(1)
  expect(sentryEvents(send)[0].exception.values[0].value).toBe(engineError.message)
})

workflowTest.each([Error, NonRetryableError])(
  'reports the original %s on early step termination without SDK capture',
  async (ErrorType) => {
    const { send, ctx, workflow, event } = workflowFixture()
    const original = new ErrorType('fixture nonretryable failure')
    const wrapped = new Error('fixture early termination')
    const step = {
      async do(
        _name: string,
        _options: unknown,
        callback: (...args: unknown[]) => Promise<unknown>,
      ) {
        try {
          return await callback({ attempt: 1, config: { retries: { limit: 3 } } })
        } catch {
          throw wrapped
        }
      },
    } as unknown as WorkflowStep
    vi.spyOn(mediaRunner, 'runMediaTask').mockImplementationOnce(async (_taskId, step) =>
      step.do('fixture-step', { retries: { limit: 3, delayMs: 1 } }, async () => {
        throw original
      }),
    )
    const rejection = await workflow.run(event, step).catch((error: unknown) => error)
    // 平台 adapter 还原共享不可重试错误，引擎 rejection 留在 cause，观测仍按 do 关联且不双报。
    if (ErrorType === Error) expect(rejection).toBe(wrapped)
    else expect(rejection).toMatchObject({ message: original.message, cause: wrapped })
    await waitOnExecutionContext(ctx)
    expect(sentryEvents(send)).toHaveLength(1)
    expect(sentryEvents(send)[0].exception.values[0].mechanism.type).not.toBe(
      'auto.faas.cloudflare.workflow',
    )
    expect(sentryEvents(send)[0].exception.values[0]).toMatchObject({
      type: original.name,
      value: original.message,
      stacktrace: {
        frames: expect.arrayContaining([
          expect.objectContaining({
            filename: expect.stringContaining(
              ErrorType === Error ? 'sentry.test.ts' : 'platform/src/cloudflare/workflow.ts',
            ),
          }),
        ]),
      },
    })
  },
)

workflowTest.each([false, true])(
  'clears a failed attempt after retry success (later engine rejection: %s)',
  async (engineRejects) => {
    const { send, ctx, workflow, event } = workflowFixture()
    const engineError = new Error('fixture engine failure after retry success')
    const step = {
      async do(_name: string, callback: (...args: unknown[]) => Promise<unknown>) {
        await callback({ attempt: 1, config: { retries: { limit: 3 } } }).catch(() => null)
        const result = await callback({ attempt: 2, config: { retries: { limit: 3 } } })
        if (engineRejects) throw engineError
        return result
      },
    } as unknown as WorkflowStep
    let attempts = 0
    vi.spyOn(mediaRunner, 'runMediaTask').mockImplementationOnce(async (_taskId, step) =>
      step.do('fixture-step', async () => {
        if (++attempts === 1) throw new Error('fixture transient failure')
        return { taskId: 'task-fixture', status: 'failed' }
      }),
    )
    const run = workflow.run(event, step)
    if (engineRejects) await expect(run).rejects.toBe(engineError)
    else await expect(run).resolves.toMatchObject({ taskId: 'task-fixture' })
    await waitOnExecutionContext(ctx)
    expect(attempts).toBe(2)
    expect(sentryEvents(send).map((event) => event.exception.values[0].value)).toEqual(
      engineRejects ? [engineError.message] : [],
    )
  },
)

workflowTest('associates concurrent engine rejections with their own step errors', async () => {
  const { send, ctx, workflow, event } = workflowFixture()
  const originals = [new Error('fixture first step'), new Error('fixture second step')]
  let releaseFirst!: () => void
  const secondFailed = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  const step = {
    async do(name: string, callback: (...args: unknown[]) => Promise<unknown>) {
      try {
        return await callback({ attempt: 1, config: { retries: { limit: 3 } } })
      } catch {
        // 两个回调先后失败，引擎 rejection 反序返回，暴露全局最后错误串错。
        if (name === 'first') await secondFailed
        else releaseFirst()
        throw new Error(`fixture engine wrapper ${name}`)
      }
    },
  } as unknown as WorkflowStep
  vi.spyOn(mediaRunner, 'runMediaTask').mockImplementationOnce(async (_taskId, step, deps) => {
    await Promise.all(
      ['first', 'second'].map((name, index) =>
        step
          .do(name, async () => {
            throw originals[index]
          })
          .catch((error) => deps.observer?.captureException(error)),
      ),
    )
    return { taskId: 'task-fixture', status: 'failed' }
  })
  await workflow.run(event, step)
  await waitOnExecutionContext(ctx)
  expect(sentryEvents(send)).toHaveLength(2)
  expect(
    sentryEvents(send)
      .map((event) => event.exception.values[0].value)
      .sort(),
  ).toEqual(originals.map((error) => error.message).sort())
})

workflowTest('keeps original error associations isolated between runs', async () => {
  const { send, ctx, workflow, event } = workflowFixture()
  const original = new Error('fixture first run failure')
  const wrapped = new Error('fixture engine error reused across runs')
  const step = {
    do: vi
      .fn()
      .mockImplementationOnce(async (_name, callback) => {
        await callback({ attempt: 1, config: { retries: { limit: 3 } } }).catch(() => null)
        throw wrapped
      })
      .mockRejectedValueOnce(wrapped),
  } as unknown as WorkflowStep
  vi.spyOn(mediaRunner, 'runMediaTask').mockImplementation(async (_taskId, step) =>
    step.do('fixture-step', async () => {
      throw original
    }),
  )
  await expect(workflow.run(event, step)).rejects.toBe(wrapped)
  await expect(workflow.run(event, step)).rejects.toBe(wrapped)
  await waitOnExecutionContext(ctx)
  expect(sentryEvents(send).map((event) => event.exception.values[0].value)).toEqual([
    original.message,
    wrapped.message,
  ])
})

it('captures an unhandled staging Cron error with release and request ID through the real SDK', async () => {
  const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 200 }))
  const ctx = createExecutionContext()
  await expect(
    worker.scheduled(
      createScheduledController({ cron: 'unknown-fixture-cron' }),
      {
        ...env,
        SENTRY_DSN: 'https://fixture@example.test/1',
        SENTRY_ENVIRONMENT: 'staging',
        APP_VERSION: 'fixture-commit-sha',
      },
      ctx,
    ),
  ).rejects.toThrow('Unknown cron')
  await waitOnExecutionContext(ctx)
  const bodies = send.mock.calls.map(([, init]) => String(init?.body)).join('\n')
  const event = bodies
    .split('\n')
    .map((line) => JSON.parse(line))
    .find((line) => line.exception)
  expect(event).toMatchObject({
    release: 'fixture-commit-sha',
    environment: 'staging',
    tags: { requestId: expect.any(String) },
  })
})

it('does not initialize or send from the local handler even when a DSN is present', async () => {
  const send = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected network'))
  const ctx = createExecutionContext()
  await expect(
    worker.scheduled(
      createScheduledController({ cron: 'unknown-fixture-cron' }),
      {
        ...env,
        SENTRY_DSN: 'https://fixture@example.test/1',
        SENTRY_ENVIRONMENT: 'development',
      },
      ctx,
    ),
  ).rejects.toThrow('Unknown cron')
  await waitOnExecutionContext(ctx)
  expect(send).not.toHaveBeenCalled()
})

// 合成数据：形状同真实发码失败（Drizzle 查询异常的 message 带参数，cause 是带 SQLSTATE 的驱动异常）
const LEAK_ADDRESS = 'leak-probe@example.test'
const LEAK_OTP = '482913'
function databaseFailure() {
  const driver = Object.assign(new Error('cannot execute INSERT in a read-only transaction'), {
    name: 'PostgresError',
    code: '25006',
  })
  return new DrizzleQueryError(
    'insert into "verification" ("identifier", "value") values ($1, $2)',
    [`sign-in-otp-${LEAK_ADDRESS}`, `${LEAK_OTP}:0`],
    driver,
  )
}

async function capturedEvent(error: unknown) {
  const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 200 }))
  const ctx = createExecutionContext()
  const handler = withSentry(sentryOptions, {
    scheduled() {
      throw error
    },
  } as ExportedHandler<Cloudflare.Env>)
  await expect(
    Promise.resolve(
      handler.scheduled?.(
        createScheduledController({ cron: 'fixture' }),
        { ...env, SENTRY_DSN: 'https://fixture@example.test/1', SENTRY_ENVIRONMENT: 'staging' },
        ctx,
      ),
    ),
  ).rejects.toBe(error)
  await waitOnExecutionContext(ctx)
  const [event] = sentryEvents(send)
  send.mockRestore()
  return event as { exception: { values: { type: string; value: string }[] } }
}

it.each([
  ['cause 链', () => new Error('job failed', { cause: databaseFailure() })],
  [
    'AggregateError.errors',
    () => new AggregateError([new Error('other'), databaseFailure()], 'jobs failed'),
  ],
])('SDK 展开的数据库异常（%s）各层只上报固定类别，不含参数', async (_name, build) => {
  const event = await capturedEvent(build())
  const text = JSON.stringify(event)
  expect(event.exception.values.length).toBeGreaterThan(1)
  expect(text).not.toMatch(new RegExp(`${LEAK_ADDRESS}|${LEAK_OTP}|Failed query|insert into`))
  expect(new Set(event.exception.values.map((v) => v.value))).toEqual(
    new Set(['database_error 25006']),
  )
})

it('宽聚合（数据库异常藏在第一项的 cause 里，另有 32 个普通兄弟异常）超出查看上限时整条脱敏', async () => {
  const siblings = Array.from({ length: 32 }, (_, i) => new Error(`fixture sibling ${i}`))
  const event = await capturedEvent(
    new AggregateError(
      [new Error('fixture first', { cause: databaseFailure() }), ...siblings],
      'jobs failed',
    ),
  )
  const text = JSON.stringify(event)
  expect(event.exception.values.length).toBeGreaterThan(32)
  expect(text).not.toMatch(new RegExp(`${LEAK_ADDRESS}|${LEAK_OTP}|Failed query|insert into`))
  expect(new Set(event.exception.values.map((v) => v.value))).toEqual(new Set(['unchecked_error']))
})

it('普通异常的文本照常上报', async () => {
  const event = await capturedEvent(
    new Error('fixture outer', { cause: new Error('fixture inner') }),
  )
  expect(event.exception.values.map((v) => v.value).sort()).toEqual([
    'fixture inner',
    'fixture outer',
  ])
})

it.each([
  '/zh/s/sample/FAKESHARETOKEN?x=1',
  '/share-card/sample/FAKESHARETOKEN.png',
  '/api/auth/reset-password/FAKESHARETOKEN?callbackURL=%2F',
  '/api/files/shared/FAKESHARETOKEN',
  '/reset-password?token=FAKESHARETOKEN',
])('请求出错时 SDK 发出的整个信封都不含地址与来源里的令牌：%s', async (path) => {
  const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 200 }))
  const ctx = createExecutionContext()
  const error = new Error('fixture request failure')
  const handler = withSentry(sentryOptions, {
    fetch() {
      throw error
    },
  } as ExportedHandler<Cloudflare.Env>)
  const url = `https://app.test${path}`
  await expect(
    Promise.resolve().then(() =>
      handler.fetch?.(
        new Request(url, { headers: { referer: url } }) as Parameters<
          NonNullable<typeof handler.fetch>
        >[0],
        { ...env, SENTRY_DSN: 'https://fixture@example.test/1', SENTRY_ENVIRONMENT: 'staging' },
        ctx,
      ),
    ),
  ).rejects.toBe(error)
  await waitOnExecutionContext(ctx)
  const envelopes = send.mock.calls.map(([, init]) => String(init?.body)).join('\n')
  expect(sentryEvents(send)).toHaveLength(1)
  expect(envelopes).toContain('https://app.test/')
  expect(envelopes).not.toContain('FAKESHARETOKEN')
})
