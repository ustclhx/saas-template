import { env } from 'cloudflare:workers'
import {
  createFalMediaProvider,
  createKieMediaProvider,
  createReplicateMediaProvider,
  getMediaOutputHosts,
  readMediaTaskInput,
  type TaskMediaProvider,
} from '@saas/ai'
import type { AiTask } from '@saas/db'
import type { JsonValue, Workflow, WorkflowInstance, WorkflowStep } from '@saas/platform'
import { AppError } from '@saas/shared'
import { persistMediaOutputs } from '@saas/storage'
import { createCloudflareMediaCopier } from '@saas/storage/cloudflare'
import { runMediaTask } from '../../../../plugins/media/src/jobs/media-runner.ts'
import {
  handleMediaWebhook,
  type MediaHttpDeps,
} from '../../../../plugins/media/src/web/media-tasks.ts'
import type { WebAiRuntime } from '../../src/server/runtime.ts'
import { faultEnv } from './fault-local-runtime.ts'

const secret = 'fault-local-only-fixture'
const bytes = Uint8Array.from(
  atob(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aPZkAAAAASUVORK5CYII=',
  ),
  (char) => char.charCodeAt(0),
)
const imageUrl = 'https://v3.fal.media/files/local-fault.png'
const result = { images: [{ url: imageUrl, content_type: 'image/png', width: 1, height: 1 }] }
// fal 视频（长期主模型 acceptance-failover-video 使用的 Wan 2.2 turbo）的假产出。
const falImageModel = 'fal-ai/flux/schnell'
const falVideoModel = 'fal-ai/wan/v2.2-a14b/text-to-video/turbo'
const videoUrl = 'https://v3.fal.media/files/local-fault.mp4'
const videoResult = { video: { url: videoUrl, content_type: 'video/mp4' } }
const falResult = (modelId: string) => (modelId === falVideoModel ? videoResult : result)
// 备用服务商的假产出：主机取各自适配器的精确白名单，扩展名决定图片或视频。
const replicateOutput = (video: boolean) =>
  `https://replicate.delivery/xezq/local-fault/output.${video ? 'mp4' : 'png'}`
const kieOutput = (video: boolean) =>
  `https://tempfile.aiquickdraw.com/local-fault/output.${video ? 'mp4' : 'png'}`
const outputUrls = new Set(
  [true, false]
    .flatMap((video) => [replicateOutput(video), kieOutput(video)])
    .concat(imageUrl, videoUrl),
)
// 仅本地夹具：Standard Webhooks 密钥（whsec_ + base64）与 kie 的 HMAC 密钥。
const replicateSecret = `whsec_${btoa('fault-local-replicate-webhook-key')}`
const kieSecret = 'fault-local-kie-webhook-key'
/** fal 首个尝试的回调地址；切换后由备用服务商的假提交重放，证明旧尝试的晚到回调被忽略。 */
const falCallbacks = new Map<
  string,
  { url: string; body: string; headers: Record<string, string> }
>()
let keys: Promise<CryptoKeyPair> | undefined
const localKeys = () => {
  // workerd 不允许模块顶层执行异步 IO，密钥只在本地回调请求中生成。
  keys ??= crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as Promise<CryptoKeyPair>
  return keys
}
const base64url = (value: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(value)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
const hex = (value: ArrayBuffer) =>
  Array.from(new Uint8Array(value), (byte) => byte.toString(16).padStart(2, '0')).join('')

async function signedCallback(
  url: string,
  jobId: string,
  deps: MediaHttpDeps,
  taskId: string,
  payload: unknown = result,
) {
  const body = JSON.stringify({ request_id: jobId, status: 'OK', payload })
  const timestamp = String(Math.floor(Date.now() / 1000))
  const user = 'local-fault-user'
  const encoder = new TextEncoder()
  const hash = hex(await crypto.subtle.digest('SHA-256', encoder.encode(body)))
  const signature = hex(
    await crypto.subtle.sign(
      'Ed25519',
      (await localKeys()).privateKey,
      encoder.encode([jobId, user, timestamp, hash].join('\n')),
    ),
  )
  const headers = {
    'content-type': 'application/json',
    'x-fal-webhook-request-id': jobId,
    'x-fal-webhook-user-id': user,
    'x-fal-webhook-timestamp': timestamp,
    'x-fal-webhook-signature': signature,
  }
  falCallbacks.set(taskId, { url, body, headers })
  const response = await handleMediaWebhook(
    new Request(url, { method: 'POST', body, headers }),
    'fal',
    deps,
  )
  if (!response.ok) throw new Error('Local signed webhook was rejected')
}

/** 重放 fal 首个尝试的真实格式回调（晚到）；旧尝试回调应返回 200 且不改变任务。 */
async function replayStaleFalCallback(taskId: string, deps: MediaHttpDeps) {
  const saved = falCallbacks.get(taskId)
  if (!saved) return true
  falCallbacks.delete(taskId)
  const response = await handleMediaWebhook(
    new Request(saved.url, { method: 'POST', body: saved.body, headers: saved.headers }),
    'fal',
    deps,
  )
  return response.status === 200
}

const toBase64 = (value: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(value)))
async function hmac(secret: Uint8Array<ArrayBuffer> | string, message: string) {
  const raw = typeof secret === 'string' ? new TextEncoder().encode(secret) : secret
  const key = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ])
  return toBase64(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message)))
}

