/**
 * Operational alerting worker.
 *
 * The system previously had no way to tell anyone that something was wrong: no
 * health endpoint, no monitoring, no error tracking. Stuck payments and dead
 * webhook deliveries were only discovered when a partner complained.
 *
 * This worker runs on a schedule (see vercel.json / scripts/setup-cron-schedules.ts)
 * and reports:
 *
 *   - dependency failures (DB / Redis)
 *   - payments stuck in pending|processing for over an hour
 *   - partner webhooks exhausted after every retry
 *   - an SMS queue backlog and terminally failed messages
 *
 * Findings are POSTed to `ALERT_WEBHOOK_URL` (Slack/Discord/anything that
 * accepts JSON) through safeFetch, and always returned in the response so an
 * external monitor can act on them without a chat integration.
 */

import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { redis } from '@/lib/redis'
import { verifyCronRequest } from '@/lib/qstash-verify'
import { safeFetch } from '@/lib/safe-fetch'
import { reconcileAllWallets, describeDrift } from '@/lib/ledger'

export const maxDuration = 60
export const dynamic = 'force-dynamic'

type Alert = {
  id: string
  severity: 'critical' | 'warning'
  title: string
  detail: string
  value?: number
  threshold?: number
}

/** Thresholds — env-overridable so tuning does not need a deploy. */
function thresholds() {
  return {
    stuckPaymentMinutes: Number(process.env.ALERT_STUCK_PAYMENT_MINUTES || 60),
    stuckPaymentCount: Number(process.env.ALERT_STUCK_PAYMENT_COUNT || 5),
    exhaustedNotifications: Number(process.env.ALERT_EXHAUSTED_NOTIFICATIONS || 1),
    smsQueueBacklog: Number(process.env.ALERT_SMS_QUEUE_BACKLOG || 100),
    // Count-based backlog alerting cannot see this failure. A single queued
    // message that never gets claimed means the drain is not running, and that
    // is a total outage of SMS delivery — not a backlog of 100. Observed live:
    // four rows, two of them stuck at `queued` for over an hour, well under the
    // count threshold.
    smsQueueLagMinutes: Number(process.env.ALERT_SMS_QUEUE_LAG_MINUTES || 15),
    failedSmsCount: Number(process.env.ALERT_FAILED_SMS || 20),
    walletDriftWallets: Number(process.env.ALERT_WALLET_DRIFT_WALLETS || 1),
    retryWorkerLagMinutes: Number(process.env.ALERT_RETRY_WORKER_LAG_MINUTES || 15),
  }
}

