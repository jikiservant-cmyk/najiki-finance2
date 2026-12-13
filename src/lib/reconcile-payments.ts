import { db } from './db'
import { getPaymentProvider } from './providers'
import {
  completePayment,
  deliverQueuedNotification,
  enqueueWebhookNotification,
  recordNotificationDelivered,
  recordNotificationFailure,
} from './payments'
import { resolveTenantOrPlatformCredentials } from './tenant-credentials'
import { isConfirmedTerminalStatus } from './payment-security'
import { isPlatformFeeType, reconcileCreatedAfter, reconcileMaxAgeDays, resolvePartnerWebhookUrl } from './constants'
import { fallbackSigningSecretsFromRow, webhookSecretFromRow } from './application-auth'
import { safeJsonObject } from './json'

export interface ReconcileSingleResult {
  paymentIntentId?: string
  reference?: string
  status: string
  failureReason: string | null
  completedAt: Date | null
  providerPaymentId: string | null
  transitioned: boolean
  providerHttpStatus?: number
  providerFailureReason?: string
  rawProviderStatus?: unknown
}

/**
 * Flush any undelivered outbound notifications (`pending` / `failed_retrying`)
 * for a settled payment so partner apps (Kunity / ChurchOS) receive wallet
 * credits even if an earlier delivery attempt was interrupted.
 */
export async function flushPendingNotificationsForPayment(
  paymentIntentId: string,
  opts: { fallbackWebhookSecret?: string | null; fallbackWebhookSecrets?: string[] } = {}
): Promise<number> {
  try {
    const rows = await db.internalNotification.findMany({
      where: {
        paymentIntentId,
        status: { in: ['pending', 'failed_retrying'] },
      },
      // The tenant rides along so the retry re-signs with the key the first
      // attempt used. Without it this recovery path silently downgraded a
      // tenant-scoped notification to the shared application key — the same
      // notification having two different signers depending on the attempt.
      include: { paymentIntent: { select: { tenant: true } } },
      orderBy: { createdAt: 'asc' },
      take: 5,
    })

    let delivered = 0
    for (const row of rows) {
      const outcome = await deliverQueuedNotification(row, {
        fallbackSecret: opts.fallbackWebhookSecret ?? null,
        fallbackSecrets: opts.fallbackWebhookSecrets,
        tenant: (row as any).paymentIntent?.tenant ?? null,
      })
      if (outcome.success) {
        await recordNotificationDelivered(
          paymentIntentId,
          outcome.statusCode ?? 200,
          outcome.responseBody
        )
        delivered++
      } else {
        const permanent = Boolean(outcome.error?.includes('(permanent)'))
        await recordNotificationFailure(paymentIntentId, outcome.error || 'Delivery retry failed', {
          permanent,
          statusCode: outcome.statusCode,
        })
      }
    }
    return delivered
  } catch (err) {
    console.warn(`[reconcile] Failed flushing notifications for ${paymentIntentId}:`, err)
    return 0
  }
}

/**
 * Poll the payment provider for a single non-terminal `PaymentIntent` and, when
 * the provider confirms a terminal state (`success` / `failed`), atomically
 * settle the ledger and dispatch the signed partner notification.
 */
