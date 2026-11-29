import {
  createTaskMediaProvider,
  getMediaOutputHosts,
  type MediaProviderEnv,
  mediaAttemptRequest,
  readEnabledMediaProviders,
  readMediaTaskInput,
} from '@saas/ai'
import {
  getMediaProviders,
  MEDIA_MAX_FILE_BYTES,
  MEDIA_OUTPUT_MIME_TYPES,
  type TemplateConfig,
} from '@saas/config'
import type { NodeStorageConfig } from '@saas/config/node'
import { type Database, dbSettingStore } from '@saas/db'
import { getEntitlements } from '@saas/entitlements'
import type { WorkflowStep } from '@saas/platform'
import {
  type JobObserver,
  logJobObserver,
  newRequestId,
  withJobObserver,
  withLogContext,
} from '@saas/shared/log'
import { getFileDownload, persistMediaOutputs } from '@saas/storage'
import { createNodeMediaCopier, createNodeStorage } from '@saas/storage/node'
import templateConfig from '../../../../template.config.ts'
import { type AiMediaParams, type MediaRunnerDeps, runMediaTask } from '../jobs/media-runner.ts'

export interface NodeMediaWorkflowOptions {
  readonly storage: NodeStorageConfig
  readonly providerEnv: MediaProviderEnv
  readonly callbackOrigin: string
  readonly callbackSecret: string
  readonly template?: TemplateConfig
  readonly observer?: JobObserver
}

/** 借用引擎业务池；字节与签名链接只在当前持久步骤内生成。 */
export function createNodeMediaRunnerDeps(
  db: Database,
  options: NodeMediaWorkflowOptions,
): MediaRunnerDeps {
  const template = options.template ?? templateConfig
  const storage = createNodeStorage(options.storage)
  const copyOutput = createNodeMediaCopier(options.storage)
  return {
    db,
    callbackOrigin: options.callbackOrigin,
    callbackSecret: options.callbackSecret,
    observer: options.observer ?? logJobObserver,
    provider: (task) => createTaskMediaProvider(options.providerEnv, task),
    enabledProviders: () =>
      readEnabledMediaProviders({ store: dbSettingStore(db) }, getMediaProviders(template)),
    params: async (task) => {
      // 当前尝试的参数：切换后为备用模型按 paramMap 改名并校验过的副本。
      const input = mediaAttemptRequest(task)
      const params = { ...input.params }
      for (const name of input.fileParams) {
        params[name] = await getFileDownload(db, storage, {
          workspaceId: task.workspaceId,
          fileId: input.params[name] as string,
        })
      }
      return params
    },
    persist: async (task, result) => {
      const entitlements = await getEntitlements(db, task.workspaceId, {
        pastDueGraceDays: template.billing.pastDueGraceDays,
      })
      return persistMediaOutputs({
        db,
        storage,
        copyOutput,
        task,
        result,
        limits: {
          maxFileBytes: MEDIA_MAX_FILE_BYTES,
          allowedHosts: getMediaOutputHosts(task.provider),
          allowedMimeTypes: MEDIA_OUTPUT_MIME_TYPES[task.kind],
          storageBytes: Math.min(
            readMediaTaskInput(task).storageBytes,
            entitlements.features.storageGb * 1024 ** 3,
          ),
        },
      })
    },
  }
}

/** 引擎注册留在 composition；业务 handler 只接收借用的数据库与正式步骤。 */
export function createNodeMediaHandler(db: Database, options: NodeMediaWorkflowOptions) {
  const deps = createNodeMediaRunnerDeps(db, options)
  const observer = options.observer ?? logJobObserver
  return async (params: AiMediaParams, step: WorkflowStep) =>
    withLogContext({ requestId: params.requestId ?? newRequestId(), taskId: params.taskId }, () =>
      withJobObserver(observer, async () => {
        observer.tagContext()
        return runMediaTask(params.taskId, step, deps)
      }),
    )
}