/** Replicate 的 Standard Webhooks 回调：签名覆盖 `${id}.${timestamp}.${正文}`。 */
async function replicateCallback(url: string, prediction: unknown, deps: MediaHttpDeps) {
  const body = JSON.stringify(prediction)
  const id = `msg_${crypto.randomUUID().replaceAll('-', '')}`
  const timestamp = String(Math.floor(Date.now() / 1000))
  const key = Uint8Array.from(atob(replicateSecret.slice(6)), (char) => char.charCodeAt(0))
  const signature = await hmac(key, `${id}.${timestamp}.${body}`)
  const response = await handleMediaWebhook(
    new Request(url, {
      method: 'POST',
      body,
      headers: {
        'content-type': 'application/json',
        'webhook-id': id,
        'webhook-timestamp': timestamp,
        'webhook-signature': `v1,${signature}`,
      },
    }),
    'replicate',
    deps,
  )
  if (!response.ok) throw new Error('Local Replicate webhook was rejected')
}

/** kie 回调：`base64(HMAC-SHA256(taskId + "." + timestamp))`，正文只作通知。 */
async function kieCallback(url: string, taskId: string, deps: MediaHttpDeps) {
  const timestamp = String(Math.floor(Date.now() / 1000))
  const response = await handleMediaWebhook(
    new Request(url, {
      method: 'POST',
      body: JSON.stringify({ code: 200, msg: 'success', data: { taskId, state: 'success' } }),
      headers: {
        'content-type': 'application/json',
        'x-webhook-timestamp': timestamp,
        'x-webhook-signature': await hmac(kieSecret, `${taskId}.${timestamp}`),
      },
    }),
    'kie',
    deps,
  )
  if (!response.ok) throw new Error('Local kie webhook was rejected')
}

const requestUrl = (request: Parameters<typeof fetch>[0]) =>
  new URL(typeof request === 'string' ? request : request instanceof URL ? request : request.url)

/** 假 Replicate 上游：提交即完成，并按真实格式发送已签名回调；查询返回同一预测。 */
function replicateProvider(task: AiTask, deps: MediaHttpDeps): TaskMediaProvider {
  const { providerModelId } = readMediaTaskInput(task)
  const video = task.kind === 'video'
  const jobId = `rep${task.id.replaceAll('-', '').slice(0, 24)}a${task.providerAttempts.length}`
  const prediction = { id: jobId, status: 'succeeded', output: [replicateOutput(video)] }
  const fakeFetch: typeof fetch = async (request, init) => {
    const url = requestUrl(request)
    if (url.origin !== 'https://api.replicate.com')
      throw new Error('External local fixture request rejected')
    if (init?.method === 'POST' && url.pathname === `/v1/models/${providerModelId}/predictions`) {
      if (!(await replayStaleFalCallback(task.id, deps)))
        return Response.json({ detail: 'stale callback was not ignored' }, { status: 400 })
      const { webhook } = JSON.parse(String(init.body)) as { webhook?: string }
      if (webhook) await replicateCallback(webhook, prediction, deps)
      return Response.json({ id: jobId, status: 'starting' }, { status: 201 })
    }
    if (url.pathname === `/v1/predictions/${jobId}`) return Response.json(prediction)
    if (url.pathname === `/v1/predictions/${jobId}/cancel`) return Response.json(prediction)
    throw new Error('Unknown local Replicate request rejected')
  }
  return createReplicateMediaProvider({
    apiToken: 'local-fake',
    webhookSecret: replicateSecret,
    modelId: providerModelId,
    fetch: fakeFetch,
  })
}

