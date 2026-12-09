import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { STRIPE_READ_PROBES } from './check-stripe-webhook.ts'
import { analyzeStripeUsage, syncEntryViolations } from './stripe-calls.mjs'

// 受限密钥权限表（docs/05-billing.md 生产清单）与代码里对 Stripe 的真实调用逐方法双向核对：
// 代码新增、删除或挪动一种 Stripe 调用，这里的清单和权限表都要跟着改，否则正式环境的受限密钥会缺权限
// （付款通知处理失败、订阅操作报错）或留着用不到的权限。

/** 网站运行时的每种调用 → 后台权限名与级别（订阅计划 subscriptionSchedules 归 Subscriptions，后台不单列） */
const RUNTIME = {
  'checkout.sessions.create': ['Checkout Sessions', '写'],
  'checkout.sessions.list': ['Checkout Sessions', '读'],
  'checkout.sessions.retrieve': ['Checkout Sessions', '读'],
  'customers.create': ['Customers', '写'],
  'customers.update': ['Customers', '写'],
  'billingPortal.sessions.create': ['客户门户（Customer portal）', '写'],
  'subscriptions.retrieve': ['Subscriptions', '读'],
  'subscriptions.update': ['Subscriptions', '写'],
  'subscriptions.cancel': ['Subscriptions', '写'],
  'subscriptionSchedules.create': ['Subscriptions', '写'],
  'subscriptionSchedules.retrieve': ['Subscriptions', '读'],
  'subscriptionSchedules.update': ['Subscriptions', '写'],
  'subscriptionSchedules.release': ['Subscriptions', '写'],
  'invoices.retrieve': ['Invoices', '读'],
  'invoices.listLineItems': ['Invoices', '读'],
  'invoicePayments.list': ['Invoices', '读'],
  'paymentIntents.retrieve': ['Payment Intents', '读'],
  'prices.retrieve': ['Prices', '读'],
  'charges.retrieve': ['Charges and Refunds', '读'],
  'refunds.create': ['Charges and Refunds', '写'],
  'refunds.list': ['Charges and Refunds', '读'],
  // 本地验签，不访问 Stripe 接口
  'webhooks.constructEventAsync': null,
}
/** 只在价格同步脚本里执行的调用 → 权限表下方「价格同步另需」一句里的写法 */
const SYNC = {
  'prices.create': 'Prices 写',
  'prices.update': 'Prices 写',
  'prices.list': 'Prices 写',
  'prices.retrieve': 'Prices 写',
  'products.create': 'Products 写',
  'products.retrieve': 'Products 写',
  'accounts.retrieveCurrent': 'Account 读',
}

const { calls, syncReferences } = analyzeStripeUsage()
const doc = readFileSync(new URL('../../../docs/05-billing.md', import.meta.url), 'utf8')
const start = doc.indexOf('受限密钥的权限（网站运行用')
const syncAt = doc.indexOf('价格同步 `billing:sync-stripe-live` 另需', start)
const rows = new Map(
  [...doc.slice(start, syncAt).matchAll(/^\s*\| ([^|]+?) \| (读|写) \|/gm)].map((m) => [
    m[1].trim(),
    m[2],
  ]),
)
const syncLine = doc.slice(syncAt, doc.indexOf('\n', syncAt))

test('网站运行时对 Stripe 的调用与清单逐方法一致（双向）', () => {
  const found = [
    ...new Set(calls.filter((c) => c.category === 'runtime').map((c) => c.call)),
  ].sort()
  assert.deepEqual(found, Object.keys(RUNTIME).sort())
})

test('价格同步脚本对 Stripe 的调用与清单逐方法一致（双向）', () => {
  const found = [...new Set(calls.filter((c) => c.category === 'sync').map((c) => c.call))].sort()
  assert.deepEqual(found, Object.keys(SYNC).sort())
})

test('权限表逐项登记网站运行要用的权限，级别够用，没有多余行', () => {
  const required = new Map()
  for (const entry of Object.values(RUNTIME)) {
    if (!entry) continue
    const [name, level] = entry
    if (required.get(name) !== '写') required.set(name, level)
  }
  // 开收款前核对脚本（billing:check-stripe-webhook）要列通知端点
  required.set('Webhook Endpoints', '读')
  const listed = Object.fromEntries(rows)
  assert.deepEqual(listed, Object.fromEntries(required))
})

test('价格同步另需的权限写在权限表下方', () => {
  for (const need of new Set(Object.values(SYNC))) assert.ok(syncLine.includes(need), need)
})

test('核对脚本探测的读权限都对应权限表里的行', () => {
  for (const probe of STRIPE_READ_PROBES) assert.ok(rows.has(probe.resource), probe.resource)
})

test('网站代码不引用只在价格同步里执行的函数（否则网站会用到同步才要的权限）', () => {
  assert.deepEqual(syncReferences, [])
})

test('价格同步入口（syncPlan、archivePrice、syncCatalog）只在 catalog.ts 与价格同步脚本里使用', () => {
  assert.deepEqual(syncEntryViolations(), [])
})
