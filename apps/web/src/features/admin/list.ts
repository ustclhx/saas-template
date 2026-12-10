import type { DataTablePage, DataTableSort } from '@saas/ui'

/**
 * 后台列表页的分页与筛选参数（add-admin-console tasks.md 1.3）：状态放在路由 search 中，
 * 与现有后台页面一致用 `offset` 分页、每页 50 条；筛选值为非空字符串，空值不出现在 URL 中。
 * 路由用 `validateSearch: adminListSearch(['q', 'status', 'sort'])`，页面把结果交给 `DataTable`。
 * `q` 为搜索框，`sort` 只接受 ADMIN_SORTS 中的值，其余丢弃。
 */

export const ADMIN_PAGE_SIZE = 50
/** 导出表格的行数上限（admin-charts-console 决策 8） */
export const ADMIN_EXPORT_LIMIT = 10_000

/**
 * 列表排序键：`time` 是各列表的主时间列，`amount` 是主金额列；其余是列表上另外的时间、金额列
 * （付款时间、已退款金额、账期起止）。地址参数写作 `sort=time.desc`；列表没有的键按主时间排。
 */
export const ADMIN_SORT_KEYS = ['time', 'amount', 'paid', 'refunded', 'start', 'end'] as const
export type AdminSortKey = (typeof ADMIN_SORT_KEYS)[number]
export const ADMIN_SORTS = [
  'time.desc',
  'time.asc',
  'amount.desc',
  'amount.asc',
  'paid.desc',
  'paid.asc',
  'refunded.desc',
  'refunded.asc',
  'start.desc',
  'start.asc',
  'end.desc',
  'end.asc',
] as const satisfies readonly `${AdminSortKey}.${'desc' | 'asc'}`[]
export type AdminSort = (typeof ADMIN_SORTS)[number]
export const isAdminSort = (value: unknown): value is AdminSort =>
  (ADMIN_SORTS as readonly unknown[]).includes(value)
/** 用户列表的测试账号筛选（地址参数 `test`）：只看或排除，缺省为全部 */
export const TEST_ACCOUNT_FILTERS = ['only', 'exclude'] as const
export type TestAccountFilter = (typeof TEST_ACCOUNT_FILTERS)[number]
export const isTestAccountFilter = (value: unknown): value is TestAccountFilter =>
  (TEST_ACCOUNT_FILTERS as readonly unknown[]).includes(value)
/** 导出被截断时响应头写明上限，页面据此提示（导出按钮读它） */
export const EXPORT_TRUNCATED_HEADER = 'X-Export-Truncated'

/** 表头排序状态：未指定时就是服务端默认的「时间从新到旧」 */
export function adminTableSort(sort: AdminSort | undefined): DataTableSort {
  const [key, direction] = (sort ?? 'time.desc').split('.') as [AdminSortKey, 'asc' | 'desc']
  return { key, direction }
}

/** 点表头后的地址参数（表头的 sortKey 只用 ADMIN_SORT_KEYS 里的键） */
export const sortOfTable = (sort: DataTableSort) => `${sort.key}.${sort.direction}` as AdminSort
export const ADMIN_MAX_OFFSET = 100_000
const MAX_FILTER_LENGTH = 200

export type AdminListSearch<TFilter extends string> = { offset: number } & Partial<
  Record<Exclude<TFilter, 'sort'>, string>
> &
  ('sort' extends TFilter ? { sort?: AdminSort } : unknown)

export function adminListSearch<const TFilter extends string>(filters: readonly TFilter[]) {
  return (search: Record<string, unknown>): AdminListSearch<TFilter> => {
    const offset = Math.trunc(Number(search.offset) || 0)
    const result = {
      offset: Math.min(ADMIN_MAX_OFFSET, Math.max(0, offset)),
    } as AdminListSearch<TFilter>
    for (const key of filters) {
      const value = search[key]
      const text =
        typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''
      if (key === 'sort' && !isAdminSort(text)) continue
      if (text) (result as Record<string, unknown>)[key] = text.slice(0, MAX_FILTER_LENGTH)
    }
    return result
  }
}

/** `DataTable` 的分页信息：总数未知时用本页是否满页推断是否还有下一页 */
export function adminListPage(
  offset: number,
  result: { readonly rowCount?: number; readonly hasMore?: boolean },
): DataTablePage {
  return {
    pageIndex: Math.floor(offset / ADMIN_PAGE_SIZE),
    pageSize: ADMIN_PAGE_SIZE,
    ...(result.rowCount === undefined
      ? { hasMore: result.hasMore ?? false }
      : { rowCount: result.rowCount }),
  }
}

export const offsetOfPage = (pageIndex: number) => pageIndex * ADMIN_PAGE_SIZE

/** 提交筛选后的 search：只保留本列表声明的筛选键，并回到第一页 */
export function filtersToSearch<TFilter extends string>(
  filters: readonly TFilter[],
  values: Record<string, string>,
): AdminListSearch<TFilter> {
  return adminListSearch(filters)({ ...values, offset: 0 })
}
