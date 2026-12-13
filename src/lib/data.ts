// data.ts — fixed version
// Changes from current repo:
//  FIX 1: Daily revenue loop (28 sequential queries) → single SQL GROUP BY DATE
//  FIX 2: getPaymentsWithApps() removed — was a full-table findMany with no filter
//  FIX 3: getPaymentByReference uses findUnique (not findFirst) to hit @unique index
//  FIX 4: getPendingNotifications adds nextRetryAt filter so only due rows are loaded

import { Prisma } from '@prisma/client'
import { pickPrimaryCurrency } from './money'
import {
  DEFAULT_DASHBOARD_PERIOD,
  periodDateFilter,
  resolveDashboardPeriod,
} from './dashboard-period'

export { DEFAULT_DASHBOARD_PERIOD }
import { db } from './db'

// ─── DASHBOARD ────────────────────────────────────────────────────────────────

export async function getDashboardData(period: string = DEFAULT_DASHBOARD_PERIOD) {
  // Whitelist resolution (see dashboard-period.ts): an unrecognised value becomes
  // a known period rather than "no date filter at all".
  const window = resolveDashboardPeriod(period)
  const intervalStr = window.interval
  const resolvedPeriod = window.period
  const dateFilter = periodDateFilter(window)

  if (window.fellBack) {
    console.warn(
      `[dashboard] Unsupported period "${String(period).slice(0, 32)}" requested; ` +
        `reporting ${resolvedPeriod} instead.`
    )
  }

  const baseWhere = dateFilter ? { createdAt: { gte: dateFilter } } : {};

  // ── Currency: every money aggregate below is scoped to ONE currency ────────
  // `_sum: { amount: true }` adds up the raw `amount` column, and `amount` is in
  // major units of whatever currency the intent used. Summing a UGX intent and a
  // USD intent produces a number that means nothing — and the dashboard then
  // labelled it "UGX". So the platform's primary currency (the one most
  // successful payments were taken in for this period) is chosen first, every
  // revenue query is filtered to it, and the per-currency totals are returned
  // separately so nothing is hidden.
  const currencyRows = await db.paymentIntent.groupBy({
    by: ['currency'],
    where: { status: 'success', ...baseWhere },
    _count: { _all: true },
  })

  const currencyBreakdown = currencyRows
    .map((row) => ({ currency: String(row.currency).toUpperCase(), count: row._count._all }))
    .sort((a, b) => b.count - a.count || a.currency.localeCompare(b.currency))

  const revenueCurrency = pickPrimaryCurrency(currencyBreakdown)

  const successWhere = { status: 'success', currency: revenueCurrency, ...baseWhere };

  const [
    totalPayments,
    totalRevenueData,
    statusCountData,
    appRevenueData,
    providerRevenueData,
    recentIntents,
    notificationsData,
    tenantRevenueData,
    appFunnelData,
    // FIX 1: one SQL query with GROUP BY DATE replaces the 28-query JS for-loop
    dailyRevenueRaw,
  ] = await Promise.all([
    db.paymentIntent.count({ where: baseWhere }),

    db.paymentIntent.aggregate({
      where: successWhere,
      _sum: { amount: true },
    }),

    db.paymentIntent.groupBy({
      by: ['status'],
      where: baseWhere,
      _count: true,
    }),

    db.paymentIntent.groupBy({
      by: ['applicationId'],
      where: successWhere,
      _sum: { amount: true },
      _count: true,
    }),

    db.paymentIntent.groupBy({
      by: ['providerId'],
      where: successWhere,
      _sum: { amount: true },
      _count: true,
    }),

    db.paymentIntent.findMany({
      where: baseWhere,
      include: {
        application: true,
        tenant: true,
        provider: true,
        paymentType: true,
      },
      orderBy: { createdAt: 'desc' },
      take: 30,
    }),

    db.internalNotification.groupBy({
      by: ['status'],
      where: baseWhere,
      _count: true,
    }),

    db.paymentIntent.groupBy({
      by: ['tenantId', 'applicationId'],
      where: { ...successWhere, tenantId: { not: null } },
      _sum: { amount: true },
      _count: true,
    }),

    db.paymentIntent.groupBy({
      by: ['applicationId', 'status'],
      where: baseWhere,
      _count: true,
    }),

    // FIX 1: single raw SQL query — DB does the date bucketing and summing.
    //
    // The currency is bound as a parameter rather than interpolated, and scoped
    // to the same one the stat cards use, so the chart and the totals cannot
    // disagree. The interval stays a whitelisted literal (see
    // DASHBOARD_PERIODS) because a parameter cannot stand in for an INTERVAL.
    db.$queryRaw<{ date: string; revenue: number; count: bigint; failed: bigint }[]>(Prisma.sql`
      SELECT
        TO_CHAR(DATE_TRUNC('day', COALESCE(completed_at, created_at)), 'YYYY-MM-DD') AS date,
        COALESCE(SUM(CASE WHEN status = 'success' THEN amount ELSE 0 END), 0)         AS revenue,
        COUNT(CASE WHEN status = 'success' THEN 1 END)                                AS count,
        COUNT(CASE WHEN status = 'failed'  THEN 1 END)                                AS failed
      FROM payment_intents
      WHERE created_at >= NOW() - INTERVAL '${Prisma.raw(intervalStr)}'
        AND currency = ${revenueCurrency}
      GROUP BY DATE_TRUNC('day', COALESCE(completed_at, created_at))
      ORDER BY date ASC
    `),
  ])

  const totalRevenue = totalRevenueData._sum.amount || 0

  // Status counts
  const statusCounts: Record<string, number> = {
    success: 0, pending: 0, processing: 0,
    failed: 0, expired: 0, cancelled: 0,
  }
  for (const item of statusCountData) {
    statusCounts[item.status] = item._count
  }

  const successRate =
    totalPayments > 0
      ? ((statusCounts.success / totalPayments) * 100).toFixed(1)
      : '0'

  // App revenue — fetch names in one query
  const appIds = appRevenueData.map((i) => i.applicationId)
  const apps = await db.application.findMany({ where: { id: { in: appIds } } })
  const appMap = new Map(apps.map((a) => [a.id, a]))

  const appRevenue = appRevenueData.map((i) => ({
    code: appMap.get(i.applicationId)?.code || 'unknown',
    name: appMap.get(i.applicationId)?.name || 'Unknown',
    revenue: Number(i._sum.amount || 0),
    count: i._count,
    successCount: i._count,
  }))

  // Provider revenue
  const providerIds = providerRevenueData.map((i) => i.providerId)
  const providers = await db.provider.findMany({ where: { id: { in: providerIds } } })
  const providerMap = new Map(providers.map((p) => [p.id, p]))

  const providerRevenue = providerRevenueData.map((i) => ({
    code: providerMap.get(i.providerId)?.code || 'unknown',
    name: providerMap.get(i.providerId)?.name || 'Unknown',
    revenue: Number(i._sum.amount || 0),
    count: i._count,
  }))

  // Tenant revenue
  const tenantIds = tenantRevenueData.map((i) => i.tenantId!).filter(Boolean)
  const tenants = await db.tenant.findMany({
    where: { id: { in: tenantIds } },
    include: { application: true },
  })
  const tenantMap = new Map(tenants.map((t) => [t.id, t]))

  const tenantRevenue = tenantRevenueData.map((i) => {
    const tenant = tenantMap.get(i.tenantId!)
    return {
      code: tenant?.code || 'unknown',
      name: tenant?.name || 'Unknown',
      application: tenant?.application.code || 'unknown',
      revenue: Number(i._sum.amount || 0),
      count: i._count,
    }
  })

  // FIX 1: daily revenue from the single SQL query above
  // BigInt → number conversion for JSON serialisation
  const dailyRevenue = dailyRevenueRaw.map((r) => ({
    date: r.date,
    revenue: Number(r.revenue),
    count: Number(r.count),
    failed: Number(r.failed),
  }))

  // Payment funnel
  const funnel: Record<string, {
    application: string; total: number; success: number
    failed: number; inFlight: number; rate: string
  }> = {}
  for (const item of appFunnelData) {
    const app = appMap.get(item.applicationId)
    if (!app) continue
    const key = app.code
    if (!funnel[key]) {
      funnel[key] = { application: app.name, total: 0, success: 0, failed: 0, inFlight: 0, rate: '0' }
    }
    funnel[key].total += item._count
    if (item.status === 'success') funnel[key].success += item._count
    if (item.status === 'failed') funnel[key].failed += item._count
    if (item.status === 'pending' || item.status === 'processing') funnel[key].inFlight += item._count
  }
  for (const key of Object.keys(funnel)) {
    const f = funnel[key]
    f.rate = f.total > 0 ? ((f.success / f.total) * 100).toFixed(1) : '0'
  }

  // Recent intents
  const recentIntentsFormatted = recentIntents.map((i) => ({
    id: i.id,
    reference: i.reference,
    application: i.application.name,
    applicationCode: i.application.code,
    tenantName: i.tenant?.name || null,
    tenantCode: i.tenant?.code || null,
    paymentType: i.paymentType?.code || null,
    amount: Number(i.amount),
    currency: i.currency,
    status: i.status,
    provider: i.provider.name,
    providerCode: i.provider.code,
    phoneNumber: i.phoneNumber,
    externalEntityId: i.externalEntityId,
    failureReason: i.failureReason,
    createdAt: i.createdAt,
    completedAt: i.completedAt,
  }))

  // Notification stats
  const notifStats = { total: 0, delivered: 0, dispatched: 0, pending: 0, retrying: 0, exhausted: 0 }
  for (const item of notificationsData) {
    notifStats.total += item._count
    if (item.status === 'delivered') notifStats.delivered = item._count
    // Handed to QStash, which owns delivery + retries from that point on. Kept
    // separate from "delivered" because we have no delivery receipt for it.
    if (item.status === 'dispatched') notifStats.dispatched = item._count
    if (item.status === 'pending') notifStats.pending = item._count
    if (item.status === 'failed_retrying') notifStats.retrying = item._count
    if (item.status === 'failed_exhausted') notifStats.exhausted = item._count
  }

  return {
    totalRevenue,
    // The currency every money figure in this payload is denominated in. The UI
    // must label with this rather than assuming UGX.
    revenueCurrency,
    // Per-currency payment counts, so a deployment taking more than one currency
    // can see that the headline figure covers only one of them.
    currencyBreakdown,
    period: resolvedPeriod,
    statusCounts,
    successRate,
    appRevenue,
    providerRevenue,
    tenantRevenue,
    dailyRevenue,
    funnel: Object.values(funnel),
    recentIntents: recentIntentsFormatted,
    totalPayments,
    notifStats,
  }
}