export async function reconcileSinglePaymentById(
  paymentIntentId: string,
  opts: {
    note?: string
    fallbackWebhookSecret?: string | null
  } = {}
): Promise<ReconcileSingleResult | null> {
  const payment = await db.paymentIntent.findUnique({
    where: { id: paymentIntentId },
    include: {
      provider: true,
      application: true,
      tenant: true,
      paymentType: true,
    },
  })

  if (!payment) return null

  if (payment.status === 'success' || payment.status === 'failed') {
    await flushPendingNotificationsForPayment(payment.id, {
      fallbackWebhookSecret: opts.fallbackWebhookSecret ?? payment.application?.apiKey ?? null,
      fallbackWebhookSecrets: fallbackSigningSecretsFromRow(payment.application),
    })
    return {
      paymentIntentId: payment.id,
      reference: payment.reference,
      status: payment.status,
      failureReason: payment.failureReason,
      completedAt: payment.completedAt,
      providerPaymentId: payment.providerPaymentId,
      transitioned: false,
    }
  }

  if (!payment.provider?.code) {
    return {
      status: payment.status,
      failureReason: payment.failureReason,
      completedAt: payment.completedAt,
      providerPaymentId: payment.providerPaymentId,
      transitioned: false,
    }
  }

  const intentMeta = safeJsonObject(payment.metadata)
  const resolvedPaymentTypeCode =
    payment.paymentType?.code ?? (intentMeta?.paymentTypeCode as string | undefined) ?? null
  const isPlatformPayment = isPlatformFeeType(resolvedPaymentTypeCode)

  let customCredentials: any = undefined
  if (payment.tenantId && payment.providerId && !isPlatformPayment) {
    const resolved = await resolveTenantOrPlatformCredentials(
      payment.tenantId,
      payment.providerId,
      payment.tenant?.code
    )
    if (!resolved) {
      return {
        status: payment.status,
        failureReason: payment.failureReason,
        completedAt: payment.completedAt,
        providerPaymentId: payment.providerPaymentId,
        transitioned: false,
      }
    }
    customCredentials = resolved.credentials
  }

  const providerClient = getPaymentProvider(payment.provider.code, customCredentials)
  if (!providerClient.checkPaymentStatus) {
    return {
      status: payment.status,
      failureReason: payment.failureReason,
      completedAt: payment.completedAt,
      providerPaymentId: payment.providerPaymentId,
      transitioned: false,
    }
  }

  const statusResult = await providerClient.checkPaymentStatus(
    payment.reference,
    payment.currency,
    payment.providerPaymentId || undefined
  )

  await db.paymentIntent
    .update({
      where: { id: payment.id },
      data: { lastPolledAt: new Date() },
    })
    .catch(() => {})

  if (
    isConfirmedTerminalStatus(statusResult, {
      amount: Number(payment.amount),
      currency: payment.currency,
      providerPaymentId: payment.providerPaymentId,
      reference: payment.reference,
    })
  ) {
    const completion = await completePayment({
      paymentIntentId: payment.id,
      status: statusResult.status,
      providerPaymentId: statusResult.providerPaymentId || payment.providerPaymentId,
      failureReason: statusResult.failureReason,
      amount: Number(payment.amount),
      currency: payment.currency,
      rawProviderResponse: JSON.stringify(statusResult),
      note: opts.note || 'LIVE_STATUS_RECONCILIATION',
    })

    if (!completion.wasAlreadyProcessed) {
      await enqueueWebhookNotification({
        paymentIntentId: payment.id,
        reference: payment.reference,
        status: statusResult.status,
        amount: Number(payment.amount),
        currency: payment.currency,
        providerPaymentId: statusResult.providerPaymentId || payment.providerPaymentId || '',
        failureReason: statusResult.failureReason,
        applicationId: payment.applicationId,
        webhookUrl: resolvePartnerWebhookUrl(payment.application),
        webhookSecret: webhookSecretFromRow(payment.application),
        fallbackWebhookSecret: opts.fallbackWebhookSecret ?? payment.application.apiKey ?? null,
        fallbackWebhookSecrets: fallbackSigningSecretsFromRow(payment.application),
        externalEntityId: payment.externalEntityId,
        tenantId: payment.tenantId,
        tenantCode: payment.tenant?.code ?? null,
        paymentTypeCode: resolvedPaymentTypeCode,
        metadata: intentMeta,
      })
    } else {
      await flushPendingNotificationsForPayment(payment.id, {
        fallbackWebhookSecret: opts.fallbackWebhookSecret ?? payment.application.apiKey ?? null,
        fallbackWebhookSecrets: fallbackSigningSecretsFromRow(payment.application),
      })
    }

    return {
      paymentIntentId: payment.id,
      reference: payment.reference,
      status: completion.intent.status,
      failureReason: completion.intent.failureReason,
      completedAt: completion.intent.completedAt,
      providerPaymentId: completion.intent.providerPaymentId,
      transitioned: !completion.wasAlreadyProcessed,
      providerHttpStatus: statusResult.httpStatus,
      providerFailureReason: statusResult.failureReason,
      rawProviderStatus: statusResult.raw ?? statusResult,
    }
  }

  return {
    paymentIntentId: payment.id,
    reference: payment.reference,
    status: payment.status,
    failureReason: payment.failureReason,
    completedAt: payment.completedAt,
    providerPaymentId: payment.providerPaymentId,
    transitioned: false,
    providerHttpStatus: statusResult.httpStatus,
    providerFailureReason: statusResult.failureReason,
    rawProviderStatus: statusResult.raw ?? statusResult,
  }
}

