import { sawTokenAddress, watchTokenAddress } from './token-address.ts'

/**
 * Clarity 的出站闸：文档到过带令牌的地址后，发往 clarity.ms 的上报全部丢弃，直到整页重载。
 * Clarity 自己监听 popstate 与 pushState，地址一变就按新地址重新采集，也没有按地址脱敏的接口；正文可能压缩，无法改写。
 * 它只用 `navigator.sendBeacon` 与 XMLHttpRequest 上报（2026-12-23 核对 clarity-js 源码 src/data/upload.ts），调用时才读取这两处，
 * 所以在插入脚本之前包住，脚本已启动、仍在下载、重载还没生效时都拦得住。丢弃时 sendBeacon 返回 true，免得它改用 XHR 重试。
 * https://github.com/microsoft/clarity/tree/master/packages/clarity-js
 */
let installed = false

export function installClarityGate() {
  if (installed) return
  installed = true
  watchTokenAddress()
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
