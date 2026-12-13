/**
 * Notification retry worker.
 *
 * The `internal_notifications` table records every outbound partner webhook
 * with attemptCount / maxAttempts / nextRetryAt, and `getPendingNotifications()`
 * selects the rows that are due — but nothing was ever calling it. Failed
 * webhook deliveries were therefore never retried.
 *
 * This worker is intended to run every minute (see vercel.json) and:
 *   1. loads notifications that are due (status pending|failed_retrying),
 *   2. re-delivers them with the same timestamped HMAC signature,
 *   3. reschedules failures with exponential backoff, and
 *   4. marks rows failed_exhausted once maxAttempts is reached.
 */

import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { getPendingNotifications } from '@/lib/data'
import { verifyCronRequest } from '@/lib/qstash-verify'
import {
  deliverQueuedNotification,
  recordNotificationDelivered,
  recordNotificationFailure,
  recordNotificationRowOutcome,
} from '@/lib/payments'
import {
  deliverQueuedPayoutNotification,
  recordPayoutNotificationDelivered,
  recordPayoutNotificationFailure,
  recordPayoutNotificationRowOutcome,
} from '@/lib/payouts'
import { selectStaleDispatches, DEFAULT_DISPATCH_STALE_MS } from '@/lib/notification-sweep'

/**
 * The shape a stale-dispatch row is handled as. Declared here because the
 * checked-in Prisma client is only partially typed, so `findMany` results do not
 * always infer; naming the fields keeps the sweep honest about what it touches.
 *
 * The parent id is generic on purpose: `internal_notifications` carries
 * `paymentIntentId` and `payout_notifications` carries `payoutIntentId`, and
 * declaring both on one interface made neither table's row assignable.
 */
interface StaleDispatchBase {
  id: string
  url: string
  payload: string
  applicationId: string
  status: string
  lastAttemptAt: Date | null
  createdAt: Date
  attemptCount: number
  maxAttempts: number
}

interface StalePaymentDispatch extends StaleDispatchBase {
  paymentIntentId: string
}

interface StalePayoutDispatch extends StaleDispatchBase {
  payoutIntentId: string
}

// Allow more time on serverless platforms (Vercel caps at 60s on Hobby).
export const maxDuration = 60

// Never cache — this endpoint has side effects.
export const dynamic = 'force-dynamic'

type ProcessedResult = {
  id: string
  kind: 'payment' | 'payout'
  /** Payment intent id or payout intent id, depending on `kind`. */
  paymentIntentId: string
  status: 'delivered' | 'retrying' | 'exhausted'
  httpStatus?: number
  error?: string
}

/**
 * Payout notifications due for delivery.
 *
 * A payout's partner webhook lives in its own table (`payout_notifications`)
 * with the same columns and the same retry policy, and this worker drains both
 * so an operator has one place to look and one schedule to trust.
 */
async function getDuePayoutNotifications() {
  return db.payoutNotification.findMany({
    where: {
      status: { in: ['pending', 'failed_retrying'] },
      nextRetryAt: { lte: new Date() },
    },
    // The payout's tenant, so the retry re-signs with the tenant's own key
    // instead of downgrading to the application-wide one.
    include: { payoutIntent: { select: { tenant: true } } },
    orderBy: { nextRetryAt: 'asc' },
    take: 100,
  })
}

/**
 * Rows handed to QStash that never came back.
 *
 * `getPendingNotifications()` only selects `pending` / `failed_retrying`, so a
 * row marked `dispatched` is invisible to the retry loop. If QStash then gives
 * up, or the publish succeeded and its callback never landed, nothing ever
 * revisits the row: the partner is never told. Three such rows sat on the live
 * SACCO application for up to nineteen days.
 *
 * Only rows older than the QStash retry window are returned, so a delivery that
 * is genuinely still in flight is never sent twice.
 */
async function getStaleDispatchedPaymentNotifications() {
  const staleMs = Number(process.env.NOTIFICATION_DISPATCH_STALE_MS || DEFAULT_DISPATCH_STALE_MS)
  const cutoff = new Date(Date.now() - staleMs)
  const candidates = await db.internalNotification.findMany({
    where: { status: 'dispatched', lastAttemptAt: { lte: cutoff } },
    include: {
      paymentIntent: { include: { application: true, tenant: true } },
      application: true,
    },
    orderBy: { lastAttemptAt: 'asc' },
    take: 25,
  })
  return selectStaleDispatches<StalePaymentDispatch>(
    candidates as unknown as StalePaymentDispatch[],
    new Date(),
    staleMs
  )
}

