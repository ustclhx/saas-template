/// <reference lib="dom" />
import { expect, type Page } from '@playwright/test'

// 触屏点击区域相交检查（openspec add-ui-touch-targets 规则 1、2）：
// 带 touchHitClass / touchHitYClass 的控件在粗指针下用 ::after 把点击区域扩到 44，
// 扩展区盖住相邻控件的可见区域时，点邻居会误触它。这里按计算后的样式求出每个扩展区，
// 与页面上其他可点控件的可见外框逐对求交。
// 只算当前能接住点击的控件：被模态浮层挡在下面（pointer-events: none、inert、aria-hidden）或被别的元素盖住的不算。
// 局限：只检查调用时已渲染、可见的控件（折叠、未打开的浮层与别的断点下的布局不在内）；
// 扩展区按控件外框加 ::after 的 min-width / min-height 估算，不计滚动容器的裁切。
// 只要扩展区盖住邻居的可见外框就算一处，不看 DOM 顺序（实际点击落在顺序靠后的一个上），
// 所以宁可多报：两个扩展区只在间隙里互相重叠不算，盖住对方外框才算。
// 目标为空时检查会空转（类名改了或 ::after 取不到计算样式），所以同时断言找到的目标数。

const INTERACTIVE = [
  'a[href]',
  'button',
  'input:not([type="hidden"])',
  'select',
  'textarea',
  'summary',
  '[role="button"]',
  '[role="link"]',
  '[role="menuitem"]',
  '[role="menuitemradio"]',
  '[role="menuitemcheckbox"]',
  '[role="option"]',
  '[role="tab"]',
  '[role="checkbox"]',
  '[role="switch"]',
  '[role="radio"]',
].join(',')

/** 返回检查到的扩展区数量与盖住相邻控件可见区域的每一处。只在 pointer: coarse 下有意义 */
export async function touchHitOverlaps(page: Page, scope?: string) {
  return page.evaluate(
    ({ scope, interactive }) => {
      const root = scope ? document.querySelector(scope) : document.body
      if (!root) throw new Error(`${scope} not found`)
      // 判断遮挡时先让所有扩展区不接点击：否则被扩展区盖住中心的邻居会被当成「被遮挡」而漏检
      const probe = document.createElement('style')
      probe.textContent = '*::after { pointer-events: none !important; }'
      document.head.append(probe)
      const visible = (el: Element) => {
        const r = el.getBoundingClientRect()
        // 透明（如悬停才显示的操作）仍可点，不按 opacity 排除
        if (!(r.width > 1 && r.height > 1 && el.checkVisibility({ visibilityProperty: true })))
          return false
        // 接不住点击：禁用（pointer-events: none）、模态浮层下的背景（Radix 给 body 设 pointer-events: none 并隐藏其余节点）
        if (getComputedStyle(el).pointerEvents === 'none') return false
        if (el.closest('[inert], [aria-hidden="true"]')) return false
        // 中心点在视口内时，最上层的元素必须是它自己或它的后代，否则被浮层盖住
        const x = r.left + r.width / 2
        const y = r.top + r.height / 2
        if (x >= 0 && y >= 0 && x < innerWidth && y < innerHeight) {
          const top = document.elementFromPoint(x, y)
          if (top && !el.contains(top)) return false
        }
        return true
      }
      const describe = (el: Element) => {
        const name =
          el.getAttribute('aria-label') ??
          (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 32)
        return `<${el.tagName.toLowerCase()}> "${name}"`
      }
      const targets = [...root.querySelectorAll('[class*="pointer-coarse:after:min-h-11"]')]
        .filter(visible)
        .flatMap((el) => {
          const after = getComputedStyle(el, '::after')
          if (after.position !== 'absolute' || after.display === 'none') return []
          const r = el.getBoundingClientRect()
          const w = Math.max(r.width, Number.parseFloat(after.minWidth) || 0)
          const h = Math.max(r.height, Number.parseFloat(after.minHeight) || 0)
          const cx = r.left + r.width / 2
          const cy = r.top + r.height / 2
          return [{ el, left: cx - w / 2, right: cx + w / 2, top: cy - h / 2, bottom: cy + h / 2 }]
        })
      const others = [...document.querySelectorAll(interactive)].filter(visible)
      probe.remove()
      const found: string[] = []
      for (const hit of targets)
        for (const other of others) {
          if (other === hit.el || other.contains(hit.el) || hit.el.contains(other)) continue
          const r = other.getBoundingClientRect()
          const x = Math.min(hit.right, r.right) - Math.max(hit.left, r.left)
          const y = Math.min(hit.bottom, r.bottom) - Math.max(hit.top, r.top)
          // 0.5px 以内是亚像素取整，算作贴边
          if (x > 0.5 && y > 0.5)
            found.push(
              `${describe(hit.el)} 的点击区域盖住 ${describe(other)} ${x.toFixed(1)}×${y.toFixed(1)}px`,
            )
        }
      return { targets: targets.length, overlaps: found }
    },
    { scope, interactive: INTERACTIVE },
  )
}

/** `minTargets`：至少要检查到的扩展区数量，防止选择器或样式失效后检查空转 */
export async function expectNoTouchHitOverlap(
  page: Page,
  { scope, minTargets = 1 }: { scope?: string; minTargets?: number } = {},
) {
  const coarse = await page.evaluate(() => matchMedia('(pointer: coarse)').matches)
  expect(coarse, '相交检查需要 pointer: coarse').toBe(true)
  const { targets, overlaps } = await touchHitOverlaps(page, scope)
  expect(targets, '检查到的触屏扩展区数量').toBeGreaterThanOrEqual(minTargets)
  expect(overlaps, overlaps.join('\n')).toEqual([])
  return targets
}
