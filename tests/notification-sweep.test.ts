/**
 * The "handed to QStash and never came back" hole.
 *
 * Live evidence this exists: on the SACCO application, three
 * `internal_notifications` rows sat in `dispatched` with `attemptCount = 0` and
 * `nextRetryAt = NULL` — the oldest 19 days old — for payments that had already
 * reached a terminal `failed` state. Kunity was never told those deposits failed.
 *
 * The rule has two sides, and both matter:
 *
 *   • a row that is still inside a plausible QStash retry window must NOT be
 *     swept, or a withdrawal notification is delivered twice;
 *   • a row younger than the window but *pending* must not be swept either —
 *     that is the normal path, and the worker handles it.
 *
 * `now` is injected so none of this needs a clock or a sleep.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTsModule } from './helpers/ts-load.ts'

const { isStaleDispatch, selectStaleDispatches, DEFAULT_DISPATCH_STALE_MS } = loadTsModule(
  'src/lib/notification-sweep.ts'
)

const NOW = new Date('2026-12-01T12:00:00.000Z')
const minutesAgo = (n: number) => new Date(NOW.getTime() - n * 60_000)

test('a long-abandoned dispatch is swept — this is the live SACCO bug', () => {
  // Exactly the shape found in production: dispatched, zero attempts, no retry
  // scheduled, 19 days old.
  const row = { status: 'dispatched', lastAttemptAt: minutesAgo(19 * 24 * 60), createdAt: minutesAgo(19 * 24 * 60) }
  assert.equal(isStaleDispatch(row, NOW), true)
})

test('a dispatch still inside the QStash retry window is left alone', () => {
  // Sweeping this would double-deliver to the partner while QStash is still
  // retrying the same row.
  const row = { status: 'dispatched', lastAttemptAt: minutesAgo(2), createdAt: minutesAgo(3) }
  assert.equal(isStaleDispatch(row, NOW), false)
})

test('the boundary is inclusive at the stale threshold and exclusive just inside it', () => {
  const atThreshold = { status: 'dispatched', lastAttemptAt: new Date(NOW.getTime() - DEFAULT_DISPATCH_STALE_MS), createdAt: minutesAgo(60) }
  const justInside = { status: 'dispatched', lastAttemptAt: new Date(NOW.getTime() - DEFAULT_DISPATCH_STALE_MS + 1), createdAt: minutesAgo(60) }
  assert.equal(isStaleDispatch(atThreshold, NOW), true)
  assert.equal(isStaleDispatch(justInside, NOW), false)
})

test('only `dispatched` rows are ever swept', () => {
  for (const status of ['pending', 'failed_retrying', 'failed_exhausted', 'delivered']) {
    const row = { status, lastAttemptAt: minutesAgo(60 * 24), createdAt: minutesAgo(60 * 24) }
    assert.equal(isStaleDispatch(row, NOW), false, `${status} must not be swept`)
  }
})

test('a dispatch with no lastAttemptAt is judged on creation time', () => {
  // Older, not newer — the conservative reading, so it cannot hide forever.
  const abandoned = { status: 'dispatched', lastAttemptAt: null, createdAt: minutesAgo(60 * 24) }
  const fresh = { status: 'dispatched', lastAttemptAt: null, createdAt: minutesAgo(1) }
  assert.equal(isStaleDispatch(abandoned, NOW), true)
  assert.equal(isStaleDispatch(fresh, NOW), false)
})

test('status matching ignores case', () => {
  assert.equal(isStaleDispatch({ status: 'DISPATCHED', lastAttemptAt: minutesAgo(60), createdAt: minutesAgo(60) }, NOW), true)
})

test('the filter preserves order and drops only what it should', () => {
  const rows = [
    { id: 'a', status: 'dispatched', lastAttemptAt: minutesAgo(30), createdAt: minutesAgo(30) },
    { id: 'b', status: 'pending', lastAttemptAt: minutesAgo(30), createdAt: minutesAgo(30) },
    { id: 'c', status: 'dispatched', lastAttemptAt: minutesAgo(1), createdAt: minutesAgo(1) },
    { id: 'd', status: 'dispatched', lastAttemptAt: minutesAgo(120), createdAt: minutesAgo(120) },
  ]
  assert.deepEqual(
    selectStaleDispatches(rows, NOW).map((r: { id: string }) => r.id),
    ['a', 'd']
  )
})

test('a future-dated lastAttemptAt is not treated as stale', () => {
  // Clock skew must not cause a just-published row to be re-sent.
  const skewed = { status: 'dispatched', lastAttemptAt: new Date(NOW.getTime() + 60_000), createdAt: NOW }
  assert.equal(isStaleDispatch(skewed, NOW), false)
})
