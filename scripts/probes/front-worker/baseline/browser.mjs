// 本机浏览器：表单多久可用、金额多久出现（design 7.2 的合成值要用）。只读打开页面，不登录、不提交。
// 用法：ego-browser nodejs < scripts/probes/front-worker/baseline/browser.mjs > 结果文件
// 脚本与样式走浏览器缓存，测的是首字节之后的解析与脚本执行，不含下载。
const PAGES = ['/login', '/register', '/forgot-password', '/pricing']
const ROUNDS = 10
// 已有的未登录档案
const task = await taskSpace(`front baseline ${Date.now()}`, { profileId: 'PR384-Review-Blank' })
const page = task.page('p1')
await page.cdp('Page.enable')
await page.cdp('Page.addScriptToEvaluateOnNewDocument', {
  source: `(() => {
    const ready = () => location.pathname.endsWith('/pricing')
      ? /[$¥€]\\s?\\d/.test(document.querySelector('main')?.innerText ?? '')
      : Boolean(document.querySelector('form fieldset:not([disabled])'))
    const timer = setInterval(() => { if (ready()) { window.__readyAt = performance.now(); clearInterval(timer) } }, 10)
  })()`,
})
for (let round = 0; round <= ROUNDS; round++) {
  for (const path of PAGES) {
    await page.goto(`https://staging-app.ezarouter.cc${path}`)
    let error = null
    try {
      await page.waitForFunction(() => window.__readyAt > 0, undefined, { timeout: 5_000 })
    } catch {
      error = '5 秒内没有出现'
    }
    const timing = await page.evaluate(() => {
      const { responseStart, domContentLoadedEventEnd } =
        performance.getEntriesByType('navigation')[0]
      return { responseStart, domContentLoadedEventEnd, readyAt: window.__readyAt ?? null }
    })
    // 第一轮要下载脚本，不计入
    if (round > 0)
      console.log(
        JSON.stringify({
          at: new Date().toISOString(),
          path,
          error,
          responseStartMs: Math.round(timing.responseStart),
          readyMs: timing.readyAt && Math.round(timing.readyAt),
          afterFirstByteMs: timing.readyAt && Math.round(timing.readyAt - timing.responseStart),
        }),
      )
  }
}
console.log(JSON.stringify({ visibility: await page.evaluate(() => document.visibilityState) }))
await task.finish({ keep: [] })
