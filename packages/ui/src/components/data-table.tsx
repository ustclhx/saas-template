import {
  type ColumnDef,
  type PaginationState,
  type RowData,
  rowPaginationFeature,
  tableFeatures,
  useTable,
} from '@tanstack/react-table'
import { ArrowDown, ArrowUp, ChevronsUpDown } from 'lucide-react'
import { type FormEvent, type ReactNode, useId, useMemo } from 'react'
import { touchHitClass, useSize } from '../lib/size-context.tsx'
import { useMoreOnRight } from '../lib/use-more-on-right.ts'
import { cn } from '../lib/utils.ts'
import { Button } from './button.tsx'
import { Checkbox } from './checkbox.tsx'
import { Input } from './input.tsx'
import { Label } from './label.tsx'
import { Select, SelectContent, SelectItem, SelectTrigger } from './select.tsx'

/**
 * 服务端分页与筛选的通用列表（TanStack Table）。
 *
 * 表格只负责列与行的渲染和分页状态；数据由调用方按 `pageIndex` 与筛选值从服务端取回
 * （manualPagination，不在客户端切分或过滤）。分页与筛选通常放在路由的 search 参数中，
 * 调用方在 `onPageChange` / `onFiltersChange` 中导航即可，刷新与分享链接都保留状态。
 *
 * 总数未知的列表（只知道是否还有下一页）传 `hasMore`，此时只显示当前页码。
 *
 * 外观吸收 Fluid table / input 的样式（openspec add-ui-design-system tasks 4.2）：表头用 `bg-hover` 底、
 * 行悬停 `bg-hover`，字号与单元格高度跟随 density（`UiRoot`），筛选控件与 Input / Select 同一套边框与焦点环。
 * 公开 API 不变。
 *
 * 行选择（add-media-studio 4.1 确认的组件变更）：传 `selection` 时首列为复选框，表头复选框全选 / 取消本页
 * （部分选中显示短横），有选中行时表格上方出现「已选 N 项」操作栏，批量按钮由调用方经 `actions` 传入。
 * 选择状态由调用方持有（受控），换页或筛选后是否保留由调用方决定；不传 `selection` 时外观与行为不变。
 *
 * 排序、工具条与窄屏列（admin-charts-console design 决策 8）：列声明 `sortKey` 后表头是排序按钮，点击由
 * `onSortChange` 交给调用方写进地址参数（如 `sort=paidAt.desc`，见 parse / formatDataTableSort）并由服务端排序；
 * 同一列再点切换升降序，换列从降序开始。`toolbarActions` 放在筛选行右侧（如「导出表格」）。列声明
 * `hideOnMobile` 时窄于 md 的屏幕隐藏该列（编号等次要列）。表头不换行，列多时整表横向滚动。
 *
 * 窄屏卡片（设计师 2026-12-09）：传 `mobileCard` 时窄于 md 的屏幕不显示表格，每行换成调用方给的卡片（通常是
 * `DataTableCard` 两行摘要、整张可点开详情），不再横向滑动；行选择只在表格里出现。
 */

const features = tableFeatures({ rowPaginationFeature })

export interface DataTableColumn<TRow> {
  readonly id: string
  readonly header: ReactNode
  readonly cell: (row: TRow) => ReactNode
  readonly className?: string
  /** 可排序列的排序键（与 `sort.key` 及服务端排序参数一致） */
  readonly sortKey?: string
  /** 窄屏（< md）隐藏该列 */
  readonly hideOnMobile?: boolean
}

export interface DataTableSort {
  readonly key: string
  readonly direction: 'asc' | 'desc'
}

/** 地址参数 `<键>.<asc|desc>` → 排序；键不在允许列表或格式不对时为 null（用服务端默认排序） */
export function parseDataTableSort(
  value: string | undefined | null,
  keys: readonly string[],
): DataTableSort | null {
  const match = /^([\w-]+)\.(asc|desc)$/.exec(value ?? '')
  if (!match || !keys.includes(match[1] as string)) return null
  return { key: match[1] as string, direction: match[2] as 'asc' | 'desc' }
}

