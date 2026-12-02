import { expect, test } from '@playwright/test'
import { touchHitOverlaps } from './touch-hit.ts'

// 相交检查本身的用例（add-ui-touch-targets 收尾评审 S1）：用构造的页面核对跨层配对的判定，不依赖开发服务器上的页面。
// 固定定位层与随页面滚动的内容照常配对，只放过较短方向上不超过 1px 的重叠。

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })

// 与 @saas/ui 的 touchHitClass 等效的扩展区：以控件为中心、不小于 44×44。
// 目标按类名含 pointer-coarse:after:min-h-11 选出（touch-hit.ts），这里另用 .hit 写样式
const STYLE = `
  body { margin: 0; font: 14px sans-serif; }
  button { box-sizing: border-box; margin: 0; padding: 0; border: 1px solid; background: #fff; }
  @media (pointer: coarse) {
    .hit { position: relative; }
    .hit::after {
      content: ''; position: absolute; top: 50%; left: 50%;
      width: 100%; height: 100%; min-width: 44px; min-height: 44px; translate: -50% -50%;
    }
  }
`

test('扩展区伸出非模态弹层边缘、盖住页面控件时会查到', async ({ page }) => {
  await page.setContent(`
    <style>${STYLE}</style>
    <!-- 页面控件：随页面滚动 -->
    <button id="page-control" style="position:absolute; top:200px; left:20px; width:160px; height:36px">Save</button>
    <!-- 非模态弹层：与 Radix popper 一样由固定定位的外层定位，底边离页面控件 4px -->
    <div style="position:fixed; top:100px; left:20px; width:200px; height:96px; background:#eee">
      <button class="hit pointer-coarse:after:min-h-11"
        style="position:absolute; left:8px; bottom:0; width:24px; height:24px" aria-label="Pin">P</button>
    </div>
  `)
  expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true)
  const { targets, overlaps } = await touchHitOverlaps(page)
  expect(targets).toBe(1)
  // 24 高的按钮贴着弹层底边，扩展区向下伸出 10px，越过 4px 间隙盖住页面控件 6px（横向 20–62）
  expect(overlaps).toEqual([
    expect.stringMatching(/"Pin" 的点击区域盖住 <button> "Save" 42\.0×6\.0px/),
  ])
})

test('悬浮按钮与滚动内容只交叠 1px 时不算', async ({ page }) => {
  await page.setContent(`
    <style>${STYLE}</style>
    <button id="page-control" style="position:absolute; top:700px; left:20px; width:160px; height:36px">Load more</button>
    <!-- 悬浮按钮：32 高，扩展区上缘比页面控件下缘高 1px -->
    <div style="position:fixed; top:741px; left:20px">
      <button class="hit pointer-coarse:after:min-h-11" style="display:block; width:32px; height:32px" aria-label="Ask AI">A</button>
    </div>
  `)
  const { targets, overlaps } = await touchHitOverlaps(page)
  expect(targets).toBe(1)
  expect(overlaps).toEqual([])
  // 同一布局不放宽时（收窄前的严格配对）会报出这 1px
  const strict = await touchHitOverlaps(page, undefined, 0)
  expect(strict.overlaps).toEqual([
    expect.stringMatching(/"Ask AI" 的点击区域盖住 <button> "Load more" 38\.0×1\.0px/),
  ])
})
