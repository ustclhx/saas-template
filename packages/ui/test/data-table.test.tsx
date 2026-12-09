import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { createPortal } from 'react-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  DataTable,
  DataTableCard,
  type DataTableColumn,
  type DataTableLabels,
  type DataTableSort,
  DetailList,
  formatDataTableSort,
  parseDataTableSort,
} from '../src/index.ts'
import { touchHitClass } from '../src/lib/size-context.tsx'

// 筛选下拉为 Radix Select（tasks 4.2），弹层依赖这些浏览器 API
Element.prototype.scrollIntoView ??= () => {}
Element.prototype.hasPointerCapture ??= () => false
Element.prototype.releasePointerCapture ??= () => {}
Reflect.deleteProperty(Element.prototype, 'animate')

afterEach(cleanup)

// DataTable 不带英文默认文案，调用方必须传入全部 labels（tasks 4.2）
const labels: DataTableLabels = {
  previous: 'Previous',
  next: 'Next',
  page: (page, pageCount) => (pageCount === null ? `Page ${page}` : `Page ${page} of ${pageCount}`),
  empty: 'No records found.',
  applyFilters: 'Apply',
  resetFilters: 'Reset',
  filters: 'Filters',
  pagination: 'Pagination',
}

// add-admin-console tasks.md 1.3：服务端分页与筛选的通用列表

interface Person {
  readonly id: string
  readonly name: string
  readonly role: 'admin' | 'user'
}

const everyone: Person[] = Array.from({ length: 7 }, (_, i) => ({
  id: `p${i + 1}`,
  name: `Person ${i + 1}`,
  role: i % 3 === 0 ? 'admin' : 'user',
}))

const columns: DataTableColumn<Person>[] = [
  { id: 'name', header: 'Name', cell: (row) => row.name },
  { id: 'role', header: 'Role', cell: (row) => row.role },
]

const PAGE_SIZE = 3

/** 模拟服务端：按筛选条件过滤后取一页，返回总数或「是否还有下一页」 */
function serverPage(pageIndex: number, filters: Record<string, string>, withTotal: boolean) {
  const matched = everyone.filter(
    (p) =>
      (!filters.q || p.name.toLowerCase().includes(filters.q.toLowerCase())) &&
      (!filters.role || p.role === filters.role),
  )
  const rows = matched.slice(pageIndex * PAGE_SIZE, (pageIndex + 1) * PAGE_SIZE)
  return withTotal
    ? { rows, rowCount: matched.length }
    : { rows, hasMore: (pageIndex + 1) * PAGE_SIZE < matched.length }
}

/** 与路由 search 参数等价的受控状态；fetches 记录每次向服务端请求的参数 */
function Harness(props: {
  withTotal?: boolean
  fetches: { pageIndex: number; filters: object }[]
}) {
  const [pageIndex, setPageIndex] = useState(0)
  const [filters, setFilters] = useState<Record<string, string>>({})
  const result = serverPage(pageIndex, filters, props.withTotal ?? true)
  props.fetches.push({ pageIndex, filters })
  return (
    <DataTable
      labels={labels}
      label="People"
      columns={columns}
      rows={result.rows}
      getRowId={(row) => row.id}
      page={{
        pageIndex,
        pageSize: PAGE_SIZE,
        ...('rowCount' in result ? { rowCount: result.rowCount } : { hasMore: result.hasMore }),
      }}
      onPageChange={setPageIndex}
      filters={[
        { id: 'q', label: 'Search' },
        {
          id: 'role',
          label: 'Role',
          type: 'select',
          options: [
            { value: '', label: 'All' },
            { value: 'admin', label: 'Admin' },
            { value: 'user', label: 'User' },
          ],
        },
      ]}
      filterValues={filters}
      onFiltersChange={(values) => {
        setFilters(values)
        setPageIndex(0)
      }}
    />
  )
}

const names = () =>
  within(screen.getByRole('table', { name: 'People' }))
    .getAllByRole('row')
    .slice(1)
    .map((row) => within(row).getAllByRole('cell')[0]?.textContent)

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement

