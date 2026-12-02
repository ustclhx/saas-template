// 来源：fluid-functionalism size-context（2026-11，https://www.fluidfunctionalism.com/r/size-context.json，MIT）
// 适配：radix-ui 统一包导入、包内相对路径、去掉 "use client"；其余改动见 packages/ui/UPSTREAM.md
import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from 'react'
import {
  fieldTouchClass,
  type TypeScalePair,
  type TypeScaleRole,
  type TypeScaleStep,
  typeClass,
  typeClasses,
  typeScale,
  typeStyles,
} from './type-scale.ts'

type SizeVariant = 'default' | 'compact'

interface SizeClasses {
  /** The variant these classes belong to — handy for conditionals. */
  variant: SizeVariant
  /** Bounded control height — buttons, inputs, select triggers, tabs —
   *  AND list/menu rows (select options, dropdown, checkbox and radio rows).
   *  One token by design: a popup row lines up with the trigger that opened
   *  it because they share this height.
   *  模板改动：default 档在触屏（粗指针）上为 44px（`pointer-coarse:h-11`），compact 档不变；
   *  鼠标设备上不受影响。 */
  control: string
  /** Height of stacked list/menu rows — select, combobox, dropdown and
   *  command-menu options. Same as `control` on a mouse.
   *  模板改动（openspec add-ui-touch-targets 决策 6）：上下紧挨的选项行在触屏上不分密度一律 44px——
   *  行与行之间没有间隙，紧凑档无法只扩大点击区域而不盖住邻行；选项都在弹出层里，变高不影响页面布局。
   *  因此紧凑档在触屏上「弹出行与触发器同高」不再成立（触发器 28，选项 44）。 */
  row: string
  /** `control` as a number, for consumers that need raw pixels.
   *  模板改动：数值不随媒体查询变化，触屏上 default 档的实际高度为 44。 */
  controlHeight: number
  /** Tab trigger height inside a padded segmented list. Sized so
   *  `segmentPad` + `segmentItem` adds back up to the control height —
   *  the segmented control's outer box stays on the same ladder.
   *  模板改动：default 档在触屏上为 36px，加 `segmentPad` 的 p-1 正好 44。 */
  segmentItem: string
  /** Padding of the segmented list around its tabs. */
  segmentPad: string
  /** Body text inside controls (size + line height), same as `type.body`.
   *  Its 20px line box (18px compact) is what puts a padded row on the
   *  ladder: 8 + 20 + 8 = 36, 5 + 18 + 5 = 28. */
  text: string
  /** `text` for an editable field: the same body role, plus 16px on touch
   *  screens (`fieldTouchClass`), since iOS Safari zooms the page into a
   *  focused field set under 16px. */
  field: string
  /** One class string per type role at this step (size + leading). */
  type: Record<TypeScaleRole, string>
  /** Horizontal padding of bounded controls (select trigger, inputs). */
  px: string
  /** Horizontal padding of list/menu rows, which sit inside a padded popup
   *  or group and need less inset than a bounded control. */
  itemPx: string
  /** Gap between an icon / control glyph and its label, and between
   *  neighbouring controls in a row (toolbars, filter bars, button
   *  clusters). Density is spacing as much as control height, so the
   *  compact step halves it. */
  gap: string
  /** Glyph size in px: leading/trailing icons inside controls, and the
   *  checkbox square / radio circle. */
  icon: number
}

const sizeMap: Record<SizeVariant, SizeClasses> = {
  // 36px — the default control height. Matches a 13px label with comfortable
  // breathing room and keeps controls a workable pointer target.
  default: {
    variant: 'default',
    // 模板改动：触屏（粗指针）上为 44px 触控目标，鼠标设备不变
    control: 'h-9 pointer-coarse:h-11',
    row: 'h-9 pointer-coarse:h-11',
    controlHeight: 36,
    segmentItem: 'h-7 pointer-coarse:h-9',
    segmentPad: 'p-1',
    text: typeClasses.default.body,
    field: `${typeClasses.default.body} ${fieldTouchClass}`,
    type: typeClasses.default,
    px: 'px-3',
    itemPx: 'px-2',
    gap: 'gap-2',
    icon: 16,
  },
  // 28px — the compact height for dense surfaces: filter bars, toolbars,
  // table headers, sidebars. One step down in text (12px) and icon (14px)
  // so the whole control shrinks together, not just its box.
  compact: {
    variant: 'compact',
    control: 'h-7',
    row: 'h-7 pointer-coarse:h-11',
    controlHeight: 28,
    segmentItem: 'h-6',
    segmentPad: 'p-0.5',
    text: typeClasses.compact.body,
    field: `${typeClasses.compact.body} ${fieldTouchClass}`,
    type: typeClasses.compact,
    px: 'px-2.5',
    itemPx: 'px-1.5',
    gap: 'gap-1',
    icon: 14,
  },
}

