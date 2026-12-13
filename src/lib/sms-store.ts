/**
 * SMS message store.
 *
 * Backed by Postgres (`sms_messages`), not by a single Redis hash.
 *
 * The previous implementation kept every message in one Redis hash and called
 * `HGETALL` on every delivery-report callback and dashboard load. That is O(N)
 * network traffic and O(N) Upstash command billing per request, has no
 * retention story, and made the delivery-report path scan every message ever
 * sent. Indexed Postgres lookups replace it.
 *
 * The database is also the durable outbox; Redis holds optional wake-up hints
 * only. See sms-queue.ts.
 */

import { randomBytes } from 'crypto'
import { db } from './db'

/**
 * The literals retention writes over forgotten SMS fields.
 *
 * Defined here rather than imported from `retention-store` deliberately: that
 * module pulls in the whole retention stack (db, redaction, notification
 * signing), and `sms-store` is loaded bare by several tests and by the send
 * route. Importing it turned a one-line comparison into a module graph the
 * test harness could not resolve.
 *
 * They must not drift. The retention tests assert these values against the ones
 * `retention-store.ts` actually writes, so a change there fails loudly instead
 * of quietly re-breaking the retry path.
 */
const REDACTED_RECIPIENT = 'REDACTED'
const REDACTED_SMS_BODY = '[REDACTED]'

export type SmsStatus = 'queued' | 'pending' | 'unknown' | 'delivered' | 'failed'

export interface SmsRequest {
  id: string
  reference: string
  recipient: string
  message: string
  status: SmsStatus
  attemptCount: number
  applicationId?: string | null
  applicationCode: string
  providerCode: string
  cost: number
  senderId?: string | null
  providerMessageId?: string | null
  failureReason?: string | null
  nextAttemptAt?: Date | null
  notificationDeliveredAt?: Date | null
  notificationAttemptedAt?: Date | null
  createdAt: string
  updatedAt: string
}

/**
 * Placeholder unit cost, in UGX, until the provider reports the real one.
 *
 * UGX has no minor unit, so this is a whole-shilling figure. Exported so the
 * send routes and the reconciliation logic agree on the sentinel value.
 */
export const SMS_COST_PLACEHOLDER = 50

function newId(): string {
  return `sms_${randomBytes(10).toString('hex')}`
}

function newReference(): string {
  return `MSG-${Date.now().toString(16).toUpperCase()}-${randomBytes(3).toString('hex').toUpperCase()}`
}

/** Prisma rows are structurally compatible; the cast keeps callers honest. */
function toSms(row: unknown): SmsRequest {
  return row as SmsRequest
}

export class SmsDailyLimitError extends Error {
  readonly retryAfter: number
  constructor(retryAfter: number, scope: 'application' | 'tenant' = 'application') {
    super(
      scope === 'tenant'
        ? 'Daily SMS limit reached for this tenant'
        : 'Daily SMS limit reached for this application'
    )
    this.name = 'SmsDailyLimitError'
    this.retryAfter = retryAfter
  }
}

function newSmsData(params: {
  recipient: string; message: string; applicationCode: string; providerCode: string
  cost: number; applicationId?: string | null; senderId?: string | null; idempotencyKey?: string | null
  tenantId?: string | null
}) {
  return {
    id: newId(), reference: newReference(), recipient: params.recipient,
    message: params.message, status: 'queued', attemptCount: 0,
    applicationId: params.applicationId ?? null, applicationCode: params.applicationCode,
    providerCode: params.providerCode, cost: params.cost,
    senderId: params.senderId ?? null, idempotencyKey: params.idempotencyKey ?? null,
    tenantId: params.tenantId ?? null,
  }
}

export class SmsIdempotencyConflictError extends Error {
  constructor() {
    super('Idempotency key was already used for a different SMS')
    this.name = 'SmsIdempotencyConflictError'
  }
}