describe('DataTable', () => {
  it('只渲染服务端返回的当前页，翻页时向服务端请求对应页码', () => {
    const fetches: { pageIndex: number; filters: object }[] = []
    render(<Harness fetches={fetches} />)
    expect(names()).toEqual(['Person 1', 'Person 2', 'Person 3'])
    expect(screen.getByRole('status').textContent).toBe('Page 1 of 3')
    expect(button('Previous').disabled).toBe(true)

    fireEvent.click(button('Next'))
    expect(names()).toEqual(['Person 4', 'Person 5', 'Person 6'])
    expect(screen.getByRole('status').textContent).toBe('Page 2 of 3')

    fireEvent.click(button('Next'))
    expect(names()).toEqual(['Person 7'])
    expect(button('Next').disabled).toBe(true)

    fireEvent.click(button('Previous'))
    expect(names()).toEqual(['Person 4', 'Person 5', 'Person 6'])
    expect(fetches.map((f) => f.pageIndex)).toContain(2)
  })

  it('总数未知时按「是否还有下一页」启用翻页', () => {
    render(<Harness withTotal={false} fetches={[]} />)
    expect(screen.getByRole('status').textContent).toBe('Page 1')
    fireEvent.click(button('Next'))
    fireEvent.click(button('Next'))
    expect(names()).toEqual(['Person 7'])
    expect(screen.getByRole('status').textContent).toBe('Page 3')
    expect(button('Next').disabled).toBe(true)
  })

  it('提交筛选时把非空值交给服务端并回到第一页，重置清空筛选', async () => {
    const fetches: { pageIndex: number; filters: object }[] = []
    render(<Harness fetches={fetches} />)
    fireEvent.click(button('Next'))

    // 筛选下拉：键盘打开 Select 并选中 Admin
    const role = screen.getByRole('combobox', { name: 'Role' })
    role.focus()
    fireEvent.keyDown(role, { key: 'Enter' })
    fireEvent.click(await screen.findByRole('option', { name: 'Admin' }))
    // 弹层退场结束后其余内容才解除 aria-hidden
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    await act(async () => {
      fireEvent.submit(screen.getByRole('form', { name: 'Filters' }))
    })
    expect(fetches.at(-1)).toEqual({ pageIndex: 0, filters: { role: 'admin' } })
    expect(names()).toEqual(['Person 1', 'Person 4', 'Person 7'])
    expect(screen.getByRole('status').textContent).toBe('Page 1 of 1')
    // 筛选值回显在表单中
    expect(screen.getByRole('combobox', { name: 'Role' }).textContent).toContain('Admin')

    fireEvent.change(screen.getByLabelText('Search'), { target: { value: ' person 4 ' } })
    await act(async () => {
      fireEvent.submit(screen.getByRole('form', { name: 'Filters' }))
    })
    expect(fetches.at(-1)).toEqual({ pageIndex: 0, filters: { q: 'person 4', role: 'admin' } })
    expect(names()).toEqual(['Person 4'])

    fireEvent.click(button('Reset'))
    expect(fetches.at(-1)).toEqual({ pageIndex: 0, filters: {} })
    expect(names()).toEqual(['Person 1', 'Person 2', 'Person 3'])
    // 重置后下拉回显「全部」，不再显示旧选项
    const reset = screen.getByRole('combobox', { name: 'Role' })
    expect(reset.textContent).toContain('All')
    expect(reset.textContent).not.toContain('Admin')
  })

  it('没有记录时显示空状态', () => {
    const onPageChange = vi.fn()
    render(
      <DataTable
        label="People"
        columns={columns}
        rows={[]}
        getRowId={(row) => row.id}
        page={{ pageIndex: 0, pageSize: PAGE_SIZE, rowCount: 0 }}
        onPageChange={onPageChange}
        labels={{ ...labels, empty: 'Nobody here.' }}
      />,
    )
    expect(screen.getByText('Nobody here.')).toBeTruthy()
    expect(button('Next').disabled).toBe(true)
    expect(screen.queryByRole('form')).toBeNull()
  })
})

