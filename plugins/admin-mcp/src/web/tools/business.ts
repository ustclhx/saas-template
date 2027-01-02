import { auditSearchSchema, listAuditLogs } from '@web/features/admin/audit.ts'
import {
  dashboardBySiteInputSchema,
  dashboardInputSchema,
  readAdminDashboard,
  readAdminDashboardBySite,
  readAdminPending,
  readAdminPendingScoped,
} from '@web/features/admin/dashboard.server.ts'
import { ADMIN_MAX_OFFSET, ADMIN_PAGE_SIZE, type AdminSort } from '@web/features/admin/list.ts'
import { metricsSearchSchema, readAdminMetrics } from '@web/features/admin/metrics.ts'
import {
  adminSiteSchema,
  listConfiguredSites,
  optionalAdminSite,
} from '@web/features/admin/sites.ts'
import {
  adminUserDetail,
  listAdminUsers,
  setTestAccounts,
  TEST_ACCOUNT_BATCH_MAX,
} from '@web/features/admin/users.ts'
import {
  getAdminWorkspaceCreditLedger,
  listAdminWorkspaceCreditGrants,
  listAdminWorkspaces,
} from '@web/features/admin/workspaces.ts'
import { listAdminPurchases } from '@web/features/billing/admin-data.ts'
import { requireFeature } from '@web/server/feature-gates.ts'
import { z } from 'zod'
import { auditRows } from './audit.ts'
import { defineAdminTool, dryRunDescription, pagingDescriptions, toolResult } from './define.ts'

const siteParamDescription =
  'Optional configured site ID (multi-site deployments only). Rejected with INVALID_TOOL_ARGUMENTS on single-site deployments or for unknown site IDs; echoed in the response when provided.'

const page = z.object({
  offset: z.number().int().min(0).max(ADMIN_MAX_OFFSET).default(0),
  limit: z.number().int().min(1).max(ADMIN_PAGE_SIZE).default(ADMIN_PAGE_SIZE),
})

const sitesList = defineAdminTool({
  name: 'sites.list',
  scope: 'admin:read',
  description:
    'List configured sites declared in template.config.ts for this deployment, including multiSite flag, canonical host, all hosts, and display names.',
  input: z.object({}),
  params: {},
  run: async ({ templateConfig }) => toolResult(listConfiguredSites(templateConfig)),
})

const usersSearch = defineAdminTool({
  name: 'users.search',
  scope: 'admin:read',
  description:
    'List users, optionally matching their email, name, or ID, or by email domain or site. Each row has testAccount (marked as a test account) and countedInMetrics (false for test accounts and admins, which admin metrics leave out).',
  input: page.extend({
    q: z.string().max(200).optional(),
    emailDomain: z
      .string()
      .max(253)
      .regex(/^\s*[a-z0-9-]+(\.[a-z0-9-]+)*\.?\s*$/i)
      .optional(),
    testAccount: z.boolean().optional(),
    site: adminSiteSchema.optional(),
  }),
  params: {
    ...pagingDescriptions,
    q: 'Search for a user by email, name, or ID (partial match).',
    emailDomain:
      'Only users whose email domain is this domain or a subdomain of it, for example "bots.example.com" (no @). Unlike q, it never matches names or longer domains that merely start the same.',
    testAccount: 'true for only marked test accounts, false to leave them out. Omit for all users.',
    site: siteParamDescription,
  },
  run: async ({ db, templateConfig }, { testAccount, site: rawSite, ...input }) => {
    const site = optionalAdminSite(rawSite, templateConfig)
    const result = await listAdminUsers(
      db,
      {
        ...input,
        site,
        ...(testAccount !== undefined && { test: testAccount ? 'only' : 'exclude' }),
      },
      templateConfig,
    )
    return toolResult({ ...result, ...(site !== undefined && { site }) })
  },
})