// 模板改动：触屏（粗指针）触控目标的类名（openspec add-ui-touch-targets 决策 2）。
// 外观小于 44 的控件不长高，而是用 ::after 把点击区域扩到不小于 44×44，以控件为中心；
// 控件本身已不小于 44 时与控件重合，没有副作用。Button 的 ::before 是底色层，所以用 ::after。
// 使用方必须是定位元素（relative / absolute / fixed / sticky）：::after 以最近的定位祖先为参照，
// 控件是 static 时扩展区会以外层某个定位元素为参照（size-full 取它的尺寸），盖住一大片无关区域。
// Button 自带 relative，并在 className 含 static 时隐藏 ::after 兜底（button.tsx）。
// 扩展区会盖住间距小于扩展量的相邻控件：相邻触控目标的可见外框之间至少 8px（§4 触控目标规则 1、2），
// 由 apps/web/e2e/touch-hit.ts 的相交检查核对（ui-preview 与 touch-targets 两组 e2e）。
// 绝对定位的 ::after 计入滚动容器的可滚动区域：贴着 overflow-auto 容器边缘时会多出滚动范围（规则 3）。
const touchHitClass =
  'pointer-coarse:after:absolute pointer-coarse:after:top-1/2 pointer-coarse:after:left-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 pointer-coarse:after:-translate-1/2'
/** 只做纵向扩展：用于横向排得很紧、不能加大间距的一组图标按钮，横向点击区域保持可见宽度。
 *  `min-w-0` 让它经 `cn()` 叠在 Button（基础类带 touchHitClass）上时，去掉 touchHitClass 的横向 44 下限 */
const touchHitYClass =
  'pointer-coarse:after:absolute pointer-coarse:after:top-1/2 pointer-coarse:after:left-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-w-0 pointer-coarse:after:min-h-11 pointer-coarse:after:-translate-1/2'
/** 带标签的整行（RadioGroup 行、Switch 行、包住 Checkbox 的 Label）在触屏上的行高下限 */
const touchRowClass = 'pointer-coarse:min-h-11'

/** The type scale resolved for the active ladder step (font size in px per
 *  role): explicit override > surrounding SizeProvider > "default". Line
 *  heights live in `typeStyles` and the --lh-* tokens. */
function useTypeScale(override?: SizeVariant | null): Record<TypeScaleRole, number> {
  const variant = useSizeVariant(override)
  return {
    display: typeScale.display[variant],
    title: typeScale.title[variant],
    subtitle: typeScale.subtitle[variant],
    body: typeScale.body[variant],
    caption: typeScale.caption[variant],
    micro: typeScale.micro[variant],
    heading: typeScale.heading[variant],
    'heading-lg': typeScale['heading-lg'][variant],
    hero: typeScale.hero[variant],
  }
}

interface SizeContextValue {
  size: SizeVariant
  setSize: (size: SizeVariant) => void
  classes: SizeClasses
}

const SizeContext = createContext<SizeContextValue | null>(null)

/** Resolve the active size variant: explicit prop > provider > "default". */
function useSizeVariant(override?: SizeVariant | null): SizeVariant {
  const ctx = useContext(SizeContext)
  return override ?? ctx?.size ?? 'default'
}

/** Resolve size classes: explicit prop > provider > "default". */
function useSize(override?: SizeVariant | null): SizeClasses {
  return sizeMap[useSizeVariant(override)]
}

function useSizeContext() {
  const ctx = useContext(SizeContext)
  if (!ctx) throw new Error('useSizeContext must be used within a SizeProvider')
  return ctx
}

function SizeProvider({
  children,
  size,
  defaultSize = 'default',
}: {
  children: ReactNode
  /** Controlled variant — pin a whole region to one size (e.g. a compact
   *  filter bar). Overrides internal state. */
  size?: SizeVariant
  defaultSize?: SizeVariant
}) {
  const [internalSize, setInternalSize] = useState<SizeVariant>(defaultSize)
  const isControlled = size !== undefined
  const resolved = size ?? internalSize

  // Controlled providers ignore setSize entirely — a background write to the
  // shadowed internal state would pop back out if the size prop were later
  // removed.
  const setSize = useCallback(
    (next: SizeVariant) => {
      if (isControlled) return
      setInternalSize(next)
    },
    [isControlled],
  )

  const value = useMemo(
    () => ({ size: resolved, setSize, classes: sizeMap[resolved] }),
    [resolved, setSize],
  )

  return <SizeContext.Provider value={value}>{children}</SizeContext.Provider>
}

export type { SizeClasses, SizeVariant, TypeScalePair, TypeScaleRole, TypeScaleStep }
export {
  fieldTouchClass,
  SizeProvider,
  sizeMap,
  touchHitClass,
  touchHitYClass,
  touchRowClass,
  typeClass,
  typeClasses,
  typeScale,
  typeStyles,
  useSize,
  useSizeContext,
  useSizeVariant,
  useTypeScale,
}