async function handleAlerts(request: Request) {
  try {
    const isAuthorized = await verifyCronRequest(request)
    if (!isAuthorized) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const limits = thresholds()
    const alerts: Alert[] = []
    const metrics: Record<string, number | string> = {}

    // ── 1. Dependencies ─────────────────────────────────────────────────────
    try {
      await db.$queryRawUnsafe('SELECT 1')
      metrics.database = 'ok'
    } catch (error: any) {
      metrics.database = 'down'
      alerts.push({
        id: 'database-down',
        severity: 'critical',
        title: 'Database unreachable',
        detail: error?.message || 'SELECT 1 failed',
      })
    }

    try {
      await redis.ping?.()
      metrics.redis = 'ok'
    } catch (error: any) {
      metrics.redis = 'down'
      alerts.push({
        id: 'redis-down',
        severity: 'critical',
        title: 'Redis unreachable',
        detail: error?.message || 'PING failed',
      })
    }

    // ── 2. Payments stuck in a non-terminal state ───────────────────────────
    try {
      const stuckSince = new Date(Date.now() - limits.stuckPaymentMinutes * 60 * 1000)
      const windowStart = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
      const stuck = await db.paymentIntent.count({
        where: {
          status: { in: ['pending', 'processing'] },
          createdAt: { lte: stuckSince, gte: windowStart },
        },
      })
      metrics.stuckPayments = stuck
      if (stuck >= limits.stuckPaymentCount) {
        alerts.push({
          id: 'payments-stuck',
          severity: 'critical',
          title: `${stuck} payments stuck for over ${limits.stuckPaymentMinutes} minutes`,
          detail: 'Provider callbacks or status polling are not resolving these intents.',
          value: stuck,
          threshold: limits.stuckPaymentCount,
        })
      }
    } catch (error: any) {
      console.error('[alerts] stuck payment check failed:', error)
    }

    // ── 3. Partner webhooks that gave up ────────────────────────────────────
    try {
      const since = new Date(Date.now() - 24 * 60 * 60 * 1000)
      const exhausted = await db.internalNotification.count({
        where: { status: 'failed_exhausted', updatedAt: { gte: since } },
      })
      metrics.exhaustedNotifications = exhausted
      if (exhausted >= limits.exhaustedNotifications) {
        alerts.push({
          id: 'notifications-exhausted',
          severity: 'critical',
          title: `${exhausted} partner webhook(s) exhausted all retries`,
          detail: 'A partner application has not been told about settled payments.',
          value: exhausted,
          threshold: limits.exhaustedNotifications,
        })
      }
    } catch (error: any) {
      console.error('[alerts] notification check failed:', error)
    }

    // ── 3b. Is the retry worker actually running? ───────────────────────────
    //
    // Every other signal here is derived from data the workers produce, so a
    // worker that has silently stopped looks exactly like a quiet system. This
    // one looks at the *schedule's* observable effect instead: a row that is due
    // to be retried and has been due for longer than the threshold means
    // /api/cron/notifications is not being called (schedule deleted, paused,
    // pointed at the wrong host, or QStash credentials rotated).
    //
    // Recovery is automatic once it runs again, so this is a warning — but it
    // is the difference between "the church is not being told" and nobody
    // knowing.
    try {
      const overdueSince = new Date(Date.now() - limits.retryWorkerLagMinutes * 60 * 1000)
      const [overdue, oldestDue] = await Promise.all([
        db.internalNotification.count({
          where: {
            status: { in: ['pending', 'failed_retrying'] },
            nextRetryAt: { lte: overdueSince },
          },
        }),
        db.internalNotification.findFirst({
          where: { status: { in: ['pending', 'failed_retrying'] }, nextRetryAt: { not: null } },
          orderBy: { nextRetryAt: 'asc' },
          select: { nextRetryAt: true },
        }),
      ])

      const lagMinutes = oldestDue?.nextRetryAt
        ? Math.max(0, Math.round((Date.now() - new Date(oldestDue.nextRetryAt).getTime()) / 60000))
        : 0
      metrics.notificationRetryOverdue = overdue
      metrics.notificationRetryLagMinutes = lagMinutes

      if (overdue > 0) {
        alerts.push({
          id: 'notification-worker-stalled',
          severity: 'warning',
          title: `${overdue} partner webhook retr${overdue === 1 ? 'y is' : 'ies are'} overdue by more than ${limits.retryWorkerLagMinutes} minutes`,
          detail:
            'The retry worker (/api/cron/notifications) does not appear to be running. ' +
            'Check that the QStash schedule exists and is not paused: ' +
            'npx tsx scripts/setup-cron-schedules.ts --verify',
          value: overdue,
          threshold: 0,
        })
      }
    } catch (error: any) {
      console.error('[alerts] retry worker liveness check failed:', error)
    }

    // ── 4. SMS backlog / failures ───────────────────────────────────────────
    try {
      const [queued, failed, oldestQueued] = await Promise.all([
        db.smsMessage.count({ where: { status: { in: ['queued', 'pending'] } } }),
        db.smsMessage.count({
          where: { status: 'failed', updatedAt: { gte: new Date(Date.now() - 60 * 60 * 1000) } },
        }),
        // `getDueQueued` applies no backoff and `nextAttemptAt` is never set to a
        // future date, so a queued row is always due. Age therefore measures the
        // drain, not the row.
        db.smsMessage.findFirst({
          where: { status: 'queued' },
          orderBy: { createdAt: 'asc' },
          select: { createdAt: true },
        }),
      ])
      metrics.smsQueued = queued
      metrics.smsFailedLastHour = failed

      const queueLagMinutes = oldestQueued?.createdAt
        ? Math.max(0, Math.round((Date.now() - new Date(oldestQueued.createdAt).getTime()) / 60000))
        : 0
      metrics.smsOldestQueuedMinutes = queueLagMinutes

      if (queueLagMinutes >= limits.smsQueueLagMinutes) {
        alerts.push({
          id: 'sms-queue-stalled',
          severity: 'critical',
          title: `Oldest queued SMS has waited ${queueLagMinutes} minutes`,
          // Deliberately not "backlog": one stuck message blocks every send
          // behind it, and the failure is otherwise invisible in the dashboard.
          detail:
            'Nothing is draining the SMS queue. The workers are QStash schedules, whose ' +
            'destinations are absolute URLs baked in at registration — a domain move leaves ' +
            'them pointing at the old host and every run fails silently. Verify with: ' +
            'npx tsx scripts/setup-cron-schedules.ts --verify',
          value: queueLagMinutes,
          threshold: limits.smsQueueLagMinutes,
        })
      }

      if (queued >= limits.smsQueueBacklog) {
        alerts.push({
          id: 'sms-backlog',
          severity: 'warning',
          title: `SMS queue backlog: ${queued} messages`,
          detail: 'Check that the SMS cron worker is scheduled and running.',
          value: queued,
          threshold: limits.smsQueueBacklog,
        })
      }
      if (failed >= limits.failedSmsCount) {
        alerts.push({
          id: 'sms-failures',
          severity: 'warning',
          title: `${failed} SMS failures in the last hour`,
          detail: 'Provider credentials, sender ID or balance may be the cause.',
          value: failed,
          threshold: limits.failedSmsCount,
        })
      }
    } catch (error: any) {
      console.error('[alerts] sms check failed:', error)
    }

    // ── 5. Wallet balances that disagree with their ledger ──────────────────
    // Balances are what a payout settles against, so drift here is money that
    // may not exist. See src/lib/ledger.ts and scripts/reconcile-ledger.ts.
    try {
      const reconciliation = await reconcileAllWallets(
        Number(process.env.ALERT_WALLET_SCAN_LIMIT || 1000)
      )
      metrics.walletsChecked = reconciliation.walletsChecked
      metrics.walletsDrifted = reconciliation.driftedCount

      if (reconciliation.driftedCount >= limits.walletDriftWallets) {
        const examples = reconciliation.drifted.slice(0, 5).map(describeDrift)
        alerts.push({
          id: 'wallet-ledger-drift',
          severity: 'critical',
          title: `${reconciliation.driftedCount} wallet balance(s) disagree with the ledger`,
          detail:
            `Settlements must not run against these balances. Run ` +
            `\`npm run ledger:reconcile\` for the full report.\n` +
            examples.join('\n'),
          value: reconciliation.driftedCount,
          threshold: limits.walletDriftWallets,
        })
      }
    } catch (error: any) {
      console.error('[alerts] wallet reconciliation failed:', error)
      alerts.push({
        id: 'wallet-reconciliation-failed',
        severity: 'warning',
        title: 'Wallet reconciliation could not run',
        detail: error?.message || 'Unknown error',
      })
    }

    // ── 5b. Withdrawals that need a human ───────────────────────────────────
    // Two shapes matter and neither is a backlog count:
    //
    //   • `ambiguous` payouts — the provider may or may not have moved money.
    //     These reconcile themselves, but if any have been sitting for more than
    //     an hour the provider is not answering and somebody must look.
    //   • `unbacked` payouts — a withdrawal paid out of a wallet with no
    //     recorded collections (only possible in PAYOUT_LEDGER_MODE=shadow).
    //     Each one is money leaving that the ledger cannot account for.
    try {
      const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000)

      const [stuckAmbiguous, unbackedCount, disputedCount] = await Promise.all([
        db.payoutIntent.count({
          where: {
            status: { in: ['pending', 'processing'] },
            ambiguous: true,
            createdAt: { lt: oneHourAgo },
          },
        }),
        db.payoutIntent.count({
          where: { metadata: { contains: '"fundingStatus":"unbacked"' } },
        }),
        // Settlements the gateway could not resolve: a payout that failed and
        // was refunded, or succeeded after being refunded, or whose outcome was
        // unknown when the money went back. `settlePayoutSuccess` and
        // `settlePayoutFailure` both write this status precisely so a human
        // looks at them — before this counter, nothing did.
        db.payoutTransaction.count({
          where: { status: 'disputed' },
        }),
      ])

      metrics.ambiguousPayouts = stuckAmbiguous
      metrics.unbackedPayouts = unbackedCount
      metrics.disputedPayouts = disputedCount

      if (stuckAmbiguous > 0) {
        alerts.push({
          id: 'ambiguous-payouts',
          severity: 'critical',
          title: `${stuckAmbiguous} withdrawal(s) unresolved for over an hour`,
          detail:
            'The provider may have moved this money and has not confirmed it. Do NOT retry these ' +
            'payouts. Check the provider dashboard for the destination numbers and reconcile by ' +
            'reference, then let the sweep settle them.',
          value: stuckAmbiguous,
          threshold: 0,
        })
      }

      if (disputedCount > 0) {
        alerts.push({
          id: 'disputed-payouts',
          severity: 'critical',
          title: `${disputedCount} withdrawal(s) need manual reconciliation`,
          detail:
            'These payouts moved money in a way the ledger cannot settle on its own: the provider ' +
            'reported a different final outcome than the one the gateway recorded, or the debit was ' +
            'refunded while the outcome was still unknown. The tenant wallet may be overstated by ' +
            'these amounts. Reconcile each one against the provider dashboard by reference before ' +
            'trusting a withdrawal from this tenant.',
          value: disputedCount,
          threshold: 0,
        })
      }

      if (unbackedCount > 0) {
        alerts.push({
          id: 'unbacked-payouts',
          severity: 'warning',
          title: `${unbackedCount} withdrawal(s) paid from an unbacked wallet`,
          detail:
            'PAYOUT_LEDGER_MODE=shadow allowed these because the wallet had no ledger history. ' +
            'If PAYOUT_LEDGER_MODE=shadow is still set, unset it once the migration backlog is paid so ' +
            'every withdrawal is backed by recorded collections.',
          value: unbackedCount,
          threshold: 0,
        })
      }
    } catch (error: any) {
      // A missing `payout_intents` table (deploy before `migrate deploy`) must
      // not take down the alerting worker — that would hide every other alert.
      console.error('[alerts] payout checks failed:', error)
    }

    // ── 6. Notify ───────────────────────────────────────────────────────────
    let notified = false
    let notifyError: string | undefined

    if (alerts.length > 0) {
      const target = process.env.ALERT_WEBHOOK_URL
      if (target) {
        try {
          const text = alerts
            .map((alert) => `${alert.severity === 'critical' ? '🔴' : '🟠'} *${alert.title}*\n${alert.detail}`)
            .join('\n\n')

          const res = await safeFetch(target, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              // `text` works for Slack and Discord; structured fields are there
              // for anything else that wants them.
              text: `Na'jiki alerts (${alerts.length})\n\n${text}`,
              alerts,
              metrics,
              timestamp: new Date().toISOString(),
            }),
            signal: AbortSignal.timeout(10_000),
          })
          notified = res.ok
          if (!res.ok) notifyError = `ALERT_WEBHOOK_URL responded ${res.status}`
        } catch (error: any) {
          notifyError = error?.message || 'notification delivery failed'
          console.error('[alerts] failed to deliver notification:', error)
        }
      } else {
        console.warn('[alerts] ALERT_WEBHOOK_URL is not configured — alerts are only returned in this response')
      }
    }

    return NextResponse.json({
      success: true,
      timestamp: new Date().toISOString(),
      alertCount: alerts.length,
      alerts,
      metrics,
      notified,
      ...(notifyError ? { notifyError } : {}),
    })
  } catch (error: any) {
    console.error('Alerts cron error:', error)
    return NextResponse.json(
      { error: 'Internal server error', message: error?.message || 'Unknown error' },
      { status: 500 }
    )
  }
}

export async function GET(request: Request) {
  return handleAlerts(request)
}

export async function POST(request: Request) {
  return handleAlerts(request)
}