/** 排序 → 地址参数 `<键>.<asc|desc>` */
export function formatDataTableSort(sort: DataTableSort): string {
  return `${sort.key}.${sort.direction}`
}

/** 点击表头后的排序：同一列切换升降序，换列从降序开始（时间、金额通常先看最新、最大） */
export function nextDataTableSort(
  current: DataTableSort | null | undefined,
  key: string,
): DataTableSort {
  if (current?.key === key) return { key, direction: current.direction === 'desc' ? 'asc' : 'desc' }
  return { key, direction: 'desc' }
}

export interface DataTableFilter {
  /** 筛选值的键（与 search 参数一致） */
  readonly id: string
  readonly label: string
  readonly type?: 'text' | 'select'
  /** `type: 'select'` 的选项；空值表示「全部」 */
  readonly options?: readonly { readonly value: string; readonly label: string }[]
  readonly placeholder?: string
}

export interface DataTablePage {
  /** 从 0 开始的页码 */
  readonly pageIndex: number
  readonly pageSize: number
  /** 符合筛选条件的总行数；不知道总数时省略并提供 `hasMore` */
  readonly rowCount?: number
  readonly hasMore?: boolean
}

export interface DataTableLabels {
  readonly previous: string
  readonly next: string
  readonly page: (page: number, pageCount: number | null) => string
  readonly empty: string
  readonly applyFilters: string
  readonly resetFilters: string
  readonly filters: string
  readonly pagination: string
  /** 窄屏卡片上方的排序控件（表头被卡片取代时用）；不传则窄屏没有排序入口 */
  readonly sort?: DataTableSortLabels
}

export interface DataTableSortLabels {
  /** 排序列选择框的标签，如「排序」 */
  readonly label: string
  /** 没有指定排序（服务端默认顺序）时选择框的占位文字 */
  readonly placeholder: string
  readonly ascending: string
  readonly descending: string
}

export interface DataTableSelectionLabels<TRow> {
  /** 表头复选框的可读名称（全选本页） */
  readonly selectAll: string
  /** 行复选框的可读名称，如「选择：<标题>」 */
  readonly selectRow: (row: TRow) => string
  /** 操作栏上的已选数量，如「已选 3 项」 */
  readonly selected: (count: number) => string
  /** 操作栏上清空选择的按钮 */
  readonly clear: string
}

export interface DataTableSelection<TRow> {
  /** 已选行 id（与 `getRowId` 一致） */
  readonly selected: ReadonlySet<string>
  readonly onSelectedChange: (selected: Set<string>) => void
  /** 操作栏中的批量操作按钮，只在有选中行时显示 */
  readonly actions?: ReactNode
  /** 返回 false 的行不显示复选框、也不参与全选 */
  readonly canSelect?: (row: TRow) => boolean
  readonly labels: DataTableSelectionLabels<TRow>
}

export interface DataTableProps<TRow extends RowData> {
  /** 表格的无障碍名称 */
  readonly label: string
  readonly columns: readonly DataTableColumn<TRow>[]
  readonly rows: readonly TRow[]
  readonly getRowId: (row: TRow) => string
  readonly page: DataTablePage
  readonly onPageChange: (pageIndex: number) => void
  readonly filters?: readonly DataTableFilter[]
  readonly filterValues?: Readonly<Record<string, string | undefined>>
  /** 提交或重置筛选；调用方应同时回到第一页 */
  readonly onFiltersChange?: (values: Record<string, string>) => void
  /** 全部可读文案，必须由应用按语言传入（tasks 4.2：组件不带英文默认值） */
  readonly labels: DataTableLabels
  /** 可选的行选择与批量操作栏；不传时没有复选框列 */
  readonly selection?: DataTableSelection<TRow>
  /** 当前排序（服务端已按它排好）；null 表示服务端默认顺序 */
  readonly sort?: DataTableSort | null
  /** 点击可排序列的表头；调用方写入地址参数并回到第一页 */
  readonly onSortChange?: (sort: DataTableSort) => void
  /**
   * 点行的非交互区域时调用（如打开详情）。键盘与读屏仍走行内链接，这里只补鼠标与触屏的整行点击；
   * 点到行内的链接、按钮、输入框或复选框时不触发
   */
  readonly onRowClick?: (row: TRow) => void
  /** 工具条右侧的额外按钮，如「导出表格」 */
  readonly toolbarActions?: ReactNode
  /** 窄屏（< md）时每行显示的卡片；传了就不在窄屏显示表格 */
  readonly mobileCard?: (row: TRow) => ReactNode
  readonly className?: string
}