/** 假 kie 上游：createTask 后发送签名回调，recordInfo 返回成功与 resultUrls。 */
function kieProvider(task: AiTask, deps: MediaHttpDeps): TaskMediaProvider {
  const { providerModelId } = readMediaTaskInput(task)
  const video = task.kind === 'video'
  const jobId = `kie_${task.id.replaceAll('-', '')}_a${task.providerAttempts.length}`
  const fakeFetch: typeof fetch = async (request, init) => {
    const url = requestUrl(request)
    if (url.origin !== 'https://api.kie.ai')
      throw new Error('External local fixture request rejected')
    if (init?.method === 'POST' && url.pathname === '/api/v1/jobs/createTask') {
      if (!(await replayStaleFalCallback(task.id, deps)))
        return Response.json({ code: 422, msg: 'stale callback was not ignored' })
      const { callBackUrl } = JSON.parse(String(init.body)) as { callBackUrl?: string }
      if (callBackUrl) await kieCallback(callBackUrl, jobId, deps)
      return Response.json({ code: 200, msg: 'success', data: { taskId: jobId } })
    }
    if (url.pathname === '/api/v1/jobs/recordInfo' && url.searchParams.get('taskId') === jobId)
      return Response.json({
        code: 200,
        msg: 'success',
        data: {
          taskId: jobId,
          state: 'success',
          resultJson: JSON.stringify({ resultUrls: [kieOutput(video)] }),
        },
      })
    throw new Error('Unknown local kie request rejected')
  }
  return createKieMediaProvider({
    apiKey: 'local-fake',
    webhookSecret: kieSecret,
    modelId: providerModelId,
    fetch: fakeFetch,
  })
}

// 原 Provider 仍执行提交、状态解析、取消与验签；夹具只替换网络传输，模式由生产 wrapper 注入。
function localProvider(task: AiTask, deps: MediaHttpDeps): TaskMediaProvider {
  const input = readMediaTaskInput(task)
  if (task.provider === 'workers-ai')
    return {
      id: 'workers-ai',
      capabilities: { synchronous: true, idempotentSubmit: true },
      async run() {
        return {
          outputs: [{ body: bytes, mime: 'image/png', width: 1, height: 1 }],
          usage: { images: 1 },
        }
      },
    }
  if (task.provider === 'replicate') return replicateProvider(task, deps)
  if (task.provider === 'kie') return kieProvider(task, deps)
  const falModel = input.providerModelId
  if (task.provider !== 'fal' || ![falImageModel, falVideoModel].includes(falModel))
    throw new AppError('AI_PROVIDER_NOT_CONFIGURED', 'Unknown local media provider')
  const jobId = `local_${task.id.replaceAll('-', '_')}`
  const fakeFetch: typeof fetch = async (request, init) => {
    const url = new URL(
      typeof request === 'string' ? request : request instanceof URL ? request : request.url,
    )
    const method = init?.method ?? 'GET'
    if (url.toString() === 'https://rest.fal.ai/.well-known/jwks.json')
      return Response.json({
        keys: [
          { x: base64url(await crypto.subtle.exportKey('raw', (await localKeys()).publicKey)) },
        ],
      })
    if (url.origin !== 'https://queue.fal.run')
      throw new Error('External local fixture request rejected')
    if (method === 'POST' && url.pathname === `/${falModel}`) {
      const callback = url.searchParams.get('fal_webhook')
      if (callback) await signedCallback(callback, jobId, deps, task.id, falResult(falModel))
      return Response.json({ request_id: jobId })
    }
    // 查询路径只用模型 ID 的前两段（fal 队列约定）。
    const path = `/${falModel.split('/').slice(0, 2).join('/')}/requests/${jobId}`
    if (method === 'GET' && url.pathname === `${path}/status`)
      return Response.json({ request_id: jobId, status: 'COMPLETED' })
    if (method === 'GET' && url.pathname === path) return Response.json(falResult(falModel))
    if (method === 'PUT' && url.pathname === `${path}/cancel`)
      return new Response(null, { status: 202 })
    throw new Error('Unknown local fal request rejected')
  }
  return createFalMediaProvider({
    apiKey: 'local-fake',
    modelId: input.providerModelId,
    fetch: fakeFetch,
  })
}