const usersGet = defineAdminTool({
  name: 'users.get',
  scope: 'admin:read',
  description:
    'Get a user and their workspace memberships and sign-in methods, including whether they are marked as a test account (testAccount) and counted in admin metrics (countedInMetrics).',
  input: z.object({ id: z.uuid() }),
  params: { id: 'UUID of the user to look up.' },
  run: async ({ db }, { id }) => toolResult(await adminUserDetail(db, id)),
})

const usersSetTestAccount = defineAdminTool({
  name: 'users.set_test_account',
  scope: 'admin:write',
  description: `Mark or unmark up to ${TEST_ACCOUNT_BATCH_MAX} users as test accounts. Test accounts are left out of admin metrics and server-side analytics events; sign-in, credits, and payments are unaffected. Past daily metrics for up to 90 days are recalculated by the next daily run. Reversible and runs without confirmation. When marking by domain, page through all users.search { emailDomain } results and check the addresses before submitting; the preview only shows old and new marks. Returns the previous and new value per user. If any ID does not exist, nothing is changed.`,
  input: z.strictObject({
    userIds: z.array(z.uuid()).min(1).max(TEST_ACCOUNT_BATCH_MAX),
    testAccount: z.boolean(),
    dryRun: z.boolean().optional(),
  }),
  params: {
    userIds: `UUIDs of the users to change, from users.search (1 to ${TEST_ACCOUNT_BATCH_MAX}).`,
    testAccount: 'true to mark as test accounts, false to unmark.',
    dryRun: dryRunDescription,
  },
  adminAction: () => 'user.test_account.set',
  lockUsers: ({ userIds }) => userIds,
  run: async (ctx, { userIds, testAccount }) =>
    toolResult({
      ...(await setTestAccounts(ctx, { userIds, testAccount }, ctx.dryRun)),
      dryRun: ctx.dryRun,
    }),
})

const workspacesList = defineAdminTool({
  name: 'workspaces.list',
  scope: 'admin:read',
  description: 'List workspaces, optionally filtering by name, slug, ID, status, or site.',
  input: page.extend({
    q: z.string().max(200).optional(),
    status: z.enum(['active', 'deleted']).optional(),
    site: adminSiteSchema.optional(),
  }),
  params: {
    ...pagingDescriptions,
    q: 'Search for a workspace by name, slug, or ID.',
    status: 'Filter for active or soft-deleted workspaces (active or deleted).',
    site: siteParamDescription,
  },
  run: async ({ db, templateConfig }, { site: rawSite, ...input }) => {
    const site = optionalAdminSite(rawSite, templateConfig)
    const result = await listAdminWorkspaces(db, { ...input, site }, templateConfig)
    return toolResult({ ...result, ...(site !== undefined && { site }) })
  },
})

const ORDER_SORTS: Record<string, AdminSort> = {
  time_desc: 'time.desc',
  time_asc: 'time.asc',
  amount_desc: 'amount.desc',
  amount_asc: 'amount.asc',
}

const ordersList = defineAdminTool({
  name: 'orders.list',
  scope: 'admin:read',
  description:
    'List one-time purchase orders across workspaces or for a selected workspace or site, with the payer email and creation time.',
  input: page.extend({
    workspaceId: z.uuid().optional(),
    q: z.string().trim().max(200).optional(),
    status: z.enum(['all', 'paid', 'pending', 'refunded', 'failed']).default('all'),
    sort: z.enum(['time_desc', 'time_asc', 'amount_desc', 'amount_asc']).default('time_desc'),
    site: adminSiteSchema.optional(),
  }),
  params: {
    ...pagingDescriptions,
    workspaceId: 'UUID of the workspace to filter orders by.',
    q: 'Search by payer email (partial match), order ID, provider order ID, or workspace ID.',
    status: 'Filter by order status (all, paid, pending, refunded, or failed). Defaults to all.',
    sort: 'Order by creation time or amount (time_desc, time_asc, amount_desc, amount_asc). Defaults to time_desc.',
    site: siteParamDescription,
  },
  run: async ({ db, templateConfig }, { status, sort, site: rawSite, ...input }) => {
    requireFeature('billing')
    const site = optionalAdminSite(rawSite, templateConfig)
    const result = await listAdminPurchases(
      db,
      {
        ...input,
        site,
        sort: ORDER_SORTS[sort],
        ...(status !== 'all' && { status }),
      },
      templateConfig,
    )
    return toolResult({ ...result, ...(site !== undefined && { site }) })
  },
})

