import {
  cn,
  type TypeScaleRole,
  typeClasses,
  typeScaleRoles,
  typeStyles,
  wideTypeStyles,
} from '@saas/ui'
import { m } from '../../paraglide/messages.js'
import { PreviewSection, Specimen } from './layout.tsx'

type Density = 'default' | 'compact'

const DENSITIES = ['default', 'compact'] as const satisfies readonly Density[]

// 从大到小排列（同字号保持 typeStyles 中的顺序：subtitle 在 body 前）
const ROLES = [...typeScaleRoles].sort(
  (a, b) => typeStyles[b].default.size - typeStyles[a].default.size,
)

// 字重与字距属于页面，样张按设计稿 D1 的写法给出，角色本身只管字号与行高
const WEIGHT: Partial<Record<TypeScaleRole, string>> = {
  hero: 'font-bold tracking-tight',
  display: 'font-semibold',
  'heading-lg': 'font-semibold',
  heading: 'font-semibold',
  title: 'font-semibold',
  subtitle: 'font-semibold',
  caption: 'text-muted-foreground',
  micro: 'text-muted-foreground',
}

const USAGE: Record<TypeScaleRole, () => string> = {
  hero: m.ui_preview_type_scale_usage_hero,
  display: m.ui_preview_type_scale_usage_display,
  'heading-lg': m.ui_preview_type_scale_usage_heading_lg,
  heading: m.ui_preview_type_scale_usage_heading,
  title: m.ui_preview_type_scale_usage_title,
  subtitle: m.ui_preview_type_scale_usage_subtitle,
  body: m.ui_preview_type_scale_usage_body,
  caption: m.ui_preview_type_scale_usage_caption,
  micro: m.ui_preview_type_scale_usage_micro,
}

const SAMPLE: Record<TypeScaleRole, () => string> = {
  hero: m.ui_preview_type_scale_sample_hero,
  display: m.ui_preview_type_scale_sample_display,
  'heading-lg': m.ui_preview_type_scale_sample_heading_lg,
  heading: m.ui_preview_type_scale_sample_heading,
  title: m.ui_preview_type_scale_sample_title,
  subtitle: m.ui_preview_type_scale_sample_subtitle,
  body: m.ui_preview_type_scale_sample_body,
  caption: m.ui_preview_type_scale_sample_caption,
  micro: m.ui_preview_type_scale_sample_micro,
}

const WIDE: Partial<
  Record<TypeScaleRole, Record<Density, { readonly size: number; readonly leading: number }>>
> = wideTypeStyles

/** 「字号 / 行高」，hero 附上视口 ≥ 640 的取值 */
function sizeLabel(role: TypeScaleRole, density: Density): string {
  const { size, leading } = typeStyles[role][density]
  const base = `${size} / ${leading}`
  const wide = WIDE[role]?.[density]
  return wide
    ? m.ui_preview_type_scale_wide({ base, wide: `${wide.size} / ${wide.leading}` })
    : base
}

/**
 * 字号阶梯（add-ui-scale-rules 3.2，设计稿 D1 `docs/design-system/prototypes/type-scale/Main.dc.html`）：
 * 全部角色的取值表，以及 default 与 compact 两档并排的样张。样张直接用 `typeClasses`，与顶部密度切换无关。
 */
export function TypeScaleSection() {
  return (
    <PreviewSection id="type-scale" title="Type scale" description={m.ui_preview_type_scale_desc()}>
      <Specimen label={m.ui_preview_type_scale_table()} wide className="block overflow-x-auto p-0">
        <table className="w-full min-w-2xl border-collapse text-left text-body">
          <thead className="text-caption text-muted-foreground">
            <tr>
              <th className="px-4 py-2 font-medium">{m.ui_preview_type_scale_role()}</th>
              <th className="px-4 py-2 font-medium">{m.ui_preview_type_scale_class()}</th>
              <th className="px-4 py-2 font-medium">{m.ui_preview_type_scale_default()}</th>
              <th className="px-4 py-2 font-medium">{m.ui_preview_type_scale_compact()}</th>
              <th className="px-4 py-2 font-medium">{m.ui_preview_type_scale_usage()}</th>
            </tr>
          </thead>
          <tbody>
            {ROLES.map((role) => (
              <tr key={role} className="border-t">
                <th scope="row" className="whitespace-nowrap px-4 py-2 font-semibold">
                  {role}
                </th>
                <td className="whitespace-nowrap px-4 py-2 font-mono text-caption">text-{role}</td>
                <td className="px-4 py-2">{sizeLabel(role, 'default')}</td>
                <td className="px-4 py-2">{sizeLabel(role, 'compact')}</td>
                <td className="px-4 py-2">{USAGE[role]()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Specimen>
      {DENSITIES.map((density) => (
        <Specimen
          key={density}
          label={m.ui_preview_type_scale_specimen({ density })}
          className="flex-col items-stretch gap-0 py-2"
        >
          {ROLES.map((role) => (
            <div
              key={role}
              className="flex items-baseline gap-4 border-t py-3 first:border-t-0"
              data-type-role={role}
            >
              <span className="flex w-24 shrink-0 flex-col text-caption text-muted-foreground">
                <span>{role}</span>
                <span>{sizeLabel(role, density)}</span>
              </span>
              <span className={cn('min-w-0 flex-1', typeClasses[density][role], WEIGHT[role])}>
                {SAMPLE[role]()}
              </span>
            </div>
          ))}
        </Specimen>
      ))}
    </PreviewSection>
  )
}