describe('DataTable 单元格身份', () => {
  // 调用方每次渲染都新建 columns（未 useMemo）时，行内按钮不得重新挂载：
  // 否则打开确认框后按钮被替换，关闭时焦点无法回到触发按钮
  function Page() {
    const [pending, setPending] = useState<Person | null>(null)
    const [, setTick] = useState(0)
    const columns: DataTableColumn<Person>[] = [
      { id: 'name', header: 'Name', cell: (row) => row.name },
      {
        id: 'actions',
        header: 'Actions',
        cell: (row) => (
          <button
            type="button"
            onClick={() => {
              setPending(row)
              setTick((n) => n + 1)
            }}
          >
            {`Delete ${row.name}`}
          </button>
        ),
      },
    ]
    return (
      <>
        <DataTable
          labels={labels}
          label="People"
          columns={columns}
          rows={everyone.slice(0, 2)}
          getRowId={(row) => row.id}
          page={{ pageIndex: 0, pageSize: PAGE_SIZE, rowCount: 2 }}
          onPageChange={() => {}}
        />
        <AlertDialog open={pending !== null} onOpenChange={(open) => !open && setPending(null)}>
          <AlertDialogContent>
            <AlertDialogTitle>Delete?</AlertDialogTitle>
            <AlertDialogDescription>{pending?.name}</AlertDialogDescription>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
          </AlertDialogContent>
        </AlertDialog>
      </>
    )
  }

  it('columns 每次新建时行内按钮不重新挂载，确认框关闭后焦点回到按钮', async () => {
    render(<Page />)
    const trigger = screen.getByRole('button', { name: 'Delete Person 1' })
    act(() => trigger.focus())
    fireEvent.click(trigger)
    await screen.findByRole('alertdialog')
    // 父组件已重新渲染（新的 columns），同一个 DOM 节点仍在文档中
    expect(screen.getByRole('button', { name: 'Delete Person 1', hidden: true })).toBe(trigger)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(trigger.isConnected).toBe(true)
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })
})