async function getStaleDispatchedPayoutNotifications() {
  const staleMs = Number(process.env.NOTIFICATION_DISPATCH_STALE_MS || DEFAULT_DISPATCH_STALE_MS)
  const cutoff = new Date(Date.now() - staleMs)
  const candidates = await db.payoutNotification.findMany({
    where: { status: 'dispatched', lastAttemptAt: { lte: cutoff } },
    include: { payoutIntent: { select: { tenant: true } } },
    orderBy: { lastAttemptAt: 'asc' },
    take: 25,
  })
  return selectStaleDispatches<StalePayoutDispatch>(
    candidates as unknown as StalePayoutDispatch[],
    new Date(),
    staleMs
  )
}

async function handleRetry(request: Request) {
  try {
    const isAuthorized = await verifyCronRequest(request)
    if (!isAuthorized) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const due = await getPendingNotifications()
    const results: ProcessedResult[] = []
    let delivered = 0
    let skippedForTime = 0

    // Each delivery may take up to 10s, so a batch of 100 can outlive the
    // platform's function limit and get killed mid-run (leaving rows in an
    // unknown state). Stop early instead and let the next tick continue.
    const startedAt = Date.now()
    const budgetMs = Number(process.env.NOTIFICATION_WORKER_BUDGET_MS || 40_000)

    for (const row of due) {
      if (Date.now() - startedAt > budgetMs) {
        skippedForTime = due.length - results.length
        console.warn(
          `[notifications] time budget of ${budgetMs}ms reached after ${results.length} deliveries — ${skippedForTime} left for the next run`
        )
        break
      }

      const outcome = await deliverQueuedNotification(
        {
          id: row.id,
          url: row.url,
          payload: row.payload,
          applicationId: row.applicationId,
        },
        // Re-sign with the tenant's own key when it has one, so a retry cannot
        // silently downgrade to the shared application secret.
        { tenant: (row as any).paymentIntent?.tenant ?? null }
      )

      if (outcome.success) {
        await recordNotificationDelivered(
          row.paymentIntentId,
          outcome.statusCode ?? 200,
          outcome.responseBody
        )
        delivered++
        results.push({
          id: row.id,
          kind: 'payment',
          paymentIntentId: row.paymentIntentId,
          status: 'delivered',
          httpStatus: outcome.statusCode,
        })
        continue
      }

      const isPermanent = typeof outcome.error === 'string' && outcome.error.includes('(permanent)')
      await recordNotificationFailure(
        row.paymentIntentId,
        outcome.error || 'Unknown delivery error',
        { permanent: isPermanent, statusCode: outcome.statusCode }
      )

      // Reflect the post-attempt state so callers can see what happened.
      const attempt = (row.attemptCount ?? 0) + 1
      const maxAttempts = row.maxAttempts ?? 5
      const exhausted = isPermanent || attempt >= maxAttempts

      results.push({
        id: row.id,
        kind: 'payment',
        paymentIntentId: row.paymentIntentId,
        status: exhausted ? 'exhausted' : 'retrying',
        httpStatus: outcome.statusCode,
        error: outcome.error,
      })
    }

    // ── Payout notifications ────────────────────────────────────────────────
    // Same budget, same backoff, separate table. A withdrawal's completion
    // webhook is at least as important as a deposit's: the partner has already
    // had the money leave its wallet and needs to know it left.
    let payoutDelivered = 0
    if (Date.now() - startedAt < budgetMs) {
      const duePayouts = await getDuePayoutNotifications()
      for (const row of duePayouts) {
        if (Date.now() - startedAt > budgetMs) break

        const outcome = await deliverQueuedPayoutNotification(
          {
            id: row.id,
            url: row.url,
            payload: row.payload,
            applicationId: row.applicationId,
          },
          // Re-sign with the payout's own tenant key when it has one.
          { tenant: (row as any).payoutIntent?.tenant ?? null }
        )

        if (outcome.success) {
          await recordPayoutNotificationDelivered(
            row.payoutIntentId,
            outcome.statusCode ?? 200,
            outcome.responseBody
          )
          payoutDelivered++
          results.push({
            id: row.id,
            kind: 'payout',
            paymentIntentId: row.payoutIntentId,
            status: 'delivered',
            httpStatus: outcome.statusCode,
          })
          continue
        }

        const isPermanent = typeof outcome.error === 'string' && outcome.error.includes('(permanent)')
        await recordPayoutNotificationFailure(
          row.payoutIntentId,
          outcome.error || 'Unknown delivery error',
          { permanent: isPermanent, statusCode: outcome.statusCode }
        )

        const attempt = (row.attemptCount ?? 0) + 1
        const maxAttempts = row.maxAttempts ?? 5
        results.push({
          id: row.id,
          kind: 'payout',
          paymentIntentId: row.payoutIntentId,
          status: isPermanent || attempt >= maxAttempts ? 'exhausted' : 'retrying',
          httpStatus: outcome.statusCode,
          error: outcome.error,
        })
      }
    }

    // ── Recover dispatches that went quiet ─────────────────────────────────
    // Last, and only if there is budget left: the normal retry loop above gets
    // priority. These rows were handed to QStash and never came back, which
    // makes them invisible to every other query in the system — a partner who
    // is still owed a webhook, sitting in a status nothing looks at.
    let recoveredDispatches = 0

    if (Date.now() - startedAt < budgetMs) {
      const stalePayments = await getStaleDispatchedPaymentNotifications()

      for (const row of stalePayments) {
        if (Date.now() - startedAt > budgetMs) break

        const outcome = await deliverQueuedNotification(
          {
            id: row.id,
            url: row.url,
            payload: row.payload,
            applicationId: row.applicationId,
          },
          // Same rule as every other retry: keep the tenant's own signing key.
          { tenant: (row as any).paymentIntent?.tenant ?? null }
        )

        if (outcome.success) {
          await recordNotificationRowOutcome(row.id, {
            delivered: true,
            statusCode: outcome.statusCode ?? 200,
            responseBody: outcome.responseBody,
          })
          recoveredDispatches++
          delivered++
          results.push({
            id: row.id,
            kind: 'payment',
            paymentIntentId: row.paymentIntentId,
            status: 'delivered',
            httpStatus: outcome.statusCode,
          })
          continue
        }

        const isPermanent = typeof outcome.error === 'string' && outcome.error.includes('(permanent)')
        await recordNotificationRowOutcome(row.id, {
          delivered: false,
          reason: outcome.error || 'Unknown delivery error',
          statusCode: outcome.statusCode,
          permanent: isPermanent,
        })
        results.push({
          id: row.id,
          kind: 'payment',
          paymentIntentId: row.paymentIntentId,
          status: isPermanent ? 'exhausted' : 'retrying',
          httpStatus: outcome.statusCode,
          error: outcome.error,
        })
      }

      const stalePayouts = await getStaleDispatchedPayoutNotifications()

      for (const row of stalePayouts) {
        if (Date.now() - startedAt > budgetMs) break

        const outcome = await deliverQueuedPayoutNotification(
          {
            id: row.id,
            url: row.url,
            payload: row.payload,
            applicationId: row.applicationId,
          },
          // Re-sign with the payout's own tenant key when it has one.
          { tenant: (row as any).payoutIntent?.tenant ?? null }
        )

        if (outcome.success) {
          await recordPayoutNotificationRowOutcome(row.id, {
            delivered: true,
            statusCode: outcome.statusCode ?? 200,
            responseBody: outcome.responseBody,
          })
          recoveredDispatches++
          payoutDelivered++
          results.push({
            id: row.id,
            kind: 'payout',
            paymentIntentId: row.payoutIntentId,
            status: 'delivered',
            httpStatus: outcome.statusCode,
          })
          continue
        }

        const isPermanentPayout = typeof outcome.error === 'string' && outcome.error.includes('(permanent)')
        await recordPayoutNotificationRowOutcome(row.id, {
          delivered: false,
          reason: outcome.error || 'Unknown delivery error',
          statusCode: outcome.statusCode,
          permanent: isPermanentPayout,
        })
        results.push({
          id: row.id,
          kind: 'payout',
          paymentIntentId: row.payoutIntentId,
          status: isPermanentPayout ? 'exhausted' : 'retrying',
          httpStatus: outcome.statusCode,
          error: outcome.error,
        })
      }
    }

    return NextResponse.json({
      success: true,
      timestamp: new Date().toISOString(),
      dueCount: due.length,
      recoveredDispatchCount: recoveredDispatches,
      payoutDeliveredCount: payoutDelivered,
      processedCount: results.length,
      deliveredCount: delivered,
      skippedCount: skippedForTime,
      durationMs: Date.now() - startedAt,
      results,
    })
  } catch (error: any) {
    console.error('Notifications cron error:', error)
    return NextResponse.json(
      { error: 'Internal server error', message: error?.message || 'Unknown error' },
      { status: 500 }
    )
  }
}

export async function GET(request: Request) {
  return handleRetry(request)
}

export async function POST(request: Request) {
  return handleRetry(request)
}
