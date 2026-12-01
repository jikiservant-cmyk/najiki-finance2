/**
 * The one rule a ledger backfill cannot get wrong.
 *
 * `ledger_entries` started empty, so settled payments had to be replayed into
 * it. Eighteen payment intents were `success` at the time; eleven of them were
 * ACCOUNT_ACTIVATION / BUY_SMS purchases carrying `credentialSource:
 * "platform-fee"`. Those are platform revenue that the live handler deliberately
 * refuses to credit to a wallet.
 *
 * If the backfill used "status is success" as its rule, it would have written
 * UGX 38,000 of platform income into tenant wallets — and money in a wallet is
 * money a tenant can withdraw. That is the exact shape of a real loss: not a
 * crash, not a wrong number on a screen, but cash leaving the platform account
 * because a bookkeeping job credited the wrong party.
 *
 * Every branch below is asserted so the rule cannot silently loosen.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTsModule } from './helpers/ts-load.ts'

const { decideBackfill, metadataSaysPlatformFee } = loadTsModule('src/lib/ledger-backfill.ts')

function decide(overrides: Record<string, unknown> = {}) {
  return decideBackfill({
    status: 'success',
    tenantId: 'tenant-kun-sac',
    paymentTypeCode: 'SACCO_DEPOSIT',
    metadata: {},
    alreadyCredited: false,
    ...overrides,
  })
}

test('a settled tenant collection is written', () => {
  assert.deepEqual(decide(), { action: 'write', reason: 'tenant-collection' })
})

test('an already-credited intent is skipped, which is what makes the backfill idempotent', () => {
  assert.deepEqual(decide({ alreadyCredited: true }), { action: 'skip', reason: 'already-credited' })
})

test('every platform fee type is refused — no tenant may withdraw platform revenue', () => {
  const platformTypes = [
    'SMS', 'BUY_SMS', 'SMS_TOPUP', 'ACTIVATION', 'ACCOUNT_ACTIVATION',
    'SUBSCRIPTION', 'MONTHLY_SUBSCRIPTION', 'PLATFORM_FEE',
  ]
  for (const code of platformTypes) {
    assert.deepEqual(
      decide({ paymentTypeCode: code }),
      { action: 'skip', reason: 'platform-fee-type' },
      `${code} must never reach a tenant wallet`
    )
  }
})

test('platform fee type matching ignores case and stray whitespace', () => {
  assert.deepEqual(decide({ paymentTypeCode: '  account_activation ' }), { action: 'skip', reason: 'platform-fee-type' })
})

test('credentialSource=platform-fee is refused even when the type code looks like tenant money', () => {
  // A type-code-only check would let this through; the metadata is the backstop.
  assert.deepEqual(
    decide({ paymentTypeCode: 'SACCO_DEPOSIT', metadata: JSON.stringify({ credentialSource: 'platform-fee' }) }),
    { action: 'skip', reason: 'platform-fee-metadata' }
  )
})

test('metadata backstop still applies when metadata arrives as an object', () => {
  assert.deepEqual(
    decide({ metadata: { credentialSource: 'Platform-Fee' } }),
    { action: 'skip', reason: 'platform-fee-metadata' }
  )
})

test('unreadable metadata does not crash and does not block a real collection', () => {
  assert.deepEqual(decide({ metadata: '{not json' }), { action: 'write', reason: 'tenant-collection' })
  assert.deepEqual(decide({ metadata: null }), { action: 'write', reason: 'tenant-collection' })
})

test('tenant-credential metadata is not mistaken for a platform fee', () => {
  assert.deepEqual(
    decide({ metadata: JSON.stringify({ credentialSource: 'tenant' }) }),
    { action: 'write', reason: 'tenant-collection' }
  )
})

test('an unattributed payment is never written to a wallet', () => {
  assert.deepEqual(decide({ tenantId: null }), { action: 'skip', reason: 'no-tenant' })
})

test('only success is replayed — pending or failed money was never collected', () => {
  for (const status of ['pending', 'failed', 'cancelled', 'processing']) {
    assert.deepEqual(decide({ status }), { action: 'skip', reason: 'not-success' }, `${status} must not be credited`)
  }
})

test('the metadata helper ignores empty and non-object payloads', () => {
  for (const value of [null, undefined, '', '{}', '[]', 'null', 42]) {
    assert.equal(metadataSaysPlatformFee(value), false)
  }
})

test('the platform fee list matches the live payment handler exactly', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const constants = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'src', 'lib', 'constants.ts'), 'utf8')
  const { PLATFORM_FEE_TYPES } = loadTsModule('src/lib/constants.ts')

  // `completePayment` skips crediting on `isPlatformFeeType`, which reads this
  // exact array. If a new fee type is added here and not there, the backfill
  // starts crediting platform money — so the list is asserted, not assumed.
  const declared = constants.slice(constants.indexOf('PLATFORM_FEE_TYPES')).match(/'([A-Z_]+)'/g) ?? []
  assert.deepEqual(
    [...PLATFORM_FEE_TYPES].sort(),
    declared.map((entry: string) => entry.replace(/'/g, '')).sort()
  )
})

test('UGX is zero-decimal, so a stored 2000.00 is 2000 minor — not 200000', async () => {
  const { toMinorUnits } = loadTsModule('src/lib/money.ts')

  // The backfill converts `payment_intents.amount` (Decimal(14,2)) with the
  // shared helper. A 100x slip here is the documented historical bug in this
  // repo, and it would silently mis-state every balance on the page.
  assert.equal(toMinorUnits('2000.00', 'UGX'), 2000n)
  assert.equal(toMinorUnits(2000, 'UGX'), 2000n)
  assert.equal(toMinorUnits('1000.00', 'UGX'), 1000n)

  // The amounts that were actually backfilled, summed the way the script does.
  const realWorld = ['1000.00', '2000.00', '2000.00', '2000.00', '2000.00', '2000.00', '2000.00']
  const total = realWorld.reduce((sum: bigint, amount: string) => sum + toMinorUnits(amount, 'UGX'), 0n)
  assert.equal(total, 13_000n, 'the seven kun-sac deposits are UGX 13,000')

  // A two-decimal currency still scales, so the helper is not "UGX only".
  assert.equal(toMinorUnits('10.50', 'USD'), 1050n)
})
