import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { getPaymentProvider } from '@/lib/providers'
import { completePayment, enqueueWebhookNotification } from '@/lib/payments'
import { verifyCronRequest } from '@/lib/qstash-verify'
import { resolveTenantOrPlatformCredentials } from '@/lib/tenant-credentials'
import { isConfirmedTerminalStatus } from '@/lib/payment-security'
import {
  isPlatformFeeType,
  reconcileCreatedAfter,
  reconcileMaxAgeDays,
  resolvePartnerWebhookUrl,
} from '@/lib/constants'
import { fallbackSigningSecretsFromRow, webhookSecretFromRow } from '@/lib/application-auth'
import { safeJsonObject } from '@/lib/json'
import { reconcileProcessingPayouts } from '@/lib/payouts'

async function handleSync(request: Request) {
  try {
    const isAuthorized = await verifyCronRequest(request)
    if (!isAuthorized) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const url = new URL(request.url)
    const appCode = url.searchParams.get('app')

    // Find all pending or processing payments older than 30 seconds
    const thirtySecondsAgo = new Date(Date.now() - 30_000)
    // 24h was too narrow: a payment the provider never resolved silently fell
    // out of the poller and was never reconciled again. The window is now
    // RECONCILE_MAX_AGE_DAYS (default 30) instead of a hard-coded week, and
    // anything older is REPORTED below instead of vanishing.
    const oldestEligible = reconcileCreatedAfter()
    const pollCutoff = new Date(Date.now() - 30_000)
    const pendingPayments = await db.paymentIntent.findMany({
      where: {
        status: { in: ['pending', 'processing'] },
        createdAt: { lte: thirtySecondsAgo, gte: oldestEligible },
        // Skip rows another worker polled in the last 30 seconds.
        OR: [{ lastPolledAt: null }, { lastPolledAt: { lte: pollCutoff } }],
        ...(appCode ? { application: { code: appCode } } : {}),
      },
      include: {
        provider: true,
        application: true,
        tenant: true,
        paymentType: true,
      },
      // Least-recently-polled first (never-polled rows first) so a backlog
      // cannot monopolise every batch.
      orderBy: [{ lastPolledAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }],
      take: 50,
    })

    const pollResults: Array<{ id: string; reference: string; status: string; polledStatus?: string }> = []

    for (const payment of pendingPayments) {
      try {
        const intentMeta = safeJsonObject(payment.metadata)
        const isPlatformPayment = isPlatformFeeType(
          payment.paymentType?.code ?? (intentMeta?.paymentTypeCode as string | undefined)
        )

        let customCredentials: any = undefined
        if (payment.tenantId && !isPlatformPayment) {
          const resolved = await resolveTenantOrPlatformCredentials(
            payment.tenantId,
            payment.providerId,
            payment.tenant?.code
          )
          if (!resolved) {
            throw new Error(`Tenant credentials unavailable for payment ${payment.id}; refusing platform fallback`)
          }
          customCredentials = resolved.credentials
        }

        const providerClient = getPaymentProvider(payment.provider.code, customCredentials)
        if (providerClient.checkPaymentStatus) {
          const result = await providerClient.checkPaymentStatus(
            payment.reference,
            payment.currency,
            payment.providerPaymentId || undefined
          )

          if (isConfirmedTerminalStatus(result, {
              amount: Number(payment.amount),
              currency: payment.currency,
              providerPaymentId: payment.providerPaymentId,
              reference: payment.reference,
            })) {
            const completion = await completePayment({
              paymentIntentId: payment.id,
              status: result.status,
              providerPaymentId: result.providerPaymentId || payment.providerPaymentId || '',
              failureReason: result.failureReason,
              amount: Number(payment.amount),
              currency: payment.currency,
              rawProviderResponse: JSON.stringify(result),
              note: `SYNC_PAYMENTS_CRON | Status: ${result.status}`,
            })

            if (!completion.wasAlreadyProcessed) {
              const resolvedPaymentTypeCode =
                payment.paymentType?.code ??
                (intentMeta?.paymentTypeCode as string | undefined) ??
                null
              await enqueueWebhookNotification({
                paymentIntentId: payment.id,
                reference: payment.reference,
                status: result.status,
                amount: Number(payment.amount),
                currency: payment.currency,
                providerPaymentId: result.providerPaymentId || payment.providerPaymentId || '',
                failureReason: result.failureReason,
                applicationId: payment.applicationId,
                webhookUrl: resolvePartnerWebhookUrl(payment.application),
                webhookSecret: webhookSecretFromRow(payment.application),
                fallbackWebhookSecret: payment.application.apiKey ?? null,
                fallbackWebhookSecrets: fallbackSigningSecretsFromRow(payment.application),
                externalEntityId: payment.externalEntityId,
                tenantId: payment.tenantId,
                tenantCode: payment.tenant?.code ?? null,
                paymentTypeCode: resolvedPaymentTypeCode,
                metadata: intentMeta,
              })
            }

            pollResults.push({ id: payment.id, reference: payment.reference, status: 'resolved', polledStatus: result.status })
          } else {
            pollResults.push({ id: payment.id, reference: payment.reference, status: 'still_pending' })
          }
        }
      } catch (err: any) {
        console.error(`Error checking status for payment ${payment.id}:`, err)
        pollResults.push({ id: payment.id, reference: payment.reference, status: 'error' })
      } finally {
        await markPolled(db, payment.id)
      }
    }

    // Intents older than the window are no longer invisible.
    const strandedBeyondWindow = await db.paymentIntent
      .count({
        where: { status: { in: ['pending', 'processing'] }, createdAt: { lt: oldestEligible } },
      })
      .catch(() => null)

    // ── Withdrawals ─────────────────────────────────────────────────────────
    // The same worker drains non-terminal payouts. An ambiguous payout — one
    // where the provider may or may not have moved money — is polled first,
    // because that is the only row type in this system whose true state is
    // unknown rather than merely unconfirmed.
    let payouts: Awaited<ReturnType<typeof reconcileProcessingPayouts>> | null = null
    try {
      payouts = await reconcileProcessingPayouts({
        limit: 12,
        minAgeMs: 5_000,
        minPollIntervalMs: 10_000,
        budgetMs: 8_000,
        maxAgeDays: reconcileMaxAgeDays(),
      })
    } catch (payoutErr) {
      console.error('[sync-payments] payout sweep failed:', payoutErr)
    }

    return NextResponse.json({
      success: true,
      polledCount: pendingPayments.length,
      maxAgeDays: reconcileMaxAgeDays(),
      strandedBeyondWindow,
      results: pollResults,
      payouts: payouts
        ? {
            polledCount: payouts.polled,
            transitioned: payouts.transitioned,
            strandedBeyondWindow: payouts.strandedBeyondWindow,
            results: payouts.details,
          }
        : null,
    })
  } catch (error: any) {
    console.error('sync-payments cron error:', error)
    return NextResponse.json(
      { error: 'Internal server error', message: error?.message || 'Unknown error' },
      { status: 500 }
    )
  }
}

export async function GET(request: Request) {
  return handleSync(request)
}

export async function POST(request: Request) {
  return handleSync(request)
}

/**
 * Stamp the poll attempt so the next batch rotates to other payments.
 * Best effort: a failure here must not fail the whole cron run.
 */
async function markPolled(client: typeof db, paymentIntentId: string): Promise<void> {
  try {
    await client.paymentIntent.update({
      where: { id: paymentIntentId },
      data: { lastPolledAt: new Date() },
    })
  } catch (error) {
    console.error(`[poll] failed to record poll attempt for ${paymentIntentId}:`, error)
  }
}