function localWorkflow(deps: MediaHttpDeps): Workflow<{ taskId: string }> {
  const instance = (id: string): WorkflowInstance => ({
    id,
    status: async () => ({ status: 'completed' }),
    terminate: async () => {},
    sendEvent: async () => {},
  })
  return {
    get: async (id) => instance(id),
    async create({ params }) {
      // 仅 harden-ai 本地入口设置：模拟 Workflow 调度延迟，任务在此期间保持 queued，供「排队中取消」复现；
      // 默认 0，其他本地入口行为不变。
      const delay =
        Number((env as { LOCAL_WORKFLOW_START_DELAY_MS?: string }).LOCAL_WORKFLOW_START_DELAY_MS) ||
        0
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
      const step: WorkflowStep = {
        do: async <T extends JsonValue>(
          _name: string,
          options: unknown,
          callback?: () => Promise<T>,
        ): Promise<T> => {
          const action = typeof options === 'function' ? (options as () => Promise<T>) : callback
          if (!action) throw new Error('Missing local step callback')
          return action()
        },
        sleep: async (_name, ms) => {
          await new Promise((resolve) => setTimeout(resolve, ms))
        },
        waitForEvent: async (_name, options) => {
          await new Promise((resolve) => setTimeout(resolve, options.timeoutMs))
          throw new Error('Local workflow event timeout')
        },
      }
      await runMediaTask(params.taskId, step, {
        db: deps.db,
        provider: (task) => localProvider(task, deps),
        params: async (task) => readMediaTaskInput(task).params,
        callbackOrigin: deps.env.APP_URL ?? 'http://localhost',
        callbackSecret: secret,
        faultEnv,
        persist: (task, output) =>
          persistMediaOutputs({
            db: deps.db,
            storage: env.FILES,
            copyOutput: createCloudflareMediaCopier(env.FILES, {
              fetch: async (request) => {
                const url =
                  typeof request === 'string'
                    ? request
                    : request instanceof URL
                      ? request.toString()
                      : request.url
                if (!outputUrls.has(url)) throw new Error('External local image request rejected')
                const mime = url.endsWith('.mp4') ? 'video/mp4' : 'image/png'
                return new Response(bytes, {
                  headers: { 'Content-Type': mime, 'Content-Length': String(bytes.length) },
                })
              },
            }),
            task,
            result: output,
            limits: {
              maxFileBytes: 1024,
              storageBytes: 1024 ** 3,
              allowedMimeTypes: ['image/png', 'video/mp4'],
              // 与生产一致：按当前尝试的服务商取产出主机白名单。
              allowedHosts: [...getMediaOutputHosts(task.provider)],
            },
          }),
      })
      return instance(params.taskId)
    },
  }
}

export function localHttpDeps<T extends MediaHttpDeps>(real: T): T {
  const deps = {
    ...real,
    env: {
      ...real.env,
      ...faultEnv,
      MEDIA_WEBHOOK_SECRET: secret,
      FAL_KEY: 'local-fake',
      REPLICATE_API_TOKEN: 'local-fake',
      REPLICATE_WEBHOOK_SECRET: replicateSecret,
      KIE_API_KEY: 'local-fake',
      KIE_WEBHOOK_SECRET: kieSecret,
    },
    providerFactory: (_env: unknown, task: AiTask) => localProvider(task, deps),
  }
  return { ...deps, workflow: { available: true, value: localWorkflow(deps) } }
}

export function localMediaAi(ai: WebAiRuntime): WebAiRuntime {
  return {
    ...ai,
    config: {
      ...ai.config,
      FAL_KEY: 'local-fake',
      MEDIA_WEBHOOK_SECRET: secret,
      REPLICATE_API_TOKEN: 'local-fake',
      REPLICATE_WEBHOOK_SECRET: replicateSecret,
      KIE_API_KEY: 'local-fake',
      KIE_WEBHOOK_SECRET: kieSecret,
    },
    workersAi: { available: true, value: { run: async () => bytes } },
  }
}
