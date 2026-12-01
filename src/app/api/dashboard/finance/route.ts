// Platform finance overview — "what is actually in the LivePay account".
//
// This is the only page in the dashboard that reads a *provider* balance rather
// than a gateway ledger balance, and the distinction is the whole point:
//
//   • `wallet_accounts` says how much the gateway believes each tenant has
//     collected and not yet withdrawn. It is a ledger, and it is authoritative
//     for what a tenant is *owed*.
//   • LivePay's `/api/check-balance` says how much money can actually be sent
//     right now from the platform's own account. It is the provider's float,
//     and it is the only number that matters when a withdrawal is about to
//     fail for lack of funds.
//
// They legitimately differ (provider fees, manual top-ups, transfers made in
// the LivePay dashboard, payouts in flight). The response reports both plus a
// per-tenant reconciliation, and it never invents a number: an unreadable
// balance is `null`, never 0.
//
// Super-admin only, and every credential read here is the PLATFORM account —
// this page never touches, and must never touch, a tenant's provider account.

import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { requireSuperAdmin } from '@/lib/auth'
import {
  getPaymentProvider,
  getPayoutProviders,
  isPayoutCapable,
  providerDisplayName,
} from '@/lib/providers'
import { resolveTenantOrPlatformCredentials } from '@/lib/tenant-credentials'
import { fromMinorUnits, pickPrimaryCurrency } from '@/lib/money'
import { fundingStatusFromMetadata, isTerminalPayoutStatus } from '@/lib/payout-policy'
import { reconcileProcessingPayouts } from '@/lib/payouts'
import { safeJsonObject } from '@/lib/json'
import { buildCandles } from '@/lib/ohlc'
import { cleanApiKeyValue, cleanCredentialValue } from '@/lib/tenant-credentials'
import {
  buildRateLookup,
  convertAmount,
  lookupRate,
  resolveDisplayRates,
} from '@/lib/forex-display'

export const maxDuration = 30
export const dynamic = 'force-dynamic'

const DAY_MS = 24 * 60 * 60 * 1000

/** Days of movement to chart. Clamped so a query string cannot ask for more. */
function resolveWindowDays(raw: string | null): number {
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return 30
  return Math.min(180, Math.max(7, Math.round(parsed)))
}

/**
 * Split the window into daily buckets and sum inflows/outflows into them.
 *
 * Kept deliberately dumb (a map over an array of days) so that a day with no
 * activity is an explicit zero rather than a missing point — a line chart that
 * silently skips empty days draws a smooth line through an outage.
 */
function buildSeries(
  days: number,
  now: Date,
  inflows: Array<{ amount: number; createdAt: Date | string | null }>,
  outflows: Array<{ amount: number; createdAt: Date | string | null }>
) {
  const buckets = new Map<string, { date: string; inflow: number; outflow: number }>()
  for (let i = days - 1; i >= 0; i -= 1) {
    const day = new Date(now.getTime() - i * DAY_MS)
    const key = day.toISOString().slice(0, 10)
    buckets.set(key, { date: key, inflow: 0, outflow: 0 })
  }

  const add = (rows: Array<{ amount: number; createdAt: Date | string | null }>, field: 'inflow' | 'outflow') => {
    for (const row of rows) {
      if (!row.createdAt) continue
      const key = new Date(row.createdAt).toISOString().slice(0, 10)
      const bucket = buckets.get(key)
      if (bucket) bucket[field] += Number(row.amount) || 0
    }
  }

  add(inflows, 'inflow')
  add(outflows, 'outflow')

  // Running net position, which is what the "balance over time" line plots.
  let running = 0
  return Array.from(buckets.values()).map((bucket) => {
    running += bucket.inflow - bucket.outflow
    return {
      ...bucket,
      net: bucket.inflow - bucket.outflow,
      cumulativeNet: running,
    }
  })
}

