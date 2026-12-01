/**
 * Retention for withdrawal destinations.
 *
 * A payout's destination number is personal data for the same reason a payer's
 * number is — arguably more sensitive, because that number *received* money. The
 * policy (`retention.ts`) is unchanged; what is asserted here is that the store
 * actually applies it to `payout_intents` as well as intents and SMS, and that
 * the *money* is untouched while the identity is removed.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createFakeDb, type Row } from './helpers/fake-db.ts'
import { loadTsModule, srcPath } from './helpers/ts-load.ts'

const DAY = 24 * 60 * 60 * 1000

function payoutRow(overrides: Row = {}): Row {
  return {
    id: 'po_old',
    reference: 'SACCO-OUT-OLD',
    amount: 20000,
    currency: 'UGX',
    phoneNumber: '256772123456',
    phoneRedactedAt: null,
    status: 'success',
    createdAt: new Date(Date.now() - 120 * DAY),
    ...overrides,
  }
}

function loadStore(seed: Record<string, Row[]>) {
  const db = createFakeDb({
    paymentIntent: [],
    smsMessage: [],
    payoutIntent: [],
    ...seed,
  })

  const store = loadTsModule<any>('src/lib/retention-store.ts', {
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
  })

  return { store, db }
}

test('retention: a withdrawal destination older than the window is masked, the money is not', async () => {
  const { store, db } = loadStore({ payoutIntent: [payoutRow()] })

  const report = await store.applyPhoneRetention({ days: 90, mode: 'mask', now: new Date() })

  assert.equal(report.payoutIntentsRedacted, 1)
  const row = db.rows.payoutIntent[0]
  assert.notEqual(row.phoneNumber, '256772123456', 'the destination must no longer be contactable')
  assert.ok(String(row.phoneNumber).includes('*'), `expected a masked number, got ${row.phoneNumber}`)
  assert.ok(row.phoneRedactedAt instanceof Date)
  assert.equal(row.amount, 20000, 'the amount is financial history and stays')
  assert.equal(row.reference, 'SACCO-OUT-OLD')
})

test('retention: a withdrawal inside the window is left alone', async () => {
  const { store, db } = loadStore({
    payoutIntent: [payoutRow({ createdAt: new Date(Date.now() - 10 * DAY) })],
  })

  const report = await store.applyPhoneRetention({ days: 90, mode: 'mask', now: new Date() })

  assert.equal(report.payoutIntentsRedacted, 0)
  assert.equal(db.rows.payoutIntent[0].phoneNumber, '256772123456')
})

test('retention: purge mode writes a marker because the column is NOT NULL, and the worker is idempotent', async () => {
  const { store, db } = loadStore({ payoutIntent: [payoutRow()] })

  const first = await store.applyPhoneRetention({ days: 90, mode: 'purge', now: new Date() })
  assert.equal(first.payoutIntentsRedacted, 1)
  assert.equal(db.rows.payoutIntent[0].phoneNumber, store.REDACTED_RECIPIENT)

  const second = await store.applyPhoneRetention({ days: 90, mode: 'purge', now: new Date() })
  assert.equal(second.payoutIntentsRedacted, 0, 'a second run must not re-process the same row')
})

test('retention: a dry run reports what would change and writes nothing', async () => {
  const { store, db } = loadStore({ payoutIntent: [payoutRow()] })

  const report = await store.applyPhoneRetention({ days: 90, mode: 'mask', now: new Date(), dryRun: true })

  assert.equal(report.payoutIntentsRedacted, 1)
  assert.equal(db.rows.payoutIntent[0].phoneNumber, '256772123456')
  assert.equal(db.rows.payoutIntent[0].phoneRedactedAt, null)
})
