// 代替主 Worker 与前置产物同进程运行，只用来看前置怎样转交：抛错、业务 503、请求体、流与断开。
// 绑定必须真的抛错才算主 Worker 故障；停掉进程得到的 503 是 wrangler 代理自己返回的。
let aborted = false

export default {
  async fetch(request) {
    const { pathname } = new URL(request.url)
    if (pathname === '/api/throw') throw new Error('fault-main secret-token')
    if (pathname === '/api/busy') {
      const headers = new Headers({ 'retry-after': '7', 'cache-control': 'private', 'x-busy': '1' })
      headers.append('set-cookie', 'a=1; Path=/')
      headers.append('set-cookie', 'b=2; Path=/; HttpOnly')
      return new Response('busy', { status: 503, headers })
    }
    if (pathname === '/api/digest') {
      const body = await request.arrayBuffer()
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', body))
      return Response.json({
        method: request.method,
        size: body.byteLength,
        sha256: Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join(''),
        signature: request.headers.get('x-signature'),
      })
    }
    if (pathname === '/api/stream') {
      aborted = false
      let timer
      // 断开时整个调用会被结束，流的 cancel 不一定被调用，以请求的 abort 为准
      request.signal.addEventListener('abort', () => {
        aborted = true
        clearInterval(timer)
      })
      return new Response(
        new ReadableStream({
          start(controller) {
            timer = setInterval(() => controller.enqueue(new TextEncoder().encode('tick\n')), 50)
          },
        }),
        // 与对话相同的类型：纯文本会被本地的压缩层攒住，看不出是否边生成边到达
        { headers: { 'content-type': 'text/event-stream' } },
      )
    }
    if (pathname === '/api/stream/state') return Response.json({ aborted })
    return new Response('main')
  },
}
