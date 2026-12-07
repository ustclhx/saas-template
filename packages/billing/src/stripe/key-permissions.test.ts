import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// 受限密钥权限表（docs/05-billing.md 生产清单）与代码实际调用的 Stripe 接口必须对得上：
// 代码新增一种 Stripe 调用时，这里和权限表一起更新，否则正式环境的受限密钥会缺权限、付款通知处理失败。

type Level = '读' | '写'
/** SDK 资源 → 后台权限名；写方法之外都是读 */
const RESOURCE_PERMISSION: Record<string, string> = {
  checkout: 'Checkout Sessions',
  customers: 'Customers',
  billingPortal: '客户门户（Customer portal）',
  subscriptions: 'Subscriptions',
  subscriptionSchedules: 'Subscription schedules',
  invoices: 'Invoices',
  invoicePayments: 'Invoices',
  paymentIntents: 'Payment Intents',
  prices: 'Prices',
  charges: 'Charges and Refunds',
  refunds: 'Charges and Refunds',
  products: 'Products',
  accounts: 'Account',
}
const WRITE_METHODS = new Set(['create', 'update', 'cancel', 'release', 'del'])
/** 只在价格同步脚本（billing:sync / billing:sync-stripe-live）里用到的调用，由权限表下方单独一句说明 */
const SYNC_ONLY = new Set([
  'prices.create',
  'prices.update',
  'prices.list',
  'products.create',
  'products.retrieve',
  'accounts.retrieveCurrent',
])
/** 本地验签，不访问 Stripe 接口 */
const LOCAL = new Set(['webhooks.constructEventAsync'])

const root = new URL('../../../../', import.meta.url)
const srcDir = new URL('packages/billing/src/stripe/', root)

function stripeCalls() {
  const calls = new Map<string, string[]>()
  for (const name of readdirSync(srcDir)) {
    if (!name.endsWith('.ts') || name.endsWith('.test.ts')) continue
    const text = readFileSync(new URL(name, srcDir), 'utf8')
    for (const match of text.matchAll(/\bstripe\.([a-zA-Z]+)\.(?:sessions\.)?([a-zA-Z]+)\(/g)) {
      const key = `${match[1]}.${match[2]}`
      calls.set(key, [...(calls.get(key) ?? []), name])
    }
  }
  return calls
}

function docTable() {
  const doc = readFileSync(new URL('docs/05-billing.md', root), 'utf8')
  const start = doc.indexOf('受限密钥的权限（网站运行用')
  const section = doc.slice(
    start,
    doc.indexOf('价格同步 `billing:sync-stripe-live` 另需', start) + 200,
  )
  const rows = new Map<string, Level>()
  for (const match of section.matchAll(/^\s*\| ([^|]+?) \| (读|写) \|/gm))
    rows.set((match[1] ?? '').trim(), match[2] as Level)
  const syncLine = section.slice(section.indexOf('价格同步 `billing:sync-stripe-live` 另需'))
  return { rows, syncLine }
}

describe('Stripe 受限密钥权限表与代码调用一致', () => {
  const calls = stripeCalls()
  const { rows, syncLine } = docTable()

  it('代码里每种 Stripe 调用都已登记（新增调用时同步更新本表与权限表）', () => {
    const unknown = [...calls.keys()].filter(
      (key) => !LOCAL.has(key) && !RESOURCE_PERMISSION[key.split('.')[0] ?? ''],
    )
    expect(unknown).toEqual([])
  })

  it('网站运行用到的每项权限都在权限表里，且级别够用', () => {
    const required = new Map<string, Level>()
    for (const key of calls.keys()) {
      if (LOCAL.has(key) || SYNC_ONLY.has(key)) continue
      const [resource = '', method = ''] = key.split('.')
      const permission = RESOURCE_PERMISSION[resource] ?? resource
      const level: Level = WRITE_METHODS.has(method) ? '写' : '读'
      if (required.get(permission) !== '写') required.set(permission, level)
    }
    const missing = [...required].filter(([permission, level]) => {
      const listed = rows.get(permission)
      return !listed || (level === '写' && listed !== '写')
    })
    expect(missing).toEqual([])
  })

  it('价格同步脚本另需的权限写在权限表下方', () => {
    expect(syncLine).toContain('Products 写')
    expect(syncLine).toContain('Prices 写')
  })

  it('权限表没有代码用不到的多余行（核对脚本用的 Webhook Endpoints 除外）', () => {
    const used = new Set(
      [...calls.keys()]
        .filter((key) => !LOCAL.has(key) && !SYNC_ONLY.has(key))
        .map((key) => RESOURCE_PERMISSION[key.split('.')[0] ?? '']),
    )
    const extra = [...rows.keys()].filter((row) => !used.has(row) && row !== 'Webhook Endpoints')
    expect(extra).toEqual([])
  })
})