export const smsStore = {
  /**
   * Create a message, or return the one a previous attempt with the same
   * idempotency key already created.
   *
   * The lookup-then-insert would race under concurrent retries, so the unique
   * constraint on (applicationId, idempotencyKey) is the real guard: whichever
   * insert loses gets a P2002 and reads back the winner's row. SMS costs money
   * per message, so a duplicate here is a duplicate charge.
   *
   * Returns `created: false` when an existing message was reused.
   */
  createOrGet: async (params: {
    recipient: string
    message: string
    applicationCode: string
    providerCode: string
    cost: number
    applicationId: string
    senderId?: string | null
    idempotencyKey?: string | null
    dailyLimit: number
    /**
     * The tenant this message is sent for. Recorded so the delivery-status
     * endpoint can scope a per-tenant key to its own history; a tenant-less
     * send leaves it null.
     */
    tenantId?: string | null
  }): Promise<{ sms: SmsRequest; created: boolean }> => {
    const key = params.idempotencyKey?.trim() || null

    // The transaction-level advisory lock serializes all sends for this app.
    // Count and insert MUST use the same transaction/connection; a separate
    // count in the route let concurrent requests all observe quota remaining.
    return db.$transaction(async (tx) => {
      await tx.$queryRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))::text', params.applicationId)
      // Measure the UTC day AFTER waiting for the lock; otherwise a request
      // stalled across midnight can be counted against yesterday but inserted
      // into today's quota. Persist that exact timestamp with the SMS.
      const now = new Date()
      const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
      const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000)
      if (key) {
        // Scoped by TENANT as well as application. `idempotencyKey` is
        // client-supplied, so application-wide dedup let one tenant present a
        // sibling's key and receive that sibling's message record (or have a
        // real send suppressed as "already sent"). A tenant-less send keeps its
        // own namespace for the same reason — it must not collide with an
        // attributed tenant's key either.
        const existing = await tx.smsMessage.findFirst({
          where: {
            applicationId: params.applicationId,
            idempotencyKey: key,
            tenantId: params.tenantId ?? null,
          },
        })
        if (existing) {
          // Retention replaces `recipient` with `REDACTED` in place once the
          // message is older than the retention window (retention-store.ts),
          // while the idempotency key has no TTL of its own. Comparing the
          // recipient unconditionally therefore refused a legitimate retry of
          // a message whose recipient had been forgotten, with an error
          // blaming the partner for reusing a key for "a different SMS".
          //
          // The recipient is only comparable while it is still known. The rest
          // of the row still identifies the intent, so a genuinely different
          // message under a used key is still refused.
          //
          // The body is purged the same way, and later: once a message is old
          // enough, `message` becomes `[REDACTED]`. Both fields are therefore
          // only comparable while they are still known. Without this second
          // guard the first fix only moved the window — a retry inside the
          // recipient-redaction horizon worked, and the same retry a month
          // later failed again, for a different reason.
          const recipientComparable = !existing.recipientRedactedAt && existing.recipient !== REDACTED_RECIPIENT
          const bodyComparable = existing.message !== REDACTED_SMS_BODY
          if (
            (recipientComparable && existing.recipient !== params.recipient) ||
            (bodyComparable && existing.message !== params.message) ||
            (existing.senderId ?? null) !== (params.senderId ?? null)
          ) {
            throw new SmsIdempotencyConflictError()
          }
          return { sms: toSms(existing), created: false }
        }
      }
      // ── Counted per TENANT when there is one ────────────────────────────────
      //
      // This ceiling used to count every message the application sent. Once a
      // single application hosts several SACCOs and each holds its own key,
      // that makes the ceiling a weapon between them: the busiest tenant spends
      // it, and its sibling — which has sent nothing at all — is refused with
      // 429 for the rest of the day. Demonstrated directly: kun had 0 messages
      // that day and was rejected because lun had used all 10.
      //
      // A tenant-attributed message is therefore charged to its own tenant's
      // day. An unattributed (application-level) send keeps the application
      // namespace, exactly as an unattributed row keeps its own idempotency
      // namespace, so legacy behaviour is unchanged for single-tenant apps.
      const quotaScope = params.tenantId
        ? { applicationId: params.applicationId, tenantId: params.tenantId }
        : { applicationId: params.applicationId, tenantId: null }
      const sentToday = await tx.smsMessage.count({
        where: { ...quotaScope, createdAt: { gte: dayStart, lt: dayEnd } },
      })
      if (sentToday >= params.dailyLimit) {
        throw new SmsDailyLimitError(
          Math.max(1, Math.ceil((dayEnd.getTime() - now.getTime()) / 1000)),
          params.tenantId ? 'tenant' : 'application'
        )
      }
      const sms = await tx.smsMessage.create({
        data: { ...newSmsData({ ...params, idempotencyKey: key }), createdAt: now },
      })
      return { sms: toSms(sms), created: true }
    }, { maxWait: 5_000, timeout: 10_000 })
  },

  /** A DB compare-and-swap is the send claim. Duplicate Redis jobs are harmless. */
  claimForSending: async (id: string): Promise<SmsRequest | null> => {
    const now = new Date()
    const result = await db.smsMessage.updateMany({
      where: { id, status: 'queued', OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] },
      data: { status: 'pending', attemptCount: { increment: 1 }, nextAttemptAt: null },
    })
    if (result.count !== 1) return null
    const row = await db.smsMessage.findUnique({ where: { id } })
    return row ? toSms(row) : null
  },

  /** Redis is only a wake-up hint; queued DB rows survive missing list writes. */
  getDueQueued: async (limit = 50): Promise<string[]> => {
    const rows = await db.smsMessage.findMany({
      where: { status: 'queued', OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: new Date() } }] },
      select: { id: true }, orderBy: { createdAt: 'asc' }, take: limit,
    })
    return rows.map((row) => row.id)
  },

  /** Do not overwrite a terminal DLR that arrived before the send response. */
  recordProviderAcceptance: async (id: string, providerMessageId: string | undefined): Promise<boolean> => {
    const result = await db.smsMessage.updateMany({
      where: { id, status: 'pending' },
      data: { ...(providerMessageId ? { providerMessageId } : {}), failureReason: null },
    })
    return result.count === 1
  },

  /**
   * Explicit provider rejection is safe to fail; transport exceptions are NOT.
   *
   * `reason` should be the provider's own status word. It is optional so older
   * callers keep the previous behaviour, but passing it is what makes the stored
   * `failure_reason` usable — it previously said "Provider rejected SMS" for
   * every distinct rejection the provider can return.
   */
  failExplicitly: async (id: string, reason?: string | null): Promise<boolean> => {
    const detail = String(reason ?? '').trim().slice(0, 200) || 'Provider rejected SMS'
    const result = await db.smsMessage.updateMany({
      where: { id, status: 'pending' },
      data: { status: 'failed', failureReason: detail },
    })
    return result.count === 1
  },

  /**
   * Close out rows that were claimed but never reached the provider hand-off.
   *
   * THE BUG THIS EXISTS FOR
   * -----------------------
   * `processBatch` claims a row (`queued → pending`, `attemptCount++`) and only
   * afterwards calls the provider and then `recordProviderAcceptance` — the sole
   * writer of `providerMessageId`. If the process dies in between (serverless
   * timeout, cold-start eviction, a crash), the row is left:
   *
   *     status = 'pending', providerMessageId = NULL, attemptCount >= 1
   *
   * and nothing can recover it. The queued sweep selects only `queued`, the
   * claim only accepts `queued`, and delivery reports are matched by
   * `providerMessageId`, which was never written. The row therefore reads as
   * `pending` in the dashboard for the full 48 hours until `markStalePendingUnknown`
   * moves it — long after the recipient's phone may have received the message.
   *
   * WHY `unknown` AND NOT `failed`
   * ------------------------------
   * We genuinely do not know whether the carrier accepted it: the request may
   * have been transmitted and the response lost. Marking `failed` would invite a
   * resend (a second billed message) or a refund for a delivered one. `unknown`
   * is the honest terminal state, it is already part of the vocabulary, it
   * supports `SMS_NOTIFY_UNKNOWN` so the partner learns, and it stops the
   * dashboard presenting a dead row as in-flight.
   *
   * Rows that DID receive a provider id are untouched: a delivery report can
   * still settle those, so they must stay `pending`.
   */
  reclaimOrphanedPending: async (minutes = 5): Promise<number> => {
    const age = Math.max(1, Math.min(Math.floor(minutes), 1440))
    const cutoff = new Date(Date.now() - age * 60 * 1000)
    const result = await db.smsMessage.updateMany({
      where: {
        status: 'pending',
        providerMessageId: null,
        attemptCount: { gt: 0 },
        updatedAt: { lt: cutoff },
      },
      data: {
        status: 'unknown',
        failureReason:
          'Provider outcome unknown: claimed but no provider message id was recorded. ' +
          'The carrier may or may not have accepted it; not resent, to avoid a duplicate charge.',
      },
    })
    return result.count
  },

  /** A missing/late DLR is unknown, never delivered and never auto-retried. */
  markStalePendingUnknown: async (hours = 48): Promise<number> => {
    const result = await db.smsMessage.updateMany({
      where: { status: 'pending', updatedAt: { lt: new Date(Date.now() - hours * 60 * 60 * 1000) } },
      data: { status: 'unknown' },
    })
    return result.count
  },

  getPendingTerminalNotifications: async (limit = 20): Promise<SmsRequest[]> => {
    // `unknown` is terminal too (see markStalePendingUnknown), but it is only
    // included when SMS_NOTIFY_UNKNOWN=true. Default behaviour is unchanged:
    // partners that have not implemented handling for it must not start
    // receiving a status they never expect.
    const terminal: string[] = ['delivered', 'failed']
    if (String(process.env.SMS_NOTIFY_UNKNOWN ?? '').trim().toLowerCase() === 'true') {
      terminal.push('unknown')
    }
    const rows = await db.smsMessage.findMany({
      where: { status: { in: terminal }, notificationDeliveredAt: null },
      // Never let an unavailable endpoint monopolize the first page forever.
      orderBy: { notificationAttemptedAt: { sort: 'asc', nulls: 'first' } }, take: limit,
    })
    return (rows as unknown[]).map(toSms)
  },

  markNotificationAttempted: async (id: string, status: SmsStatus): Promise<void> => {
    await db.smsMessage.updateMany({
      where: { id, status, notificationDeliveredAt: null },
      data: { notificationAttemptedAt: new Date() },
    })
  },

  markNotificationDelivered: async (id: string, status: SmsStatus): Promise<void> => {
    await db.smsMessage.updateMany({
      where: { id, status, notificationDeliveredAt: null },
      data: { notificationDeliveredAt: new Date() },
    })
  },

  /** Only a matching provider ID may transition a nonterminal message to terminal. */
  applyDeliveryReport: async (id: string, providerMessageId: string, status: 'delivered' | 'failed'): Promise<boolean> => {
    const result = await db.smsMessage.updateMany({
      where: { id, providerMessageId, status: { in: ['pending', 'unknown'] } },
      data: { status },
    })
    return result.count === 1
  },

  /** Store an authenticated report BEFORE looking up the SMS. First terminal
   * report wins, including when concurrent duplicate callbacks arrive.
   */
  rememberDeliveryReport: async (providerMessageId: string, status: 'delivered' | 'failed'): Promise<void> => {
    try {
      await db.smsDeliveryReport.create({ data: { providerMessageId, status } })
    } catch (error) {
      if ((error as { code?: string })?.code !== 'P2002') throw error
    }
  },

  /** Reconcile even when a callback raced with recordProviderAcceptance(). */
  resolveDeliveryReport: async (providerMessageId: string): Promise<SmsRequest | null> => {
    const report = await db.smsDeliveryReport.findUnique({ where: { providerMessageId } })
    if (!report || report.appliedAt) return null
    const match = await smsStore.findByProviderMessageId(providerMessageId)
    if (!match || !['pending', 'unknown', 'delivered', 'failed'].includes(match.status)) {
      await db.smsDeliveryReport.updateMany({
        where: { providerMessageId, appliedAt: null }, data: { lastCheckedAt: new Date() },
      })
      return null
    }
    // CAS prevents contradictory/duplicate DLRs from rewriting terminal rows.
    const changed = await smsStore.applyDeliveryReport(match.id, providerMessageId, report.status as 'delivered' | 'failed')
    await db.smsDeliveryReport.updateMany({
      where: { providerMessageId, appliedAt: null }, data: { appliedAt: new Date() },
    })
    return changed ? smsStore.get(match.id) : null
  },

  getUnappliedDeliveryReportIds: async (limit = 20): Promise<string[]> => {
    const rows = await db.smsDeliveryReport.findMany({
      where: { appliedAt: null },
      orderBy: { lastCheckedAt: { sort: 'asc', nulls: 'first' } },
      select: { providerMessageId: true }, take: limit,
    })
    return rows.map((row) => row.providerMessageId)
  },

  pruneDeliveryReports: async (days = 7): Promise<number> => {
    const expired = await db.smsDeliveryReport.findMany({
      where: { receivedAt: { lt: new Date(Date.now() - days * 24 * 60 * 60 * 1000) } },
      select: { providerMessageId: true }, orderBy: { receivedAt: 'asc' }, take: 200,
    })
    if (!expired.length) return 0
    const result = await db.smsDeliveryReport.deleteMany({
      where: { providerMessageId: { in: expired.map((row) => row.providerMessageId) } },
    })
    return result.count
  },

  get: async (id: string): Promise<SmsRequest | null> => {
    if (!id) return null
    const row = await db.smsMessage.findUnique({ where: { id } })
    return row ? toSms(row) : null
  },

  /** Most recent messages, newest first. Bounded — the dashboard must not drain the table. */
  getRecent: async (limit = 200): Promise<SmsRequest[]> => {
    const rows = await db.smsMessage.findMany({
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 1000),
    })
    return (rows as unknown[]).map(toSms)
  },

  /** Aggregates for the dashboard, computed by the database rather than in JS. */
  getStats: async (): Promise<{
    total: number
    delivered: number
    pending: number
    failed: number
    unknown: number
    queued: number
    deliveredCost: number
    deliveryRate: string
  }> => {
    const [total, grouped, costRows] = await Promise.all([
      db.smsMessage.count(),
      db.smsMessage.groupBy({ by: ['status'], _count: true }),
      db.smsMessage.aggregate({ _sum: { cost: true }, where: { status: 'delivered' } }),
    ])

    const counts: Record<string, number> = {}
    for (const row of grouped as Array<{ status: string; _count: number }>) {
      counts[String(row.status)] = row._count
    }

    const delivered = counts.delivered ?? 0
    return {
      total,
      delivered,
      pending: counts.pending ?? 0,
      failed: counts.failed ?? 0,
      unknown: counts.unknown ?? 0,
      queued: counts.queued ?? 0,
      deliveredCost: Number((costRows as { _sum?: { cost?: number | null } })?._sum?.cost ?? 0),
      deliveryRate: total > 0 ? ((delivered / total) * 100).toFixed(1) : '0',
    }
  },

  /**
   * Replace the placeholder cost with what the provider actually charged.
   *
   * `cost` was hardcoded to 50 at creation and the real figure returned by the
   * provider was discarded, yet the dashboard sums this column and labels it
   * "Total Cost". Real cost varies by destination, by sender ID and by message
   * length (a long SMS is billed as multiple parts), so the placeholder was
   * wrong in every direction.
   *
   * Only overwrites a zero/placeholder value: a settled cost is not re-derived
   * from a later retry, which could double-count parts.
   */
  updateProviderCost: async (id: string, cost: number | null | undefined): Promise<boolean> => {
    if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) return false
    const rounded = Math.round(cost)

    try {
      const result = await db.smsMessage.updateMany({
        where: { id, cost: SMS_COST_PLACEHOLDER },
        data: { cost: rounded },
      })
      return result.count > 0
    } catch {
      return false
    }
  },

  /**
   * Delivery-report lookup: O(1) on the provider message id index.
   * Replaces "fetch every SMS ever sent and scan in JS".
   */
  findByProviderMessageId: async (providerMessageId: string): Promise<SmsRequest | null> => {
    if (!providerMessageId) return null
    const rows = await db.smsMessage.findMany({ where: { providerMessageId }, take: 2 })
    // A non-unique provider ID is ambiguous; never guess the application.
    return rows.length === 1 ? toSms(rows[0]) : null
  },

}
