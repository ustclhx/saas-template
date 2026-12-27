/// <reference lib="dom" />
import { expect, type Page } from '@playwright/test'

// 触屏点击区域相交检查（openspec add-ui-touch-targets 规则 1、2）：
// 带 touchHitClass / touchHitYClass 的控件在粗指针下用 ::after 把点击区域扩到 44，
// 扩展区盖住相邻控件的可见区域时，点邻居会误触它。这里按计算后的样式求出每个扩展区，
// 与页面上其他可点控件的可见外框逐对求交。
// 只算当前能接住点击的控件：被模态浮层挡在下面（pointer-events: none、inert、aria-hidden）或被别的元素盖住的不算。
// 局限：只检查调用时已渲染、可见的控件（折叠、未打开的浮层与别的断点下的布局不在内）；
// 扩展区按 ::after 计算后的位置与尺寸求出（控件为定位元素时；否则按控件外框加 min-width / min-height 居中估算），
// 不计滚动容器的裁切。
// 一方在固定定位的层里（悬浮按钮、吸底栏，也包括 Radix popper 弹层与非模态面板）、另一方随页面滚动时照常检查，
// 只放过较短方向上重叠不超过 1px 的情况（CROSS_LAYER_TOLERANCE）：悬浮按钮贴着滚动内容时的取整交叠
// （画廊页「Ask AI」与 /dev/ui 嵌入式对话的悬浮按钮各 1px）。小按钮的扩展区伸出非模态弹层边缘、盖住页面控件仍会查到。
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

/** 跨层（固定定位层与随页面滚动的内容）配对时，较短方向上不超过这个值的重叠不算一处（收尾评审 S1） */
export const CROSS_LAYER_TOLERANCE = 1

