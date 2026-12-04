import { PassThrough } from 'node:stream'
import { expect, it, vi } from 'vitest'

// 模拟传输：先回响应头，响应体永不结束，用来确认收到响应头就按状态码定结果
const responses = vi.hoisted(() => [] as PassThrough[])
vi.mock('node:https', () => ({
  request: (
    _url: URL,
    _options: unknown,
    onResponse: (res: PassThrough & { statusCode: number; headers: object }) => void,
  ) => {
    const req = new PassThrough()
    req.end = (() => {
      const res = Object.assign(new PassThrough(), {
        statusCode: 401,
        headers: { 'content-type': 'text/plain' },
      })
      responses.push(res)
      res.write('unauthorized')
      queueMicrotask(() => onResponse(res))
      return req
    }) as never
    return req
  },
}))

const { publicFetch } = await import('../src/node/public-fetch.ts')
const { sendOperationsChannel, useWebhookFetch } = await import(
  '../src/notifications/operations.ts'
)

const resolver = (
  _host: string,
  _options: { all: true },
  callback: (error: null, addresses: { address: string; family: number }[]) => void,
) => callback(null, [{ address: '93.184.216.34', family: 4 }])

it('收到 401 响应头即返回，并释放迟迟不结束的响应流', async () => {
  const response = await publicFetch('https://hooks.example.com/x', { method: 'POST' }, resolver)
  expect(response.status).toBe(401)
  expect(responses.at(-1)?.destroyed).toBe(true)
})

it('自托管通用 webhook 返回 401 且响应体挂起时判为拒收，不当作暂时失败', async () => {
  useWebhookFetch((input, init) => publicFetch(input, init, resolver))
  const error = await sendOperationsChannel(
    'webhook',
    {
      telegramBotToken: '',
      telegramChatId: '',
      discordWebhookUrl: '',
      webhookUrl: 'https://hooks.example.com/x',
      webhookSecret: '',
    },
    { event: 'refund.requested', sourceId: 'refund-1', amount: 1, currency: 'USD' },
  ).catch((e: unknown) => e)
  expect(error).toMatchObject({ code: 'OPERATIONS_WEBHOOK_REJECTED', status: 422 })
})
