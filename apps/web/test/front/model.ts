import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

/** 回复分成这些段，每段间隔 100 毫秒 */
export const REPLY = Array.from({ length: 15 }, (_, index) => `word${index} `)

/** 本机的 OpenAI 兼容接口，只监听回环地址；`GET /state` 返回已完整送出的回复数 */
export async function startModel() {
  let finished = 0
  const server = createServer(async (request, response) => {
    if (request.url === '/state') return response.end(JSON.stringify({ finished }))
    for await (const _ of request);
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (delta: object, finish_reason: string | null = null, usage?: object) =>
      response.write(
        `data: ${JSON.stringify({
          id: 'local',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'local',
          choices: [{ index: 0, delta, finish_reason }],
          ...(usage && { usage }),
        })}\n\n`,
      )
    send({ role: 'assistant', content: '' })
    for (const content of REPLY) {
      await new Promise((done) => setTimeout(done, 100))
      if (response.destroyed) return
      send({ content })
    }
    send({}, 'stop', { prompt_tokens: 10, completion_tokens: 15, total_tokens: 25 })
    response.end('data: [DONE]\n\n')
    finished++
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    stop: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}