/**
 * Bounded reconciliation sweep for serverless deployments (e.g. Netlify where
 * Vercel Cron does not run automatically). Reconciles recent `processing` /
 * `pending` intents and retries due partner notifications within `budgetMs`.
 */
export async function reconcileProcessingPayments(
  opts: {
    limit?: number
    minAgeMs?: number
    minPollIntervalMs?: number
    budgetMs?: number
  } = {}
): Promise<{
  polled: number
  transitioned: number
  retriedNotifications: number
  maxAgeDays: number
  /**
   * Non-terminal intents OLDER than the sweep window. They are not polled by
   * this worker (by design: bounded work), so this number is the only signal
   * that a backlog exists outside the window. Non-zero means someone must run
   * a wider sweep (RECONCILE_MAX_AGE_DAYS=<n>) or reconcile by reference.
   */
  strandedBeyondWindow: number
  details: ReconcileSingleResult[]
}> {
  const limit = opts.limit ?? 12
  const minAgeMs = opts.minAgeMs ?? 5_000
  const minPollIntervalMs = opts.minPollIntervalMs ?? 10_000
  const budgetMs = opts.budgetMs ?? 8_000
  const startedAt = Date.now()

  let polled = 0
  let transitioned = 0
  let retriedNotifications = 0
  let strandedBeyondWindow = 0
  const details: ReconcileSingleResult[] = []
  const maxAgeDays = reconcileMaxAgeDays()
  const oldestEligible = reconcileCreatedAfter()

  try {
    const createdCutoff = new Date(Date.now() - minAgeMs)
    const pollCutoff = new Date(Date.now() - minPollIntervalMs)

    const candidates = await db.paymentIntent.findMany({
      where: {
        status: { in: ['processing', 'pending'] },
        createdAt: { lte: createdCutoff, gte: oldestEligible },
        ...(minPollIntervalMs > 0
          ? { OR: [{ lastPolledAt: null }, { lastPolledAt: { lte: pollCutoff } }] }
          : {}),
      },
      select: { id: true },
      orderBy: [{ lastPolledAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'desc' }],
      take: limit,
    })

    // Surface (never silently ignore) intents that fell outside the window.
    try {
      strandedBeyondWindow = await db.paymentIntent.count({
        where: {
          status: { in: ['processing', 'pending'] },
          createdAt: { lt: oldestEligible },
        },
      })
    } catch (countErr) {
      console.warn('[reconcile] Could not count intents outside the sweep window:', countErr)
    }

    for (const item of candidates) {
      if (Date.now() - startedAt >= budgetMs) break
      polled++
      try {
        const res = await reconcileSinglePaymentById(item.id, {
          note: 'AUTO_RECONCILE_SWEEP',
        })
        if (res) {
          details.push(res)
          if (res.transitioned) transitioned++
        }
      } catch (itemErr) {
        console.warn(`[reconcile] Error polling ${item.id}:`, itemErr)
      }
    }

    if (Date.now() - startedAt < budgetMs) {
      const dueNotifications = await db.internalNotification.findMany({
        where: {
          status: { in: ['pending', 'failed_retrying'] },
          OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: new Date() } }],
        },
        // Same reason as the per-payment flush above: a retry must keep the
        // tenant's own signing key rather than falling back to the shared one.
        include: { paymentIntent: { select: { tenant: true } } },
        orderBy: { createdAt: 'asc' },
        take: limit,
      })

      for (const row of dueNotifications) {
        if (Date.now() - startedAt >= budgetMs) break
        retriedNotifications++
        try {
          const outcome = await deliverQueuedNotification(row, {
            tenant: (row as any).paymentIntent?.tenant ?? null,
          })
          if (outcome.success) {
            await recordNotificationDelivered(
              row.paymentIntentId,
              outcome.statusCode ?? 200,
              outcome.responseBody
            )
          } else {
            const permanent = Boolean(outcome.error?.includes('(permanent)'))
            await recordNotificationFailure(
              row.paymentIntentId,
              outcome.error || 'Notification retry failed',
              { permanent, statusCode: outcome.statusCode }
            )
          }
        } catch (notifErr) {
          console.warn(`[reconcile] Error delivering notification ${row.id}:`, notifErr)
        }
      }
    }
  } catch (err) {
    console.warn('[reconcile] Sweep warning:', err)
  }

  return { polled, transitioned, retriedNotifications, maxAgeDays, strandedBeyondWindow, details }
}
