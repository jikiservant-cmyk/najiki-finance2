/**
 * Finding partner webhooks that were handed to QStash and never came back.
 *
 * THE HOLE THIS CLOSES
 * --------------------
 * When direct delivery of a partner webhook fails with a transient error and
 * QStash is configured, `enqueueWebhookNotification` publishes the signed body
 * to QStash and marks the row `dispatched`. The intent was that QStash retries
 * on its own and the worker stays out of the way — `getPendingNotifications()`
 * only selects `pending` and `failed_retrying`, and `recordNotificationDelivered`
 * / `recordNotificationFailure` only touch those two statuses as well.
 *
 * So a `dispatched` row is a one-way door. If QStash later gives up, or the
 * publish succeeded but the callback never landed, or the row was marked
 * `dispatched` and the process died before recording the outcome, **nothing ever
 * looks at that row again**. It is not `pending`, so it is not retried; it is not
 * `failed_retrying`, so it is not even visible as a failure. The partner simply
 * never hears about a payment or a withdrawal.
 *
 * This is not hypothetical. On the live SACCO application, three
 * `internal_notifications` rows sat in `dispatched` with `attemptCount = 0` and
 * `nextRetryAt = NULL`, the oldest 19 days old, for payments that had already
 * reached a terminal `failed` state. Kunity was never told.
 *
 * WHY NOT JUST INCLUDE `dispatched` IN THE DUE LIST
 * -------------------------------------------------
 * Because a genuinely in-flight row would then be double-delivered: QStash may
 * still be retrying it. Duplicate partner webhooks are survivable (they carry a
 * reference and are idempotent on the partner side) but they are not free, and a
 * withdrawal notification arriving twice reads badly.
 *
 * The discriminator is time. A row that was handed over moments ago may well
 * still be inside QStash's own retry budget. A row that has been sitting for
 * longer than any plausible QStash retry window has been dropped somewhere.
 * Those are the ones this function returns.
 *
 * The caller re-delivers them with the same signed payload — byte for byte, so
 * the original HMAC still verifies — and records the outcome, which moves the
 * row out of `dispatched` for good.
 */

/** Default age after which a `dispatched` row is presumed dropped. */
export const DEFAULT_DISPATCH_STALE_MS = 15 * 60 * 1000

export interface DispatchCandidate {
  status: string
  lastAttemptAt: Date | null
  createdAt: Date
}

/**
 * Should this notification row be re-delivered because its dispatch went quiet?
 *
 * `now` is injected so the rule is testable without waiting fifteen minutes.
 */
export function isStaleDispatch(
  row: DispatchCandidate,
  now: Date,
  staleMs: number = DEFAULT_DISPATCH_STALE_MS
): boolean {
  if (String(row.status).toLowerCase() !== 'dispatched') return false

  // Fall back to creation time when `lastAttemptAt` is absent: a row that was
  // never stamped is older, not newer, so the conservative reading is "stale".
  const since = row.lastAttemptAt ?? row.createdAt
  const ageMs = now.getTime() - since.getTime()

  if (!Number.isFinite(ageMs)) return false
  return ageMs >= staleMs
}

/**
 * Filter a batch, preserving order. Pure — the caller does the I/O.
 *
 * Returns the caller's own row type unchanged (`T`), so the route keeps its
 * `url` / `payload` / `applicationId` fields instead of being widened to the
 * three-field shape the predicate needs.
 */
export function selectStaleDispatches<T>(
  rows: T[],
  now: Date,
  staleMs: number = DEFAULT_DISPATCH_STALE_MS
): T[] {
  return rows.filter((row) => isStaleDispatch(row as DispatchCandidate, now, staleMs))
}
