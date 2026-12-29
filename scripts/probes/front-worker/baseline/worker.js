// 东京、首尔、法兰克福的临时探针（任务 5.2、6.2）。口令不对一律 404；只会请求 measure.js 里写死的预发域名。
// 不绑定任何存储，不写日志；登录账号由请求体传入，用完即弃。
import { measurePage, PAGES, signInFlow } from './measure.js'

const hex = (buffer) =>
  [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('')

export default {
  async fetch(request, env) {
    const token = new TextEncoder().encode(request.headers.get('x-probe-token') ?? '')
    const digest = hex(await crypto.subtle.digest('SHA-256', token))
    if (request.method !== 'POST' || !env.TOKEN_SHA256 || digest !== env.TOKEN_SHA256)
      return new Response(null, { status: 404 })
    const { target, account } = await request.json()
    if (target === 'flow') return Response.json(await signInFlow(account))
    if (!Object.hasOwn(PAGES, target) && target !== 'pricing-data' && target !== 'health')
      return new Response(null, { status: 400 })
    return Response.json(await measurePage(target))
  },
}