export async function GET(request: Request) {
  try {
    await requireSuperAdmin()

    const { searchParams } = new URL(request.url)
    const days = resolveWindowDays(searchParams.get('days'))
    const now = new Date()
    const since = new Date(now.getTime() - days * DAY_MS)

    // Settle anything in flight before reporting a balance, so a payout the
    // provider already confirmed is not still counted as `processing`.
    try {
      await reconcileProcessingPayouts({ limit: 12, minAgeMs: 5_000, budgetMs: 8_000 })
    } catch (err) {
      console.warn('[finance] reconcile sweep failed:', err)
    }

    const [paymentRows, payoutRows, walletRows, successfulPayouts, failedPayouts] =
      await Promise.all([
        db.paymentIntent.findMany({
          where: { status: 'success', createdAt: { gte: since } },
          select: { amount: true, createdAt: true, currency: true },
          orderBy: { createdAt: 'asc' },
          take: 5000,
        }),
        db.payoutIntent.findMany({
          where: { createdAt: { gte: since }, status: { in: ['success', 'processing', 'pending'] } },
          select: { amount: true, createdAt: true, currency: true, status: true },
          orderBy: { createdAt: 'asc' },
          take: 5000,
        }),
        db.walletAccount.findMany({
          select: {
            id: true,
            tenantId: true,
            appCode: true,
            currency: true,
            balanceMinor: true,
            updatedAt: true,
            tenant: { select: { code: true, name: true, application: { select: { code: true } } } },
          },
        }),
        db.payoutIntent.findMany({
          where: { status: 'success' },
          select: { amount: true, currency: true },
        }),
        db.payoutIntent.findMany({
          where: { status: 'failed' },
          select: { amount: true, currency: true, failureReason: true, metadata: true },
          take: 400,
        }),
      ])

    // `pickPrimaryCurrency` takes rows with a `count` and only considers a
    // currency with count > 0, so the weights are built explicitly: wallets
    // matter most (they are the balances being reported), then recent
    // collections.
    const currencyWeights = new Map<string, number>()
    for (const wallet of walletRows) {
      const code = String(wallet.currency || '').toUpperCase()
      if (code) currencyWeights.set(code, (currencyWeights.get(code) ?? 0) + 5)
    }
    for (const payment of paymentRows) {
      const code = String(payment.currency || '').toUpperCase()
      if (code) currencyWeights.set(code, (currencyWeights.get(code) ?? 0) + 1)
    }
    const reportingCurrency = pickPrimaryCurrency(
      Array.from(currencyWeights.entries()).map(([currency, count]) => ({ currency, count }))
    )

    // Plain function (not a generic arrow): the generic version let TypeScript
    // infer the element type from the first call site and then reject the
    // second one, whose rows carry different fields.
    const inCurrency = (rows: Array<{ currency: string }>): any[] =>
      rows.filter((row) => (row.currency || reportingCurrency) === reportingCurrency)

    // ── Platform LivePay balance ────────────────────────────────────────────
    // Explicitly the PLATFORM credentials (no tenant), which is what this page
    // is for. A missing key is reported as unreadable, not as a zero balance.
    const platformApiKey = cleanApiKeyValue(process.env.LIVEPAY_API_KEY)
    const platformAccountNo = cleanCredentialValue(
      process.env.LIVEPAY_ACCOUNT_NO || process.env.LIVEPAY_ACCOUNT_NUMBER
    )
    const payoutProviderCodes = getPayoutProviders()
    const providerCode = payoutProviderCodes[0] ?? 'livepay'

    let platformBalance: {
      available: boolean
      currency: string
      balance: number | null
      accountNumber: string | null
      providerCode: string
      providerName: string
      status: string | null
      error: string | null
      checkedAt: string
    } = {
      available: false,
      currency: reportingCurrency,
      balance: null,
      accountNumber: null,
      providerCode,
      providerName: providerDisplayName(providerCode),
      status: null,
      error: null,
      checkedAt: now.toISOString(),
    }

    if (!platformApiKey || !platformAccountNo) {
      platformBalance.error =
        'Platform LivePay credentials are not configured (LIVEPAY_API_KEY / LIVEPAY_ACCOUNT_NO).'
    } else if (!isPayoutCapable(providerCode)) {
      platformBalance.error = `Provider "${providerCode}" cannot report a balance.`
    } else {
      try {
        const client = getPaymentProvider(providerCode)
        if (typeof client.checkBalance !== 'function') {
          platformBalance.error = `${providerDisplayName(providerCode)} cannot report a balance through this gateway.`
        } else {
          const result = await client.checkBalance(reportingCurrency)
          platformBalance = {
            available: result.success,
            currency: result.currency || reportingCurrency,
            balance: result.success ? result.balance : null,
            accountNumber: result.accountNumber ?? platformAccountNo,
            providerCode,
            providerName: providerDisplayName(providerCode),
            status: result.status ?? null,
            error: result.success ? null : result.failureReason ?? 'Could not read the balance.',
            checkedAt: new Date().toISOString(),
          }
        }
      } catch (err: any) {
        platformBalance.error = err?.message || 'Could not read the platform balance.'
      }
    }

    // ── Ledger side ─────────────────────────────────────────────────────────
    const wallets = walletRows.map((wallet) => ({
      walletId: wallet.id,
      tenantCode: wallet.tenant?.code ?? null,
      tenantName: wallet.tenant?.name ?? null,
      applicationCode: wallet.tenant?.application?.code ?? null,
      appCode: wallet.appCode,
      currency: wallet.currency,
      balance: fromMinorUnits(wallet.balanceMinor, wallet.currency),
      updatedAt: wallet.updatedAt,
    }))

    const ledgerTotal = wallets
      .filter((wallet) => wallet.currency === reportingCurrency)
      .reduce((sum, wallet) => sum + wallet.balance, 0)

    const successfulInCurrency = inCurrency(successfulPayouts)
    const failedInCurrency = inCurrency(failedPayouts)
    const totalPaidOut = successfulInCurrency.reduce((sum, row) => sum + Number(row.amount || 0), 0)
    const totalFailed = failedInCurrency.reduce((sum, row) => sum + Number(row.amount || 0), 0)

    // ── Chart ───────────────────────────────────────────────────────────────
    const series = buildSeries(days, now, inCurrency(paymentRows), inCurrency(payoutRows))

    // ── Candlesticks ────────────────────────────────────────────────────────
    // The position moves with every transaction, so each day has a genuine
    // open/high/low/close. Built from the same rows as `series`, so the candle
    // chart and the area chart cannot disagree about the same 90 days.
    const candleEvents = [
      ...inCurrency(paymentRows).map((row) => ({ at: row.createdAt, delta: Math.abs(Number(row.amount) || 0) })),
      ...inCurrency(payoutRows).map((row) => ({ at: row.createdAt, delta: -Math.abs(Number(row.amount) || 0) })),
    ]
    const candles = buildCandles(days, now, candleEvents)

    // ── Failure breakdown, so a spike has a cause next to it ────────────────
    const failureReasons = new Map<string, number>()
    for (const row of failedInCurrency) {
      const reason = String(row.failureReason || 'Unspecified').slice(0, 80)
      failureReasons.set(reason, (failureReasons.get(reason) ?? 0) + 1)
    }
    const failureBreakdown = Array.from(failureReasons.entries())
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8)

    // ── Per-tenant reconciliation ───────────────────────────────────────────
    // Answers "can this tenant actually be paid?" without conflating it with
    // "what does the platform float look like?".
    const tenantKeys = new Map<
      string,
      { tenantCode: string | null; tenantName: string | null; applicationCode: string | null; currency: string; ledgerBalance: number }
    >()
    for (const wallet of wallets) {
      if (wallet.currency !== reportingCurrency) continue
      const key = wallet.tenantCode ?? wallet.walletId
      const existing = tenantKeys.get(key)
      if (existing) existing.ledgerBalance += wallet.balance
      else
        tenantKeys.set(key, {
          tenantCode: wallet.tenantCode,
          tenantName: wallet.tenantName,
          applicationCode: wallet.applicationCode,
          currency: wallet.currency,
          ledgerBalance: wallet.balance,
        })
    }

    const tenantsWithOwnCredentials = await Promise.all(
      [...tenantKeys.values()].map(async (tenant) => {
        let credentialSource: 'tenant' | 'platform' | 'platform-env' | 'none' = 'none'
        try {
          const row = tenant.tenantCode
            ? await db.tenant.findFirst({
                where: { code: tenant.tenantCode },
                select: { id: true, defaultProviderId: true },
              })
            : null
          const provider =
            (row?.defaultProviderId
              ? await db.provider.findFirst({ where: { id: row.defaultProviderId } })
              : null) ?? (await db.provider.findFirst({ where: { code: providerCode } }))
          if (row?.id && provider?.id) {
            const resolved = await resolveTenantOrPlatformCredentials(row.id, provider.id, tenant.tenantCode)
            credentialSource = resolved?.source ?? 'none'
          }
        } catch {
          credentialSource = 'none'
        }
        return {
          ...tenant,
          credentialSource,
          // A payout for this tenant would be refused unless the source is
          // `tenant` — this is the field the finance page colours red.
          canPayOutIndependently: credentialSource === 'tenant',
        }
      })
    )

    const pendingPayouts = payoutRows.filter((row) => !isTerminalPayoutStatus(row.status))
    const ambiguousCount = payoutRows.filter((row) => row.status === 'processing').length

    // ── Display-currency annotation ─────────────────────────────────────────
    // Strictly additive: every stored amount above is untouched and the payout
    // path never sees this. `forex` is present only when an operator has
    // declared a dated rate; otherwise the page renders exactly as before.
    //
    // The conversion is reported alongside the rate and its `asOf` date so the
    // UI can label the dollar figure as an estimate instead of implying it is a
    // balance. Nothing here can change what a tenant is owed.
    const resolvedRates = resolveDisplayRates(
      process.env.FOREX_RATES,
      process.env.FOREX_RATES_AS_OF
    )
    const rateLookup = buildRateLookup(resolvedRates.rates)
    const displayTargets = resolvedRates.availableTargets.filter(
      (code) => code !== reportingCurrency
    )

    const forex = {
      /** The currency every stored figure on this response is denominated in. */
      baseCurrency: reportingCurrency,
      /** Extra currencies an operator may display. Empty when none declared. */
      displayCurrencies: displayTargets,
      rates: resolvedRates.rates,
      warnings: resolvedRates.warnings,
      /** Establishes, in one field, that this block cannot alter a balance. */
      displayOnly: true as const,
    }

    // Pre-converted totals for the headline cards. `null` when no rate is
    // declared for that pair — an absent number, never a zero.
    const displayTotals: Record<string, { currency: string; rate: number; asOf: string } | null> = {}
    for (const target of displayTargets) {
      const rate = lookupRate(rateLookup, reportingCurrency, target)
      displayTotals[target] = rate ? { currency: target, rate: rate.rate, asOf: rate.asOf } : null
    }

    return NextResponse.json({
      currency: reportingCurrency,
      forex,
      displayTotals,
      windowDays: days,
      generatedAt: now.toISOString(),
      platform: {
        ...platformBalance,
        /** Gateway ledger total for the same currency (not the provider's float). */
        ledgerBalance: ledgerTotal,
        /** Positive means the provider holds more than the ledger records. */
        difference: platformBalance.balance === null ? null : platformBalance.balance - ledgerTotal,
      },
      totals: {
        collectedInWindow: inCurrency(paymentRows).reduce((sum, row) => sum + Number(row.amount || 0), 0),
        paidOutTotal: totalPaidOut,
        paidOutInWindow: inCurrency(payoutRows)
          .filter((row) => row.status === 'success')
          .reduce((sum, row) => sum + Number(row.amount || 0), 0),
        failedPayoutTotal: totalFailed,
        failedPayoutCount: failedInCurrency.length,
        pendingPayoutCount: pendingPayouts.length,
        ambiguousPayoutCount: ambiguousCount,
        inFlightAmount: pendingPayouts.reduce((sum, row) => sum + Number(row.amount || 0), 0),
      },
      series,
      candles,
      failureBreakdown,
      tenants: tenantsWithOwnCredentials.sort((a, b) => b.ledgerBalance - a.ledgerBalance),
      // Surfaces a withdrawal that was paid from a wallet with no recorded
      // collections (PAYOUT_LEDGER_MODE=shadow) — the numbers on this page are
      // only trustworthy when this is zero.
      unbackedPayoutCount: successfulInCurrency.filter((row) =>
        fundingStatusFromMetadata(safeJsonObject((row as any).metadata))
          ? fundingStatusFromMetadata(safeJsonObject((row as any).metadata)) === 'unbacked'
          : false
      ).length,
    })
  } catch (error: any) {
    console.error('[finance] overview error:', error)
    if (error?.message === 'Unauthorized') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    if (error?.message?.includes('Forbidden') || error?.message?.includes('Super Admin')) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