describe('DataTable 行选择（add-media-studio 4.1）', () => {
  const selectionLabels = {
    selectAll: 'Select all',
    selectRow: (row: Person) => `Select ${row.name}`,
    selected: (count: number) => `${count} selected`,
    clear: 'Clear selection',
  }

  function Selectable(props: {
    onBulk?: (ids: string[]) => void
    canSelect?: (row: Person) => boolean
  }) {
    const [selected, setSelected] = useState<Set<string>>(new Set())
    const rows = everyone.slice(0, 3)
    return (
      <DataTable
        labels={labels}
        label="People"
        columns={columns}
        rows={rows}
        getRowId={(row) => row.id}
        page={{ pageIndex: 0, pageSize: PAGE_SIZE, rowCount: 3 }}
        onPageChange={() => {}}
        selection={{
          selected,
          onSelectedChange: setSelected,
          labels: selectionLabels,
          ...(props.canSelect && { canSelect: props.canSelect }),
          actions: (
            <button type="button" onClick={() => props.onBulk?.([...selected])}>
              Bulk approve
            </button>
          ),
        }}
      />
    )
  }

  it('触屏上行选择与全选复选框的点击区域扩到 44×44（add-ui-touch-targets 5.8）', () => {
    render(<Selectable />)
    const boxes = screen.getAllByRole('checkbox')
    expect(boxes).toHaveLength(4)
    for (const box of boxes)
      expect((box.getAttribute('class') ?? '').split(/\s+/)).toEqual(
        expect.arrayContaining(touchHitClass.split(' ')),
      )
  })

  it('不传 selection 时没有复选框与操作栏', () => {
    render(
      <DataTable
        labels={labels}
        label="People"
        columns={columns}
        rows={everyone.slice(0, 2)}
        getRowId={(row) => row.id}
        page={{ pageIndex: 0, pageSize: PAGE_SIZE, rowCount: 2 }}
        onPageChange={() => {}}
      />,
    )
    expect(screen.queryAllByRole('checkbox')).toEqual([])
    expect(screen.getAllByRole('columnheader')).toHaveLength(2)
  })

  it('勾选行后出现已选数量与批量操作，表头部分选中后可全选，清空后操作栏消失', () => {
    const onBulk = vi.fn()
    render(<Selectable onBulk={onBulk} />)
    const table = screen.getByRole('table', { name: 'People' })
    expect(screen.queryByRole('button', { name: 'Bulk approve' })).toBeNull()

    fireEvent.click(within(table).getByRole('checkbox', { name: 'Select Person 2' }))
    expect(screen.getByText('1 selected')).toBeTruthy()
    const all = within(table).getByRole('checkbox', { name: 'Select all' })
    expect(all.getAttribute('data-state')).toBe('indeterminate')
    expect(
      within(table).getByRole('checkbox', { name: 'Select Person 2' }).closest('tr'),
    ).toHaveProperty('dataset.selected', '')

    fireEvent.click(all)
    expect(all.getAttribute('data-state')).toBe('checked')
    expect(screen.getByText('3 selected')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Bulk approve' }))
    expect(onBulk).toHaveBeenCalledWith(['p2', 'p1', 'p3'])

    fireEvent.click(all)
    expect(screen.queryByText(/selected$/)).toBeNull()

    fireEvent.click(within(table).getByRole('checkbox', { name: 'Select Person 1' }))
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
    expect(screen.queryByRole('button', { name: 'Bulk approve' })).toBeNull()
    expect(
      within(table).getByRole('checkbox', { name: 'Select Person 1' }).getAttribute('data-state'),
    ).toBe('unchecked')
  })

  it('canSelect 为 false 的行没有复选框，也不参与全选', () => {
    const onBulk = vi.fn()
    render(<Selectable onBulk={onBulk} canSelect={(row) => row.role === 'user'} />)
    const table = screen.getByRole('table', { name: 'People' })
    expect(within(table).queryByRole('checkbox', { name: 'Select Person 1' })).toBeNull()
    fireEvent.click(within(table).getByRole('checkbox', { name: 'Select all' }))
    fireEvent.click(screen.getByRole('button', { name: 'Bulk approve' }))
    expect(onBulk).toHaveBeenCalledWith(['p2', 'p3'])
  })
})

describe('DetailList', () => {
  it('按顺序渲染字段，空值显示占位符', () => {
    render(
      <DetailList
        fields={[
          { label: 'Email', value: 'ada@example.test' },
          { label: 'Banned', value: null },
        ]}
      />,
    )
    const terms = screen.getAllByRole('term').map((el) => el.textContent)
    const values = screen.getAllByRole('definition').map((el) => el.textContent)
    expect(terms).toEqual(['Email', 'Banned'])
    expect(values).toEqual(['ada@example.test', '—'])
  })
})

// admin-charts-console tasks.md 2.3：排序、工具条、窄屏隐藏列、筛选下拉无「全部」时的占位
describe('DataTable 排序与窄屏列', () => {
  function Sortable(props: { onSort: (sort: DataTableSort) => void; sort: DataTableSort | null }) {
    return (
      <DataTable
        labels={labels}
        label="People"
        columns={[
          { id: 'name', header: 'col-name', cell: (row: Person) => row.name, sortKey: 'name' },
          { id: 'id', header: 'col-id', cell: (row: Person) => row.id, hideOnMobile: true },
        ]}
        rows={everyone.slice(0, 2)}
        getRowId={(row) => row.id}
        page={{ pageIndex: 0, pageSize: 10, rowCount: 2 }}
        onPageChange={() => {}}
        sort={props.sort}
        onSortChange={props.onSort}
        toolbarActions={<button type="button">toolbar-export</button>}
      />
    )
  }

  it('点击可排序列切换升降序，换列从降序开始；状态由 aria-sort 读出', () => {
    const sorts: DataTableSort[] = []
    function Harness() {
      const [sort, setSort] = useState<DataTableSort | null>(null)
      return (
        <Sortable
          sort={sort}
          onSort={(next) => {
            sorts.push(next)
            setSort(next)
          }}
        />
      )
    }
    render(<Harness />)
    const header = screen.getByRole('columnheader', { name: 'col-name' })
    expect(header.getAttribute('aria-sort')).toBeNull()
    fireEvent.click(within(header).getByRole('button', { name: 'col-name' }))
    expect(header.getAttribute('aria-sort')).toBe('descending')
    fireEvent.click(within(header).getByRole('button', { name: 'col-name' }))
    expect(header.getAttribute('aria-sort')).toBe('ascending')
    fireEvent.click(within(header).getByRole('button', { name: 'col-name' }))
    expect(sorts.map(formatDataTableSort)).toEqual(['name.desc', 'name.asc', 'name.desc'])
    // 不可排序的列没有按钮
    const id = screen.getByRole('columnheader', { name: 'col-id' })
    expect(within(id).queryByRole('button')).toBeNull()
  })

  it('窄屏隐藏列的类在表头与单元格上，表头不换行；工具条按钮在表格上方', () => {
    render(<Sortable sort={null} onSort={() => {}} />)
    const id = screen.getByRole('columnheader', { name: 'col-id' })
    expect(id.className).toContain('max-md:hidden')
    expect(id.className).toContain('whitespace-nowrap')
    expect(screen.getByRole('cell', { name: 'p1' }).className).toContain('max-md:hidden')
    expect(screen.getByRole('cell', { name: 'Person 1' }).className).not.toContain('max-md:hidden')
    expect(
      screen
        .getByRole('button', { name: 'toolbar-export' })
        .closest('[data-slot="data-table-toolbar"]'),
    ).not.toBeNull()
  })

  it('地址参数解析只认允许的键与方向', () => {
    expect(parseDataTableSort('paidAt.desc', ['paidAt', 'amount'])).toEqual({
      key: 'paidAt',
      direction: 'desc',
    })
    expect(parseDataTableSort('paidAt.up', ['paidAt'])).toBeNull()
    expect(parseDataTableSort('email.asc', ['paidAt'])).toBeNull()
    expect(parseDataTableSort(undefined, ['paidAt'])).toBeNull()
  })

  it('筛选下拉没有值且没有「全部」选项时显示占位，提交时不带该筛选', async () => {
    const changes: Record<string, string>[] = []
    render(
      <DataTable
        labels={labels}
        label="table-models"
        columns={columns}
        rows={[]}
        getRowId={(row) => row.id}
        page={{ pageIndex: 0, pageSize: 10, rowCount: 0 }}
        onPageChange={() => {}}
        filters={[
          {
            id: 'kind',
            label: 'filter-kind',
            type: 'select',
            placeholder: 'kind-placeholder',
            options: [
              { value: 'text', label: 'kind-text' },
              { value: 'image', label: 'kind-image' },
            ],
          },
        ]}
        filterValues={{}}
        onFiltersChange={(values) => changes.push(values)}
      />,
    )
    const kind = screen.getByRole('combobox', { name: 'filter-kind' })
    expect(kind.textContent).toContain('kind-placeholder')
    expect(kind.textContent).not.toContain('kind-text')
    await act(async () => {
      fireEvent.submit(screen.getByRole('form', { name: labels.filters }))
    })
    expect(changes).toEqual([{}])
  })
})

describe('DataTable 整行点击', () => {
  it('点行的普通单元格触发 onRowClick，点行内链接与按钮不触发', () => {
    const onRowClick = vi.fn()
    const onButton = vi.fn()
    render(
      <DataTable
        label="People"
        labels={labels}
        rows={everyone.slice(0, 2)}
        getRowId={(row) => row.id}
        columns={[
          // 复用上面的列定义，姓名列换成链接
          ...columns.map((column) =>
            column.id === 'name'
              ? { ...column, cell: (row: Person) => <a href={`#${row.id}`}>{row.name}</a> }
              : column,
          ),
          {
            id: 'act',
            header: '',
            cell: () => (
              <button type="button" onClick={onButton}>
                Act
              </button>
            ),
          },
        ]}
        page={{ pageIndex: 0, pageSize: PAGE_SIZE, rowCount: 2 }}
        onPageChange={() => {}}
        onRowClick={onRowClick}
      />,
    )
    const [firstRow] = screen.getAllByRole('row').slice(1)
    if (!firstRow) throw new Error('row missing')
    fireEvent.click(within(firstRow).getByText('admin'))
    expect(onRowClick).toHaveBeenCalledWith(everyone[0])
    onRowClick.mockClear()
    fireEvent.click(within(firstRow).getByRole('link', { name: 'Person 1' }))
    fireEvent.click(within(firstRow).getByRole('button', { name: 'Act' }))
    expect(onRowClick).not.toHaveBeenCalled()
    expect(onButton).toHaveBeenCalledTimes(1)
  })
})

describe('DataTable 行点击不被浮层误触发', () => {
  it('单元格里经 portal 渲染的按钮点击时不触发 onRowClick', () => {
    const onRowClick = vi.fn()
    const onMenu = vi.fn()
    render(
      <DataTable
        label="People"
        labels={labels}
        rows={everyone.slice(0, 1)}
        getRowId={(row) => row.id}
        columns={[
          ...columns,
          {
            id: 'menu',
            header: '',
            cell: () =>
              createPortal(
                <button type="button" onClick={onMenu}>
                  Menu item
                </button>,
                document.body,
              ),
          },
        ]}
        page={{ pageIndex: 0, pageSize: PAGE_SIZE, rowCount: 1 }}
        onPageChange={() => {}}
        onRowClick={onRowClick}
      />,
    )
    // 按钮不在表格行的 DOM 里，但 React 事件会沿组件树冒泡到行
    fireEvent.click(screen.getByRole('button', { name: 'Menu item' }))
    expect(onMenu).toHaveBeenCalledTimes(1)
    expect(onRowClick).not.toHaveBeenCalled()
  })
})

describe('DataTable 右缘渐隐', () => {
  it('行数和高度不变、只换内容使表格变宽或变窄时，提示跟着出现和消失', () => {
    const observers: { callback: () => void; targets: Element[] }[] = []
    vi.stubGlobal(
      'ResizeObserver',
      class {
        readonly entry: { callback: () => void; targets: Element[] }
        constructor(callback: () => void) {
          this.entry = { callback, targets: [] }
          observers.push(this.entry)
        }
        observe(target: Element) {
          this.entry.targets.push(target)
        }
        disconnect() {}
      },
    )
    let contentWidth = 1035
    const sizes = {
      clientWidth: { configurable: true, get: () => 790 },
      scrollWidth: { configurable: true, get: () => contentWidth },
    }
    try {
      const { container } = render(
        <DataTable
          label="People"
          labels={labels}
          rows={everyone.slice(0, 1)}
          getRowId={(row) => row.id}
          columns={columns}
          page={{ pageIndex: 0, pageSize: PAGE_SIZE, rowCount: 1 }}
          onPageChange={() => {}}
        />,
      )
      const wrap = container.querySelector('[data-slot="data-table-scroll"]')
      const scroller = wrap?.firstElementChild
      const table = scroller?.querySelector('table')
      if (!wrap || !scroller || !table) throw new Error('scroll area missing')
      Object.defineProperties(scroller, sizes)
      // 容器与里面的表格都在观察范围内
      const observer = observers.find((entry) => entry.targets.includes(scroller))
      expect(observer?.targets).toContain(table)
      const resize = () => act(() => observer?.callback())
      resize()
      expect(wrap.hasAttribute('data-more')).toBe(true)
      contentWidth = 790
      resize()
      expect(wrap.hasAttribute('data-more')).toBe(false)
      contentWidth = 1035
      resize()
      expect(wrap.hasAttribute('data-more')).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('DataTable 窄屏卡片', () => {
  it('传 mobileCard 时多一份同名列表（< md 显示），表格在 < md 隐藏；空列表显示空状态', () => {
    const props = {
      label: 'People',
      labels,
      columns,
      getRowId: (row: Person) => row.id,
      page: { pageIndex: 0, pageSize: PAGE_SIZE, rowCount: 2 },
      onPageChange: () => {},
      mobileCard: (row: Person) => (
        <DataTableCard primary={row.name} trailing={row.role} secondary="12-09 20:03" />
      ),
    }
    const { rerender } = render(<DataTable {...props} rows={everyone.slice(0, 2)} />)
    const list = screen.getByRole('list', { name: 'People' })
    expect(list.className).toContain('md:hidden')
    const items = within(list).getAllByRole('listitem')
    expect(items.map((item) => item.textContent)).toEqual([
      'Person 1admin12-09 20:03',
      'Person 2user12-09 20:03',
    ])
    expect(
      screen.getByRole('table', { name: 'People' }).closest('[data-slot="data-table-scroll"]')
        ?.className,
    ).toContain('max-md:hidden')
    rerender(
      <DataTable {...props} rows={[]} page={{ pageIndex: 0, pageSize: PAGE_SIZE, rowCount: 0 }} />,
    )
    expect(
      within(screen.getByRole('list', { name: 'People' })).getByText(labels.empty),
    ).toBeTruthy()
  })
})

describe('DataTable 窄屏排序', () => {
  const sortLabels = {
    ...labels,
    sort: {
      label: 'sort-label',
      placeholder: 'sort-default',
      ascending: 'sort-asc',
      descending: 'sort-desc',
    },
  }
  const sortable: DataTableColumn<Person>[] = [
    { id: 'name', header: 'column-name', sortKey: 'name', cell: (row) => row.name },
    { id: 'role', header: 'column-role', sortKey: 'role', cell: (row) => row.role },
  ]
  function Harness({ changes }: { changes: DataTableSort[] }) {
    const [sort, setSort] = useState<DataTableSort | null>(null)
    return (
      <DataTable
        label="People"
        labels={sortLabels}
        columns={sortable}
        rows={everyone.slice(0, 2)}
        getRowId={(row) => row.id}
        page={{ pageIndex: 0, pageSize: PAGE_SIZE, rowCount: 2 }}
        onPageChange={() => {}}
        sort={sort}
        onSortChange={(next) => {
          changes.push(next)
          setSort(next)
        }}
        mobileCard={(row) => <DataTableCard primary={row.name} />}
      />
    )
  }

  it('卡片上方选排序列与方向，与表头排序同一个 sort；没有排序时方向按钮不可用', async () => {
    const changes: DataTableSort[] = []
    render(<Harness changes={changes} />)
    const direction = screen.getByRole('button', { name: sortLabels.sort.descending })
    expect((direction as HTMLButtonElement).disabled).toBe(true)
    const column = screen.getByRole('combobox', { name: sortLabels.sort.label })
    expect(column.textContent).toContain(sortLabels.sort.placeholder)
    column.focus()
    fireEvent.keyDown(column, { key: 'Enter' })
    fireEvent.click(await screen.findByRole('option', { name: 'column-role' }))
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    expect(changes).toEqual([{ key: 'role', direction: 'desc' }])
    fireEvent.click(screen.getByRole('button', { name: sortLabels.sort.descending }))
    expect(changes.at(-1)).toEqual({ key: 'role', direction: 'asc' })
    expect(screen.getByRole('button', { name: sortLabels.sort.ascending })).toBeTruthy()
    // 表头排序同步显示
    expect(
      screen.getByRole('columnheader', { name: /column-role/ }).getAttribute('aria-sort'),
    ).toBe('ascending')
  })
})
