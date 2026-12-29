import { AppError } from '@saas/shared'
import { beforeEach, expect, it, vi } from 'vitest'
import type { NodeJobEngine } from '../../src/node/job-engine.ts'
import { createNodeWorkflow } from '../../src/node/workflow.ts'
import { createNodeWorkflowStep } from '../../src/node/workflow-step.ts'
import { NonRetryableError, type WorkflowStep } from '../../src/workflow.ts'

const native = vi.hoisted(() => ({
  checkpoints: [] as string[],
  workflow: undefined as undefined | ((params: unknown) => Promise<unknown>),
}))

// 只替换引擎：步骤结果按 JSON 存取，与真实检查点一致
vi.mock('@dbos-inc/dbos-sdk', async (load) => ({
  ...(await load<typeof import('@dbos-inc/dbos-sdk')>()),
  DBOS: {
    workflowID: 'workflow-fixture',
    runStep: async (run: () => Promise<unknown>) => {
      const saved = JSON.stringify(await run())
      native.checkpoints.push(saved)
      return JSON.parse(saved)
    },
    sleep: async () => {},
    registerWorkflow: (run: (params: unknown) => Promise<unknown>) => {
      native.workflow = run
      return run
    },
  },
}))

const engine = { assertOwnership: async () => {} } as unknown as NodeJobEngine
const DETAIL = 'fixture-detail'
const queryError = () =>
  Object.assign(new Error(DETAIL), { query: DETAIL, params: [DETAIL], cause: { code: '23505' } })
const retries = { retries: { limit: 2, delayMs: 0 } }

beforeEach(() => {
  native.checkpoints.length = 0
})

async function fail(error: unknown) {
  const run = vi.fn(async () => {
    throw error
  })
  const failure = await createNodeWorkflowStep(engine, 'workflow-fixture')
    .do('fixture', retries, run)
    .catch((caught: unknown) => caught)
  expect(native.checkpoints.join('\n')).not.toContain(DETAIL)
  return { run, failure }
}

it('不可重试错误的原因链里有数据库异常时只执行一次，类型与业务码跨检查点还原', async () => {
  const { run, failure } = await fail(
    Object.assign(new NonRetryableError(DETAIL, { cause: queryError() }), { code: 'FIXTURE_STOP' }),
  )
  expect(run).toHaveBeenCalledTimes(1)
  expect(failure).toBeInstanceOf(NonRetryableError)
  expect(failure).toMatchObject({ code: 'FIXTURE_STOP', message: 'database_error 23505' })
})

it('可重试的数据库异常照常重试，只保存错误类型与错误码', async () => {
  const { run, failure } = await fail(queryError())
  expect(run).toHaveBeenCalledTimes(3)
  expect(failure).toMatchObject({ message: 'database_error 23505' })
})

it('业务错误的码、状态与是否公开跨检查点不变', async () => {
  const { failure } = await fail(
    new AppError('FIXTURE_FAILED', 'Fixture failed', { status: 409, expose: false }),
  )
  expect(failure).toBeInstanceOf(AppError)
  expect(failure).toMatchObject({
    code: 'FIXTURE_FAILED',
    message: 'Fixture failed',
    status: 409,
    expose: false,
  })
})

it('步骤外的失败交给引擎前换成可保存的错误，handler 拿到的仍是原异常', async () => {
  const original = queryError()
  const seen: unknown[] = []
  createNodeWorkflow({
    engine,
    name: 'fixture',
    handler: async (_params: null, _step: WorkflowStep) => {
      try {
        throw original
      } catch (error) {
        seen.push(error)
        throw error
      }
    },
  })
  const failure = await native.workflow?.(null).catch((error: unknown) => error)
  expect(seen).toEqual([original])
  expect(failure).toMatchObject({ message: 'database_error 23505' })
  expect(String((failure as Error).stack)).not.toContain(DETAIL)
})