/** 返回检查到的扩展区数量与盖住相邻控件可见区域的每一处。只在 pointer: coarse 下有意义 */
export async function touchHitOverlaps(
  page: Page,
  scope?: string,
  crossLayerTolerance = CROSS_LAYER_TOLERANCE,
) {
  return page.evaluate(
    ({ scope, interactive, crossLayerTolerance }) => {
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
      const hitElements = [
        ...root.querySelectorAll('[class*="pointer-coarse:after:min-h-11"]'),
      ].filter(visible)
      const targets = hitElements.flatMap((el) => {
        const after = getComputedStyle(el, '::after')
        if (after.position !== 'absolute' || after.display === 'none') return []
        const r = el.getBoundingClientRect()
        const style = getComputedStyle(el)
        // 优先按计算后的样式求扩展区的实际位置（以控件为定位参照：内边距盒左上角 + left/top + translate），
        // 这样只向一侧扩展的写法（如登录页「忘记密码」只向下扩）也能如实检查；
        // 取不到数值（inline 等）时退回「以控件为中心、不小于 min 尺寸」的估算
        const [w, h, left, top] = [after.width, after.height, after.left, after.top].map((v) =>
          Number.parseFloat(v),
        ) as [number, number, number, number]
        if (
          style.position !== 'static' &&
          style.display !== 'inline' &&
          [w, h, left, top].every(Number.isFinite)
        ) {
          // Tailwind v4 的 translate-* 写在独立的 translate 属性上（不在 transform 里），百分比相对扩展区自身尺寸
          const m = new DOMMatrixReadOnly(after.transform === 'none' ? undefined : after.transform)
          const [tx = '0px', ty = '0px'] =
            after.translate === 'none' ? [] : after.translate.split(/\s+/)
          const shift = (value: string, size: number) =>
            value.endsWith('%')
              ? (Number.parseFloat(value) / 100) * size
              : Number.parseFloat(value) || 0
          const x =
            r.left + (Number.parseFloat(style.borderLeftWidth) || 0) + left + m.e + shift(tx, w)
          const y =
            r.top + (Number.parseFloat(style.borderTopWidth) || 0) + top + m.f + shift(ty, h)
          return [{ el, left: x, right: x + w, top: y, bottom: y + h }]
        }
        const ew = Math.max(r.width, Number.parseFloat(after.minWidth) || 0)
        const eh = Math.max(r.height, Number.parseFloat(after.minHeight) || 0)
        const cx = r.left + r.width / 2
        const cy = r.top + r.height / 2
        return [
          { el, left: cx - ew / 2, right: cx + ew / 2, top: cy - eh / 2, bottom: cy + eh / 2 },
        ]
      })
      // 元素自身裁切（truncate / overflow-hidden）会把扩出去的部分裁掉，截断要放在内层元素；
      // 扩展区没有超出控件（控件本身已够大）时裁切没有影响
      const clipped = targets
        .filter(({ el, left, right, top, bottom }) => {
          const r = el.getBoundingClientRect()
          return (
            getComputedStyle(el).overflow !== 'visible' &&
            (r.left - left > 0.5 ||
              right - r.right > 0.5 ||
              r.top - top > 0.5 ||
              bottom - r.bottom > 0.5)
          )
        })
        .map(({ el }) => `${describe(el)} 自身裁切，点击区域扩不出去`)
      const others = [...document.querySelectorAll(interactive)].filter(visible)
      /** 相交区域里邻居是否真的露在最上层：在区域内取 3×3 个点，视口内的点都落在别的元素上（如邻居被打开的弹层盖住）时不算。
       *  区域完全在视口外时取不到点，照旧算一处 */
      const exposed = (other: Element, l: number, t: number, w: number, h: number) => {
        let sampled = false
        for (const fx of [0.1, 0.5, 0.9])
          for (const fy of [0.1, 0.5, 0.9]) {
            const x = l + w * fx
            const y = t + h * fy
            if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue
            sampled = true
            const top = document.elementFromPoint(x, y)
            if (top && (top === other || other.contains(top))) return true
          }
        return !sampled
      }
      const found: string[] = []
      /** 在固定定位的层里（悬浮按钮、吸底栏、Radix popper 弹层等）：与随页面滚动的内容配对时放宽 1px（见文件头） */
      const inFixedLayer = (el: Element) => {
        for (let node: Element | null = el; node; node = node.parentElement)
          if (getComputedStyle(node).position === 'fixed') return true
        return false
      }
      for (const hit of targets)
        for (const other of others) {
          if (other === hit.el || other.contains(hit.el) || hit.el.contains(other)) continue
          const r = other.getBoundingClientRect()
          const left = Math.max(hit.left, r.left)
          const top = Math.max(hit.top, r.top)
          const x = Math.min(hit.right, r.right) - left
          const y = Math.min(hit.bottom, r.bottom) - top
          // 0.5px 以内是亚像素取整，算作贴边；跨层配对时较短方向上不超过 crossLayerTolerance 的也不算。
          // 比较用的是 getBoundingClientRect 的原始小数（不取整）；两处跨层交叠现在实测都是 1.0，
          // 正好落在 <= 1 内，常量保持 1，不再放宽
          // （更宽会放过扩展区伸出弹层边缘、真正盖住页面控件的情况）。
          const crossLayer = inFixedLayer(hit.el) !== inFixedLayer(other)
          if (crossLayer && Math.min(x, y) <= crossLayerTolerance) continue
          if (x > 0.5 && y > 0.5 && exposed(other, left, top, x, y))
            found.push(
              `${describe(hit.el)} 的点击区域盖住 ${describe(other)} ${x.toFixed(1)}×${y.toFixed(1)}px`,
            )
        }
      probe.remove()
      return { targets: targets.length, overlaps: found, clipped }
    },
    { scope, interactive: INTERACTIVE, crossLayerTolerance },
  )
}

/** `minTargets`：至少要检查到的扩展区数量，防止选择器或样式失效后检查空转 */
export async function expectNoTouchHitOverlap(
  page: Page,
  { scope, minTargets = 1 }: { scope?: string; minTargets?: number } = {},
) {
  const coarse = await page.evaluate(() => matchMedia('(pointer: coarse)').matches)
  expect(coarse, '相交检查需要 pointer: coarse').toBe(true)
  const { targets, overlaps, clipped } = await touchHitOverlaps(page, scope)
  expect(targets, '检查到的触屏扩展区数量').toBeGreaterThanOrEqual(minTargets)
  expect(overlaps, overlaps.join('\n')).toEqual([])
  expect(clipped, clipped.join('\n')).toEqual([])
  return targets
}
