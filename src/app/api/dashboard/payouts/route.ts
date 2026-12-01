// Dashboard view of the disbursement side: tenant wallet balances and the
// withdrawals that moved money out of them.
//
// Mirrors `/api/dashboard`'s shape (super-admin only, snapshot taken after the
// in-flight work is reconciled) so the two halves of the money path are visible
// in one place and through one authorisation rule.

import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { requireSuperAdmin } from '@/lib/auth'
import { fromMinorUnits, pickPrimaryCurrency } from '@/lib/money'
import { fundingStatusFromMetadata } from '@/lib/payout-policy'
import { reconcileProcessingPayouts } from '@/lib/payouts'
import { safeJsonObject } from '@/lib/json'

export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  try {
    await requireSuperAdmin()

    // Settle anything in flight first, exactly like /api/dashboard: a payout the
    // provider already confirmed should not still read as `processing` while an
    // operator is looking at the balance it debited.
    try {
      await reconcileProcessingPayouts({ limit: 12, minAgeMs: 5_000, budgetMs: 8_000 })
    } catch (err) {
      console.warn('[dashboard/payouts] reconcile sweep failed:', err)
    }

    const { searchParams } = new URL(request.url)
    const tenantFilter = searchParams.get('tenantCode')
    const statusFilter = searchParams.get('status')

    const [wallets, payoutRows, statusGroups] = await Promise.all([
      db.walletAccount.findMany({
        orderBy: { updatedAt: 'desc' },
        take: 200,
        include: { tenant: { include: { application: true } } },
      }),
      db.payoutIntent.findMany({
        where: {
          ...(tenantFilter ? { tenant: { code: tenantFilter } } : {}),
          ...(statusFilter ? { status: statusFilter } : {}),
        },
        include: {
          tenant: { select: { code: true, name: true } },
          application: { select: { code: true, name: true } },
          provider: { select: { code: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      db.payoutIntent.groupBy({
        by: ['status'],
        _count: { _all: true },
        _sum: { amount: true },
      }),
    ])

    const currencyBreakdown = await db.payoutIntent.groupBy({
      by: ['currency'],
      where: { status: 'success' },
      _count: { _all: true },
    })

    const reportingCurrency = pickPrimaryCurrency(
      currencyBreakdown.map((row) => ({ currency: row.currency, count: row._count._all }))
    )

    const statusCounts: Record<string, number> = { pending: 0, processing: 0, success: 0, failed: 0 }
    for (const group of statusGroups) {
      statusCounts[group.status] = group._count._all
    }

    const successfulPaidOut = await db.payoutIntent.aggregate({
      where: { status: 'success', currency: reportingCurrency },
      _sum: { amount: true },
    })

    // `BigInt` does not survive `JSON.stringify`. Every wallet figure is
    // converted here — the one endpoint that returns wallet balances is the
    // landmine the production audit warned about, so it is defused by
    // construction rather than by remembering.
    const walletRows = wallets.map((wallet) => ({
      walletId: wallet.id,
      tenantId: wallet.tenantId,
      tenantCode: wallet.tenant?.code ?? null,
      tenantName: wallet.tenant?.name ?? null,
      applicationCode: wallet.tenant?.application?.code ?? null,
      appCode: wallet.appCode,
      currency: wallet.currency,
      balanceMinor: wallet.balanceMinor.toString(),
      balance: fromMinorUnits(wallet.balanceMinor, wallet.currency),
      updatedAt: wallet.updatedAt,
    }))

    const payoutList = payoutRows.map((row) => {
      const metadata = safeJsonObject(row.metadata)
      return {
        payoutId: row.id,
        reference: row.reference,
        status: row.status,
        amount: Number(row.amount),
        currency: row.currency,
        // Masked in every dashboard response: the balances page is not a reason
        // for a destination number to leave the database.
        phoneNumber: row.phoneNumber
          ? `${row.phoneNumber.slice(0, 4)}****${row.phoneNumber.slice(-2)}`
          : null,
        tenantCode: row.tenant?.code ?? null,
        tenantName: row.tenant?.name ?? null,
        applicationCode: row.application?.code ?? null,
        providerCode: row.provider?.code ?? null,
        externalEntityId: row.externalEntityId,
        providerPayoutId: row.providerPayoutId,
        ambiguous: row.ambiguous,
        fundingStatus: fundingStatusFromMetadata(metadata),
        failureReason: row.failureReason,
        createdAt: row.createdAt,
        completedAt: row.completedAt,
      }
    })

    const unbackedCount = payoutList.filter((row) => row.fundingStatus === 'unbacked').length

    return NextResponse.json({
      currency: reportingCurrency,
      wallets: walletRows,
      payouts: payoutList,
      statusCounts,
      totalPaidOut: Number(successfulPaidOut._sum.amount || 0),
      // Non-zero means the ledger was asked to pay out money it never recorded
      // collecting. See PAYOUT_LEDGER_MODE in src/lib/payout-policy.ts.
      unbackedPayoutCount: unbackedCount,
      ambiguousPayoutCount: payoutList.filter((row) => row.ambiguous).length,
    })
  } catch (error: any) {
    console.error('Dashboard payouts error:', error)
    if (error?.message === 'Unauthorized') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    if (error?.message?.includes('Forbidden') || error?.message?.includes('Super Admin')) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
