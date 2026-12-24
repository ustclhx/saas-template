import { sawTokenAddress, watchTokenAddress } from './token-address.ts'

type Clarity = (...args: unknown[]) => void

let clarity: Clarity | undefined
let stopped = false

/**
 * 停掉这份文档里的 Clarity，直到下一次整页打开。首次到过带令牌的地址时调用一次。只有出站闸不够：SDK 会继续采集，并留着每条没有回音的上报等待重试。
 * `clarity('stop')` 让它停止采集、清空待发与待重试的记录。它停掉后还会自己重启（换地址 250 毫秒后、闲置后再操作），
 * 晚到的脚本也会启动，这些都要先给 `window.clarity` 赋值（2026-12-24 核对 clarity-js 0.8.78 的 src/clarity.ts、src/queue.ts），
 * 所以停掉后由下面的 setter 接住：启动参数不交给它，已经启动的随即停掉。
 */
function stopClarity() {
  stopped = true
  const running = clarity
  clarity = idleClarity()
  // 有 v 的是 SDK 本身，没有的只是排队用的函数
  if (running && 'v' in running) running('stop')
}

/** 代替 SDK 的空函数。标签脚本与 SDK 会从它的 q 里取回启动参数，只留这一条，其余调用丢弃。 */
function idleClarity(): Clarity {
  const idle: Clarity & { q: unknown[][] } = Object.assign(
    (...args: unknown[]) => {
      if (args[0] === 'start') idle.q = [args]
    },
    { q: [] },
  )
  return idle
}

function ownClarityGlobal() {
  const page = window as Window & { clarity?: Clarity }
  clarity = page.clarity
  Object.defineProperty(page, 'clarity', {
    configurable: true,
    get: () => clarity,
    set(value: Clarity) {
      clarity = stopped ? idleClarity() : value
      // 赋值时 SDK 还在启动途中，等它启动完再停；没启动时 stop 什么也不做
      if (stopped) queueMicrotask(() => value('stop'))
    },
  })
}

/**
 * Clarity 的出站闸：水合后文档到过带令牌的地址（token-address.ts），发往 clarity.ms 的上报全部丢弃，直到下一次整页打开。
 * Clarity 自己监听 popstate 与 pushState，地址一变就按新地址重新采集，也没有按地址脱敏的接口；正文可能压缩，无法改写。
 * 它只用 `navigator.sendBeacon` 与 XMLHttpRequest 上报（2026-12-23 核对 clarity-js 源码 src/data/upload.ts），调用时才读取这两处，
 * 所以在插入脚本之前包住，脚本已启动、仍在下载时都拦得住。丢弃时 sendBeacon 返回 true，免得它改用 XHR 重试。
 * 到过的当下就停掉 SDK（{@link stopClarity}），闸仍保留：停止时的最后一次上报、停止前正在压缩的上报都由它拦下。
 * https://github.com/microsoft/clarity/tree/master/packages/clarity-js
 */
let installed = false

export function installClarityGate() {
  if (installed) return
  installed = true
  ownClarityGlobal()
  watchTokenAddress(stopClarity)
  const blocked = (url: string | URL) => {
    if (!URL.canParse(url, window.location.href)) return false
    return (
      /(?:^|\.)clarity\.ms$/.test(new URL(url, window.location.href).hostname) && sawTokenAddress()
    )
  }
  const sendBeacon = Navigator.prototype.sendBeacon
  Navigator.prototype.sendBeacon = function (url, data) {
    return blocked(url) || sendBeacon.call(this, url, data)
  }
  const urls = new WeakMap<XMLHttpRequest, string | URL>()
  const { open, send } = XMLHttpRequest.prototype
  XMLHttpRequest.prototype.open = function (
    this: XMLHttpRequest,
    ...args: Parameters<XMLHttpRequest['open']>
  ) {
    urls.set(this, args[1])
    open.apply(this, args)
  } as XMLHttpRequest['open']
  XMLHttpRequest.prototype.send = function (body) {
    const url = urls.get(this)
    if (url === undefined || !blocked(url)) send.call(this, body)
  }
}