const creditsLedger = defineAdminTool({
  name: 'credits.ledger',
  scope: 'admin:read',
  description:
    'List credit ledger entries for a selected workspace. Each entry includes the grantId of the credit batch it belongs to, if any, and a purpose: the identifier the application set when it reserved the credits, or null if none was set.',
  input: page.extend({ workspaceId: z.uuid() }),
  params: { ...pagingDescriptions, workspaceId: 'UUID of the workspace whose ledger to read.' },
  run: async ({ db }, { workspaceId, ...input }) => {
    requireFeature('credits')
    const { items, nextCursor } = await getAdminWorkspaceCreditLedger(db, workspaceId, input)
    return toolResult({ rows: items, hasMore: nextCursor !== null })
  },
})

const creditsGrants = defineAdminTool({
  name: 'credits.grants',
  scope: 'admin:read',
  description:
    'List credit batches (grants) for a selected workspace with their remaining credits and status. Use the batch id as grantId when revoking with credits.adjust.',
  input: page.extend({
    workspaceId: z.uuid(),
    status: z.enum(['active', 'expired', 'revoked']).optional(),
  }),
  params: {
    ...pagingDescriptions,
    workspaceId: 'UUID of the workspace whose credit batches to read.',
    status: 'Filter batches by status (active, expired, or revoked).',
  },
  run: async ({ db }, { workspaceId, ...input }) => {
    requireFeature('credits')
    return toolResult(await listAdminWorkspaceCreditGrants(db, workspaceId, input))
  },
})

const auditList = defineAdminTool({
  name: 'audit.list',
  scope: 'admin:read',
  description:
    'List audit entries and filter by actor, workspace, action, inclusive UTC dates, or site.',
  input: auditSearchSchema.safeExtend({ limit: page.shape.limit }),
  params: {
    ...pagingDescriptions,
    actor: 'Filter by actor email or user ID.',
    workspaceId: 'UUID of the workspace to filter audit entries by.',
    action: 'Filter by audit action name, such as setting.updated.',
    from: 'First UTC date to include, in YYYY-MM-DD format.',
    to: 'Last UTC date to include, in YYYY-MM-DD format.',
    site: siteParamDescription,
  },
  run: async ({ db, templateConfig }, input) => {
    const site = optionalAdminSite(input.site, templateConfig)
    const { rows, hasMore } = await listAuditLogs(db, { ...input, site }, templateConfig)
    return toolResult({ rows: auditRows(rows), hasMore, ...(site !== undefined && { site }) })
  },
})

const metricsSummary = defineAdminTool({
  name: 'metrics.summary',
  scope: 'admin:read',
  description:
    'Summarize business metrics over an inclusive UTC date range, optionally scoped to one configured site. Test accounts and admins are not counted (metrics version 4); past days are recalculated for up to 90 days. Paid workspaces and MRR are daily snapshots that are never recalculated; paidConversion divides the paid workspaces of the latest day by the workspace count taken in the same snapshot, and is null when there is none.',
  input: metricsSearchSchema,
  params: {
    from: 'First UTC date to include (YYYY-MM-DD). Defaults to six days before the end date.',
    to: 'Last UTC date to include (YYYY-MM-DD). Defaults to yesterday in UTC.',
    site: siteParamDescription,
  },
  run: async ({ db, templateConfig }, input) => {
    const { rows, latest, ...summary } = await readAdminMetrics(
      db,
      input,
      undefined,
      templateConfig,
    )
    return toolResult({
      ...summary,
      dayCount: rows.length,
      latest: latest && {
        paidWorkspaces: latest.paidWorkspaces,
        mrrByCurrency: latest.mrrByCurrency,
        dataThrough: latest.dataThrough,
        computedAt: latest.computedAt,
      },
    })
  },
})