/** 总数未知时用「是否还有下一页」推出一个足以启用「下一页」的行数 */
function knownRowCount(page: DataTablePage, rows: number): number {
  if (page.rowCount !== undefined) return page.rowCount
  return page.pageIndex * page.pageSize + rows + (page.hasMore ? 1 : 0)
}

export function DataTable<TRow extends RowData>(props: DataTableProps<TRow>) {
  const labels = props.labels
  const { columns: specs, getRowId } = props
  // 表格模型只用列 id；表头与单元格内容在渲染时直接调用最新的 spec（函数调用而非组件类型），
  // 调用方每次渲染新建 columns 时单元格不会重新挂载，行内按钮的焦点与确认框的焦点返回都得以保留
  const columnKey = specs.map((spec) => spec.id).join('\u0000')
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只随列 id 变化重建，内容取渲染时的最新 spec
  const columns = useMemo<ColumnDef<typeof features, TRow>[]>(
    () => specs.map((spec) => ({ id: spec.id })),
    [columnKey],
  )
  const data = useMemo(() => [...props.rows], [props.rows])
  const pagination: PaginationState = {
    pageIndex: props.page.pageIndex,
    pageSize: props.page.pageSize,
  }
  const table = useTable({
    features,
    columns,
    data,
    getRowId: (row) => getRowId(row),
    manualPagination: true,
    rowCount: knownRowCount(props.page, props.rows.length),
    state: { pagination },
    onPaginationChange: (updater) => {
      const next = typeof updater === 'function' ? updater(pagination) : updater
      if (next.pageIndex !== pagination.pageIndex) props.onPageChange(next.pageIndex)
    },
  })
  const specById = new Map(specs.map((spec) => [spec.id, spec]))
  const rows = table.getRowModel().rows
  const pageCount = props.page.rowCount === undefined ? null : Math.max(1, table.getPageCount())
  const size = useSize()
  const compact = size.variant === 'compact'
  // 单元格内边距跟随尺寸阶梯：一行 = 正文行高 + 上下内边距，default 约 36px、compact 约 28px（Fluid table）
  const cellPadding = compact ? 'px-2.5 py-1' : 'px-3 py-2'
  const selection = props.selection
  const selectable = selection
    ? props.rows.filter((row) => selection.canSelect?.(row) ?? true).map((row) => getRowId(row))
    : []
  const selectedOnPage = selection ? selectable.filter((id) => selection.selected.has(id)) : []
  const allSelected = selectable.length > 0 && selectedOnPage.length === selectable.length
  function toggleAll(checked: boolean) {
    if (!selection) return
    const next = new Set(selection.selected)
    for (const id of selectable) {
      if (checked) next.add(id)
      else next.delete(id)
    }
    selection.onSelectedChange(next)
  }
  function toggleRow(id: string, checked: boolean) {
    if (!selection) return
    const next = new Set(selection.selected)
    if (checked) next.add(id)
    else next.delete(id)
    selection.onSelectedChange(next)
  }
  // 选择列：触屏上复选框点击区域扩到 44×44（行高足够，横向距下一列内容 ≥ 24，不盖住缩略图；add-ui-touch-targets 5.8）
  const selectCell = cn('w-10 align-middle', cellPadding)
  const mobileHidden = (spec: DataTableColumn<TRow> | undefined) =>
    spec?.hideOnMobile ? 'max-md:hidden' : undefined
  // 右侧还有列没露出时右缘渐隐，提示可以横滑（与图表留存表同一做法）
  const [scrollRef, moreOnRight] = useMoreOnRight<HTMLDivElement>(rows.length > 0)

  return (
    <div data-slot="data-table" className={cn('flex flex-col gap-3', props.className)}>
      {props.filters?.length || props.toolbarActions ? (
        <div className="flex flex-wrap items-end justify-between gap-3">
          {props.filters?.length ? (
            <DataTableFilters
              // 筛选值变化（导航）后重新挂载，输入框显示新的值
              key={JSON.stringify(props.filterValues ?? {})}
              filters={props.filters}
              values={props.filterValues ?? {}}
              labels={labels}
              onChange={props.onFiltersChange}
            />
          ) : null}
          {props.toolbarActions ? (
            <div
              data-slot="data-table-toolbar"
              className="ml-auto flex flex-wrap items-center gap-2"
            >
              {props.toolbarActions}
            </div>
          ) : null}
        </div>
      ) : null}
      {selection && selection.selected.size > 0 ? (
        <div
          data-slot="data-table-selection-bar"
          className={cn(
            'flex flex-wrap items-center gap-2.5 rounded-lg bg-secondary px-3 py-2',
            size.type.body,
          )}
        >
          <span role="status" className="flex-1 font-medium">
            {selection.labels.selected(selection.selected.size)}
          </span>
          {selection.actions}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => selection.onSelectedChange(new Set())}
          >
            {selection.labels.clear}
          </Button>
        </div>
      ) : null}
      {props.mobileCard && props.onSortChange && labels.sort ? (
        <MobileSort
          columns={specs}
          sort={props.sort ?? null}
          labels={labels.sort}
          onSortChange={props.onSortChange}
        />
      ) : null}
      {props.mobileCard ? (
        <ul
          aria-label={props.label}
          data-slot="data-table-cards"
          className={cn('divide-y rounded-xl border md:hidden', size.type.body)}
        >
          {props.rows.length === 0 ? (
            <li className="h-16 content-center px-3 text-center text-muted-foreground">
              {labels.empty}
            </li>
          ) : (
            props.rows.map((row) => <li key={getRowId(row)}>{props.mobileCard?.(row)}</li>)
          )}
        </ul>
      ) : null}
      <div
        data-slot="data-table-scroll"
        data-more={moreOnRight ? '' : undefined}
        className={cn(
          'relative min-w-0',
          props.mobileCard && 'max-md:hidden',
          'data-more:after:pointer-events-none data-more:after:absolute data-more:after:inset-y-px data-more:after:right-px data-more:after:w-10 data-more:after:rounded-r-xl data-more:after:bg-linear-to-r data-more:after:from-transparent data-more:after:to-background',
        )}
      >
        <div ref={scrollRef} className="overflow-x-auto rounded-xl border">
          <table aria-label={props.label} className={cn('w-full caption-bottom', size.type.body)}>
            {/* 模板改动（tasks 4.4 余项）：表头底色由 bg-muted/50 改为 Fluid 交互 token bg-hover */}
            <thead className="bg-hover">
              {table.getHeaderGroups().map((group) => (
                <tr key={group.id} className="border-b">
                  {selection ? (
                    <th scope="col" className={selectCell}>
                      <Checkbox
                        aria-label={selection.labels.selectAll}
                        checked={allSelected}
                        indeterminate={selectedOnPage.length > 0 && !allSelected}
                        disabled={selectable.length === 0}
                        onCheckedChange={toggleAll}
                        className={cn('align-middle', touchHitClass)}
                      />
                    </th>
                  ) : null}
                  {group.headers.map((header) => {
                    const spec = specById.get(header.column.id)
                    const sortKey = spec?.sortKey
                    const sorted =
                      sortKey && props.sort?.key === sortKey ? props.sort.direction : null
                    return (
                      <th
                        key={header.id}
                        scope="col"
                        aria-sort={
                          sorted === 'asc'
                            ? 'ascending'
                            : sorted === 'desc'
                              ? 'descending'
                              : undefined
                        }
                        className={cn(
                          'whitespace-nowrap text-left align-middle font-medium text-muted-foreground',
                          cellPadding,
                          spec?.className,
                          mobileHidden(spec),
                        )}
                      >
                        {header.isPlaceholder ? null : sortKey && props.onSortChange ? (
                          <SortButton
                            sorted={sorted}
                            onClick={() =>
                              props.onSortChange?.(nextDataTableSort(props.sort, sortKey))
                            }
                          >
                            {spec?.header}
                          </SortButton>
                        ) : (
                          spec?.header
                        )}
                      </th>
                    )
                  })}
                </tr>
              ))}
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td
                    colSpan={specs.length + (selection ? 1 : 0)}
                    className="h-16 px-3 text-center text-muted-foreground"
                  >
                    {labels.empty}
                  </td>
                </tr>
              ) : (
                rows.map((row) => {
                  const isSelected = selection?.selected.has(row.id) ?? false
                  const canSelect = selection?.canSelect?.(row.original) ?? true
                  return (
                    <tr
                      key={row.id}
                      data-selected={isSelected ? '' : undefined}
                      onClick={
                        props.onRowClick
                          ? (event) => {
                              if (isInteractiveTarget(event.target, event.currentTarget)) return
                              props.onRowClick?.(row.original)
                            }
                          : undefined
                      }
                      className={cn(
                        'border-b transition-colors duration-80 last:border-0 hover:bg-hover',
                        isSelected && 'bg-secondary',
                        props.onRowClick && 'cursor-pointer',
                      )}
                    >
                      {selection ? (
                        <td className={selectCell}>
                          {canSelect ? (
                            <Checkbox
                              aria-label={selection.labels.selectRow(row.original)}
                              checked={isSelected}
                              onCheckedChange={(checked) => toggleRow(row.id, checked)}
                              className={cn('align-middle', touchHitClass)}
                            />
                          ) : null}
                        </td>
                      ) : null}
                      {row.getAllCells().map((cell) => (
                        <td
                          key={cell.id}
                          className={cn(
                            'align-middle',
                            cellPadding,
                            specById.get(cell.column.id)?.className,
                            mobileHidden(specById.get(cell.column.id)),
                          )}
                        >
                          {specById.get(cell.column.id)?.cell(row.original)}
                        </td>
                      ))}
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
      <nav
        aria-label={labels.pagination}
        className={cn('flex items-center justify-end gap-3', size.type.body)}
      >
        <span role="status">{labels.page(props.page.pageIndex + 1, pageCount)}</span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!table.getCanPreviousPage()}
          onClick={() => table.previousPage()}
        >
          {labels.previous}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!table.getCanNextPage()}
          onClick={() => table.nextPage()}
        >
          {labels.next}
        </Button>
      </nav>
    </div>
  )
}