// ─── WEBHOOK LOGS ─────────────────────────────────────────────────────────────

export async function getWebhookLogsData(limit = 50) {
  const logs = await db.webhookLog.findMany({
    include: {
      provider: true,
      paymentIntent: { select: { reference: true, amount: true, status: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: limit,
  })

  return logs.map((l) => ({
    id: l.id,
    providerId: l.providerId,
    providerCode: l.provider.code,
    providerName: l.provider.name,
    paymentIntentId: l.paymentIntentId,
    payload: l.payload,
    headers: l.headers,
    signatureValid: l.signatureValid,
    processed: l.processed,
    processingError: l.processingError,
    createdAt: l.createdAt,
    payment: l.paymentIntent
      ? {
          reference: l.paymentIntent.reference,
          amount: Number(l.paymentIntent.amount),
          status: l.paymentIntent.status,
        }
      : null,
  }))
}

// ─── NOTIFICATIONS ────────────────────────────────────────────────────────────

// FIX 4: add nextRetryAt filter — only load rows that are actually due now
// Previously: loaded ALL pending/retrying rows regardless of retry schedule
export async function getPendingNotifications() {
  return db.internalNotification.findMany({
    where: {
      status: { in: ['pending', 'failed_retrying'] },
      nextRetryAt: { lte: new Date() }, // only due rows — uses @@index([status, nextRetryAt])
    },
    include: {
      // The tenant rides along so a retried notification re-signs with the same
      // key the original attempt used. `payment_intents.tenant_id` is a real FK
      // (ON DELETE SET NULL), and `tenant` is nullable there, so a tenant-less
      // collection simply resolves to the application secret as before.
      paymentIntent: { include: { application: true, tenant: true } },
      application: true,
    },
    orderBy: { nextRetryAt: 'asc' },
    take: 100, // hard cap — never drain unbounded in one cron tick
  })
}

// ─── PAYMENT HELPERS ──────────────────────────────────────────────────────────

// FIX 2: getPaymentsWithApps() REMOVED
// It did: db.paymentIntent.findMany({ include: everything }) — no filter, no limit.
// Every caller that wanted one payment loaded the ENTIRE table and did .find() in JS.
// Use getPaymentByReference(ref) instead — it's a single indexed O(1) lookup.

// FIX 3: findUnique (not findFirst) — hits the @unique index on reference directly
export async function getPaymentByReference(reference: string) {
  return db.paymentIntent.findUnique({
    where: { reference },
    include: {
      application: true,
      tenant: true,
      provider: true,
      paymentType: true,
    },
  })
}

/**
 * @deprecated Do not use this to settle a payment.
 *
 * It writes `paymentIntent.status` directly, which means no wallet credit, no
 * immutable `LedgerEntry`, no `PaymentTransaction` audit row and no
 * `InternalNotification` to the partner — the four things `completePayment()`
 * does inside one transaction. A payment "completed" through here is a status
 * with no money behind it.
 *
 * It currently has no callers; it is kept only because removing an exported
 * function is a breaking change for anything importing it. Route everything
 * through `completePayment()` in `src/lib/payments.ts`.
 */
export async function updatePaymentStatus(
  reference: string,
  status: string,
  externalRef?: string,
  metadata?: string
) {
  const normalizedStatus = status.toLowerCase()
  return db.paymentIntent.update({
    where: { reference }, // update (not updateMany) — reference is @unique
    data: {
      status: normalizedStatus,
      ...(externalRef && { externalEntityId: externalRef }),
      ...(normalizedStatus === 'success' || normalizedStatus === 'failed'
        ? { completedAt: new Date() }
        : {}),
      ...(metadata && { failureReason: metadata }),
    },
  })
}

export async function createWebhookLog(data: {
  provider: string
  eventType: string
  payload: string
  signature: string
  signatureHash: string
  verified: boolean
  processed: boolean
  headersObj?: Record<string, unknown>
  processingError?: string | null
  paymentIntentId?: string | null
}) {
  // Must match the provider that actually sent the webhook. This used to fall
  // back to "any active provider", which silently attached webhook audit rows
  // to an unrelated provider and corrupted the audit trail.
  const provider = await db.provider.findFirst({
    where: { code: data.provider.toLowerCase() },
  })
  if (!provider) {
    throw new Error(`No provider found for webhook: ${data.provider}`)
  }

  const headerString = JSON.stringify({
    signature: data.signature,
    eventType: data.eventType,
    ...(data.headersObj ?? {}),
  })

  // Use upsert to gracefully handle retries of the same webhook delivery
  return db.webhookLog.upsert({
    where: { signatureHash: data.signatureHash },
    update: {
      payload: data.payload,
      headers: headerString,
      signatureValid: data.verified,
      processed: data.processed,
      providerId: provider.id,
      ...(data.processingError !== undefined ? { processingError: data.processingError } : {}),
      ...(data.paymentIntentId ? { paymentIntentId: data.paymentIntentId } : {}),
    },
    create: {
      payload: data.payload,
      headers: headerString,
      signatureHash: data.signatureHash,
      signatureValid: data.verified,
      processed: data.processed,
      providerId: provider.id,
      ...(data.processingError !== undefined ? { processingError: data.processingError } : {}),
      ...(data.paymentIntentId ? { paymentIntentId: data.paymentIntentId } : {}),
    },
  })
}

export async function updateWebhookLog(
  id: string,
  data: { paymentId?: string; error?: string; processed?: boolean }
) {
  return db.webhookLog.update({
    where: { id },
    data: {
      ...(data.paymentId && { paymentIntentId: data.paymentId }),
      ...(data.error && { processingError: data.error }),
      ...(data.processed !== undefined && { processed: data.processed }),
    },
  })
}

/**
 * Append an audit row for a payment.
 *
 * `amount` was accepted and never written anywhere — the column does not exist —
 * so a caller passing one could reasonably believe the figure was recorded.
 * Removed rather than left as a silent no-op; the amount lives on
 * `PaymentIntent.amount` and on `LedgerEntry.amountMinor`.
 */
export async function createPaymentTransaction(data: {
  paymentId: string
  type: string
  status: string
  metadata: string
}) {
  return db.paymentTransaction.create({
    data: {
      paymentIntentId: data.paymentId,
      status: data.status.toLowerCase(),
      rawProviderResponse: data.metadata,
      note: data.type,
    },
  })
}
