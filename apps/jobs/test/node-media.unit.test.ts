import type { MediaResult } from '@saas/ai'
import { defineTemplateConfig, MEDIA_MAX_FILE_BYTES, MEDIA_OUTPUT_MIME_TYPES } from '@saas/config'
import type { AiTask, Database } from '@saas/db'
import type { WorkflowStep } from '@saas/platform'
import { getLogContext, withLogContext } from '@saas/shared/log'
import { beforeEach, expect, it, vi } from 'vitest'
import {
  createNodeMediaHandler,
  createNodeMediaRunnerDeps,
  type NodeMediaWorkflowOptions,
} from '../../../plugins/media/src/node/media.ts'
import templateConfig from '../../../template.config.ts'

const mediaTest = it.runIf(Boolean(templateConfig.plugins.media))

const mocks = vi.hoisted(() => ({
  storage: { delete: vi.fn(), head: vi.fn(), presignUpload: vi.fn(), presignDownload: vi.fn() },
  copier: vi.fn(),
  createStorage: vi.fn(),
  createCopier: vi.fn(),
  provider: vi.fn(),
  enabled: vi.fn(),
  download: vi.fn(),
  entitlements: vi.fn(),
  persist: vi.fn(),
  runner: vi.fn(),
}))
vi.mock('@saas/ai', async (original) => ({
  ...(await original<typeof import('@saas/ai')>()),
  createTaskMediaProvider: mocks.provider,
  readEnabledMediaProviders: mocks.enabled,
}))
vi.mock('@saas/storage/node', () => ({
  createNodeStorage: mocks.createStorage,
  createNodeMediaCopier: mocks.createCopier,
}))
vi.mock('@saas/storage', () => ({
  getFileDownload: mocks.download,
  persistMediaOutputs: mocks.persist,
}))
vi.mock('@saas/entitlements', () => ({ getEntitlements: mocks.entitlements }))
vi.mock('../../../plugins/media/src/jobs/media-runner.ts', () => ({ runMediaTask: mocks.runner }))

const db = {} as Database
const task = {
  id: 'task-media',
  workspaceId: 'workspace-media',
  kind: 'image',
  provider: 'fal',
  input: {
    params: { prompt: 'fixture', image_url: 'file-owned' },
    providerModelId: 'fal-fixture',
    unitsLimit: 1,
    fileParams: ['image_url'],
    storageBytes: 3 * 1024 ** 3,
  },
} as unknown as AiTask
const template = defineTemplateConfig({
  app: { name: 'fixture', url: 'https://example.test', supportEmail: 'support@example.test' },
  plugins: { media: { providers: ['fal'] } },
  billing: { pastDueGraceDays: 4 },
})
const options: NodeMediaWorkflowOptions = {
  storage: {
    endpoint: 'https://s3.example.test',
    region: 'auto',
    bucket: 'media',
    forcePathStyle: true,
    accessKeyId: 'fixture',
    secretAccessKey: 'fixture',
  },
  providerEnv: { FAL_KEY: 'fixture' },
  callbackOrigin: 'https://example.test',
  callbackSecret: 'fixture',
  template,
}
const result: MediaResult = { outputs: [{ url: 'https://fal.media/output', mime: 'image/png' }] }

beforeEach(() => {
  vi.clearAllMocks()
  mocks.createStorage.mockReturnValue(mocks.storage)
  mocks.createCopier.mockReturnValue(mocks.copier)
  mocks.download.mockResolvedValue('https://s3.example.test/signed')
  mocks.entitlements.mockResolvedValue({ features: { storageGb: 2 } })
  mocks.persist.mockResolvedValue([])
})

mediaTest(
  'resolves tenant file parameters without mutating the task snapshot and keeps provider allowlist',
  async () => {
    const deps = createNodeMediaRunnerDeps(db, options)
    expect(await deps.params(task)).toEqual({
      prompt: 'fixture',
      image_url: 'https://s3.example.test/signed',
    })
    expect(task.input.params).toEqual({ prompt: 'fixture', image_url: 'file-owned' })
    expect(mocks.download).toHaveBeenCalledExactlyOnceWith(db, mocks.storage, {
      workspaceId: task.workspaceId,
      fileId: 'file-owned',
    })
    // 已提交的尝试按全部已登记服务商构造；启用列表（运行时设置，默认取模板配置）只约束新尝试。
    deps.provider(task)
    expect(mocks.provider).toHaveBeenCalledExactlyOnceWith(options.providerEnv, task)
    mocks.enabled.mockResolvedValue(['fal', 'kie'])
    expect(await deps.enabledProviders?.()).toEqual(['fal', 'kie'])
    expect(mocks.enabled).toHaveBeenCalledExactlyOnceWith(
      { store: expect.objectContaining({ find: expect.any(Function) }) },
      ['fal'],
    )
    expect(deps).not.toHaveProperty('faultEnv')
  },
)

mediaTest(
  'uses Node storage with the smaller snapshot/current quota and existing media security limits',
  async () => {
    const deps = createNodeMediaRunnerDeps(db, options)
    await deps.persist(task, result)
    expect(mocks.createStorage).toHaveBeenCalledExactlyOnceWith(options.storage)
    expect(mocks.createCopier).toHaveBeenCalledExactlyOnceWith(options.storage)
    expect(mocks.entitlements).toHaveBeenCalledWith(db, task.workspaceId, { pastDueGraceDays: 4 })
    expect(mocks.persist).toHaveBeenCalledWith({
      db,
      storage: mocks.storage,
      copyOutput: mocks.copier,
      task,
      result,
      limits: {
        maxFileBytes: MEDIA_MAX_FILE_BYTES,
        allowedHosts: ['fal.media', 'v3.fal.media', 'v3b.fal.media'],
        allowedMimeTypes: MEDIA_OUTPUT_MIME_TYPES.image,
        storageBytes: 2 * 1024 ** 3,
      },
    })
    mocks.entitlements.mockResolvedValueOnce({ features: { storageGb: 5 } })
    await deps.persist(task, result)
    expect(mocks.persist.mock.lastCall?.[0].limits.storageBytes).toBe(task.input.storageBytes)
  },
)

mediaTest('isolates task/request identity while observing runner failures', async () => {
  const scope = vi.fn()
  const observer = {
    tagContext: vi.fn(),
    captureException: vi.fn(),
    run<T>(handle: () => T): T {
      scope()
      return handle()
    },
  }
  const handler = createNodeMediaHandler(db, { ...options, observer })
  const step = {} as WorkflowStep
  const error = new Error('fixture failure')
  mocks.runner.mockImplementationOnce(async (taskId, receivedStep, deps) => {
    expect(getLogContext()).toMatchObject({ taskId: 'task-media', requestId: 'media-request' })
    expect(taskId).toBe('task-media')
    expect(receivedStep).toBe(step)
    expect(deps.db).toBe(db)
    expect(deps.observer).toBe(observer)
    throw error
  })
  await withLogContext({ requestId: 'parent-request' }, async () => {
    await expect(handler({ taskId: 'task-media', requestId: 'media-request' }, step)).rejects.toBe(
      error,
    )
    expect(getLogContext()).toMatchObject({ requestId: 'parent-request' })
    expect(getLogContext()).not.toHaveProperty('taskId')
  })
  expect(scope).toHaveBeenCalledOnce()
  expect(observer.tagContext).toHaveBeenCalledOnce()
  expect(observer.captureException).toHaveBeenCalledExactlyOnceWith(error)
})