/**
 * 窄屏卡片上方的排序：选择排序列（选项来自声明了 sortKey 的列，用列标题作名称）与方向，和桌面表头排序
 * 同一个 sort 参数、同一套服务端排序；换列沿用当前方向，没有排序时从降序开始
 */
function MobileSort<TRow>(props: {
  readonly columns: readonly DataTableColumn<TRow>[]
  readonly sort: DataTableSort | null
  readonly labels: DataTableSortLabels
  readonly onSortChange: (sort: DataTableSort) => void
}) {
  const id = useId()
  const options = props.columns.flatMap((spec) =>
    spec.sortKey && typeof spec.header === 'string'
      ? [{ value: spec.sortKey, label: spec.header }]
      : [],
  )
  if (!options.length) return null
  const { sort, labels } = props
  const current = options.find((option) => option.value === sort?.key)
  const ascending = sort?.direction === 'asc'
  const Icon = ascending ? ArrowUp : ArrowDown
  return (
    <div data-slot="data-table-mobile-sort" className="flex items-end gap-2 md:hidden">
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <Label htmlFor={id}>{labels.label}</Label>
        <Select
          value={current?.value ?? ''}
          onValueChange={(key) => props.onSortChange({ key, direction: sort?.direction ?? 'desc' })}
        >
          <SelectTrigger
            id={id}
            className="w-full"
            placeholder={labels.placeholder}
            valueLabel={current?.label}
          />
          <SelectContent>
            {options.map((option, index) => (
              <SelectItem key={option.value} index={index} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <Button
        type="button"
        variant="outline"
        disabled={!current}
        onClick={() =>
          current &&
          props.onSortChange({ key: current.value, direction: ascending ? 'desc' : 'asc' })
        }
      >
        <Icon aria-hidden="true" className="size-4" />
        {ascending ? labels.ascending : labels.descending}
      </Button>
    </div>
  )
}

const INTERACTIVE =
  'a, button, input, select, textarea, label, [role="button"], [role="checkbox"], [role="switch"], [role="combobox"]'

/**
 * 不当作整行点击的情况：点击落在行内可交互元素上（链接、按钮、复选框等），由它自己处理；
 * 或点击目标根本不在这一行的 DOM 里（单元格里经 portal 渲染的菜单、弹层，React 事件仍会冒泡到行）
 */
function isInteractiveTarget(target: EventTarget, row: Element) {
  if (!(target instanceof Node) || !row.contains(target)) return true
  if (!(target instanceof Element)) return false
  const hit = target.closest(INTERACTIVE)
  return hit !== null && row.contains(hit)
}

/** 可排序列的表头按钮：文字后跟方向图标，未排序时为双向箭头；排序状态由 th 的 aria-sort 读出 */
function SortButton(props: {
  readonly sorted: 'asc' | 'desc' | null
  readonly onClick: () => void
  readonly children: ReactNode
}) {
  const Icon =
    props.sorted === 'asc' ? ArrowUp : props.sorted === 'desc' ? ArrowDown : ChevronsUpDown
  return (
    <button
      type="button"
      onClick={props.onClick}
      className={cn(
        'relative -mx-1 inline-flex items-center gap-1 rounded-md px-1 font-medium transition-colors duration-80',
        'hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        touchHitClass,
        props.sorted && 'text-foreground',
      )}
    >
      {props.children}
      <Icon aria-hidden="true" className={cn('size-3.5 shrink-0', !props.sorted && 'opacity-60')} />
    </button>
  )
}

function DataTableFilters(props: {
  readonly filters: readonly DataTableFilter[]
  readonly values: Readonly<Record<string, string | undefined>>
  readonly labels: DataTableLabels
  readonly onChange: ((values: Record<string, string>) => void) | undefined
}) {
  const prefix = useId()
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const values: Record<string, string> = {}
    for (const filter of props.filters) {
      const value = String(form.get(filter.id) ?? '').trim()
      if (value && value !== EMPTY_OPTION) values[filter.id] = value
    }
    props.onChange?.(values)
  }
  return (
    <form
      aria-label={props.labels.filters}
      onSubmit={submit}
      // 手机上每个筛选项占一整行，「应用」「重置」同在下一行（设计师 2026-12-09）
      className="flex flex-wrap items-end gap-3 max-md:w-full"
    >
      {props.filters.map((filter) => {
        const id = `${prefix}-${filter.id}`
        const value = props.values[filter.id] ?? ''
        return (
          <div key={filter.id} className="flex flex-col gap-1.5 max-md:w-full">
            <Label htmlFor={id}>{filter.label}</Label>
            {filter.type === 'select' ? (
              // 值变化（重置、前进后退）时重新挂载，非受控的 Select 回显新值
              <FilterSelect key={value} id={id} filter={filter} value={value} />
            ) : (
              <Input
                id={id}
                name={filter.id}
                defaultValue={value}
                placeholder={filter.placeholder}
                className="w-56 max-md:w-full"
              />
            )}
          </div>
        )
      })}
      {/* 与输入框、选择器并排的按钮用常规尺寸，与字段同高（鼠标 36、触屏 44；设计规范 §4 触控目标） */}
      <div className="flex items-end gap-3">
        <Button type="submit">{props.labels.applyFilters}</Button>
        <Button type="button" variant="ghost" onClick={() => props.onChange?.({})}>
          {props.labels.resetFilters}
        </Button>
      </div>
    </form>
  )
}

/**
 * Select 的选项值不能为空串（Radix 约定），「全部」等空值选项用占位值代替，提交时还原为空（即不筛选）。
 * 隐藏的原生 select 随表单提交 `name` 对应的值（Radix Select 的表单支持）。
 */
// 以 NUL 开头，不可能与 URL / 表单里的真实筛选值冲突（search 参数不会含 NUL）
const EMPTY_OPTION = '\u0000empty'

function FilterSelect(props: {
  readonly id: string
  readonly filter: DataTableFilter
  readonly value: string
}) {
  const { id, filter, value } = props
  const options = filter.options ?? []
  const hasEmptyOption = options.some((option) => !option.value)
  // 没有值时：有「全部」等空值选项就选中它；没有就显示占位文字、提交时不带该筛选
  // （design 决策 8：此前默认显示第一项，看起来已筛选、实际没筛，模型页「Text」即此问题）
  const initial = value || (hasEmptyOption ? EMPTY_OPTION : '')
  return (
    <Select name={filter.id} defaultValue={initial}>
      <SelectTrigger
        id={id}
        className="w-56 max-md:w-full"
        placeholder={filter.placeholder ?? filter.label}
        // SSR 与水合前即显示选中项文字（Select valueLabel，tasks 5.1）
        valueLabel={
          initial
            ? options.find((option) => (option.value || EMPTY_OPTION) === initial)?.label
            : undefined
        }
      />
      <SelectContent>
        {options.map((option, index) => (
          <SelectItem key={option.value} index={index} value={option.value || EMPTY_OPTION}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

/**
 * 窄屏卡片的两行摘要：第一行主信息（一行、放不下省略）加右侧数值，第二行时间与状态等。
 * 根元素是 span，可直接放进整张可点的按钮或链接（`dataTableCardAction` 给它们补交互样式）。
 */
export function DataTableCard({
  primary,
  trailing,
  secondary,
}: {
  readonly primary: ReactNode
  readonly trailing?: ReactNode
  readonly secondary?: ReactNode
}) {
  return (
    <span data-slot="data-table-card" className="grid w-full min-w-0 gap-1 px-3 py-2.5 text-left">
      <span className="flex min-w-0 items-baseline gap-3">
        <span className="min-w-0 flex-1 truncate font-medium">{primary}</span>
        {trailing === undefined ? null : (
          <span className="shrink-0 whitespace-nowrap">{trailing}</span>
        )}
      </span>
      {secondary === undefined ? null : (
        <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-caption text-muted-foreground">
          {secondary}
        </span>
      )}
    </span>
  )
}

/** 整张可点的卡片（按钮或链接）的样式：占满一行、悬停与焦点环与表格行一致 */
export const dataTableCardAction =
  'block w-full cursor-pointer transition-colors duration-80 hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset'

export interface DetailField {
  readonly label: string
  readonly value: ReactNode
}

/** 详情页的字段列表（label / value 两列，窄屏时上下排列） */
export function DetailList({
  fields,
  className,
}: {
  readonly fields: readonly DetailField[]
  readonly className?: string
}) {
  return (
    <dl
      data-slot="detail-list"
      className={cn('grid gap-x-6 gap-y-2 text-body sm:grid-cols-[12rem_1fr]', className)}
    >
      {fields.map((field) => (
        <div key={field.label} className="contents">
          <dt className="font-medium text-muted-foreground">{field.label}</dt>
          <dd className="break-words">{field.value ?? '—'}</dd>
        </div>
      ))}
    </dl>
  )
}