const metricsDashboard = defineAdminTool({
  name: 'metrics.dashboard',
  scope: 'admin:read',
  description:
    'Read the admin overview for the last 7, 30, or 90 complete UTC days (optionally scoped to one configured site): key numbers with the previous period, daily (or weekly for 90 days) series, signup-to-payment funnel, weekly retention, and data freshness. A comparison (delta) is null when the previous period is zero; every delta (sign-ups, revenue, paying users, credits used, and paid conversion) also needs every day of both periods since the first user signed up to be summarized with the current metrics version and the current list of excluded accounts. So they are null after an account is marked until the next daily run, and the 90-day comparison stays null for about 90 days after upgrading or after marking an account older than that; paid conversion additionally needs both periods verified by the same funnel refresh. Paying users are counted from payment records, but their delta follows the same completeness rule. funnel.activated, funnel.paid, and paidConversion are null (not 0) until the funnel is verified for the whole range against the current list; each paidConversion spark point is null on the same terms. Each series bucket also splits refunds into refundsOneTime and refundsSubscription. Each bucket also has days (days covered) and partial: true for a 90-day weekly bucket that covers fewer than 7 days, either because the range cuts it at either end or because firstMetricDay falls mid-week (days then counts from firstMetricDay), so its totals are not a full week; always false for daily buckets. Test accounts and admins are not counted in any number (metrics version 4): usage belongs to the user who made it, payments to the payer, and workspace-level data to the workspace owner. After an account is marked or its admin role changes, the next daily run recalculates the latest 90 days; until then those days still return the previous value. Generations, overage, activation, and retention of days whose content has since been deleted cannot be recovered by a recalculation. MRR is a daily snapshot that is never recalculated. Contains no emails or user IDs.',
  input: dashboardInputSchema,
  params: {
    range: 'Number of days to cover: 7, 30, or 90. Defaults to 30.',
    site: siteParamDescription,
  },
  run: async ({ db, templateConfig }, input) =>
    toolResult(await readAdminDashboard(db, input, undefined, templateConfig)),
})

const metricsDashboardBySite = defineAdminTool({
  name: 'metrics.dashboard_by_site',
  scope: 'admin:read',
  description:
    'Read dashboards for all configured sites and the deployment total from a single repeatable-read snapshot, together with per-site pending counts and deduplicated deployment-level pending counts. Any scope whose dataThrough is null (such as an empty site or when non-empty scopes share no common summarized day) returns null for its dashboard payload while preserving site metadata, dataThrough: null, laggingSites, and partialCoverage so clients never confuse unready data with real zeros.',
  input: dashboardBySiteInputSchema,
  params: { range: 'Number of days to cover: 7, 30, or 90. Defaults to 30.' },
  run: async ({ db, templateConfig }, input) =>
    toolResult(await readAdminDashboardBySite(db, input, undefined, templateConfig)),
})

const opsPending = defineAdminTool({
  name: 'ops.pending',
  scope: 'admin:read',
  description:
    'Count items waiting for an admin, such as refund requests, works awaiting review, open reports, and AI-initiated actions to confirm. When site is provided on a multi-site deployment, returns site-scoped items, deploymentItems, and echoes site. A count is null when it could not be read.',
  input: z.object({ site: adminSiteSchema.optional() }),
  params: { site: siteParamDescription },
  run: async ({ db, templateConfig }, { site }) => {
    if (site !== undefined) {
      return toolResult(await readAdminPendingScoped(db, { site, config: templateConfig }))
    }
    return toolResult({ items: await readAdminPending(db) })
  },
})

export const businessTools = [
  sitesList,
  usersSearch,
  usersGet,
  usersSetTestAccount,
  workspacesList,
  ordersList,
  creditsLedger,
  creditsGrants,
  auditList,
  metricsSummary,
  metricsDashboard,
  metricsDashboardBySite,
  opsPending,
] as const
