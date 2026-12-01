/**
 * Payout policy and request guards.
 *
 * The decisions that run before any money moves:
 *
 *   • how a provider's status string maps to ours (a misread "pending" as
 *     "success" is money nobody is watching for),
 *   • whether a wallet may be debited (and the shadow-mode migration window),
 *   • which destination numbers are acceptable at all,
 *   • which tenant's wallet is being spent,
 *   • the schema a partner's request must satisfy.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  classifyPayoutProviderStatus,
  decidePayoutBalance,
  DEFAULT_PAYOUT_MAX_MINOR,
  DEFAULT_PAYOUT_MIN_MINOR,
  fundingStatusFromMetadata,
  isTerminalPayoutStatus,
  resolvePayoutLedgerMode,
  resolvePayoutMaxMinor,
  resolvePayoutMinMinor,
} from '../src/lib/payout-policy.ts'
import {
  checkPayoutPhone,
  payoutReferenceIsDistinct,
  resolvePayoutTenant,
} from '../src/lib/payout-security.ts'
import { loadTsModule } from './helpers/ts-load.ts'

// `schemas.ts` imports `./money`, and the type-stripped runner resolves ESM
// specifiers literally — it cannot follow an extensionless import. Loading it
// through the CommonJS transpile shim (the same one the route tests use) is
// enough: every one of its own imports is a real file.
const { CreatePayoutRequestSchema } = loadTsModule<{ CreatePayoutRequestSchema: any }>(
  'src/lib/schemas.ts'
)

const withEnv = (key: string, value: string | undefined, fn: () => void) => {
  const original = process.env[key]
  try {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
    fn()
  } finally {
    if (original === undefined) delete process.env[key]
    else process.env[key] = original
  }
}

// ── Provider status mapping ─────────────────────────────────────────────────

test('payout policy: provider statuses map to success/failed/processing and never guess', () => {
  for (const value of ['Success', 'SUCCESSFUL', 'completed', 'paid', 'approved', 'disbursed']) {
    assert.equal(classifyPayoutProviderStatus(value), 'success', `${value} must settle as success`)
  }
  for (const value of ['failed', 'Declined', 'cancelled', 'canceled', 'expired', 'rejected', 'reversed']) {
    assert.equal(classifyPayoutProviderStatus(value), 'failed', `${value} must settle as failed`)
  }

  // Everything else — including the empty string, undefined and provider
  // vocabulary we have never seen — is processing. A payout marked successful
  // on a guess is money we stopped watching; one marked failed on a guess is
  // money we cred back while it is already gone.
  for (const value of ['pending', 'processing', 'ongoing', 'in_progress', '', null, undefined, 'weird']) {
    assert.equal(classifyPayoutProviderStatus(value), 'processing')
  }
})

test('payout policy: only success and failed are terminal', () => {
  assert.equal(isTerminalPayoutStatus('success'), true)
  assert.equal(isTerminalPayoutStatus('FAILED'), true)
  assert.equal(isTerminalPayoutStatus('processing'), false)
  assert.equal(isTerminalPayoutStatus('pending'), false)
  assert.equal(isTerminalPayoutStatus(null), false)
})

// ── Ledger mode ─────────────────────────────────────────────────────────────

test('payout policy: PAYOUT_LEDGER_MODE defaults to enforce and refuses anything unparseable', () => {
  withEnv('PAYOUT_LEDGER_MODE', undefined, () => assert.equal(resolvePayoutLedgerMode(), 'enforce'))
  withEnv('PAYOUT_LEDGER_MODE', 'shadow', () => assert.equal(resolvePayoutLedgerMode(), 'shadow'))
  withEnv('PAYOUT_LEDGER_MODE', ' SHADOW ', () => assert.equal(resolvePayoutLedgerMode(), 'shadow'))
  // A typo must never silently disable overdraft protection.
  for (const typo of ['shaddow', 'off', 'disabled', 'true', '1']) {
    withEnv('PAYOUT_LEDGER_MODE', typo, () => assert.equal(resolvePayoutLedgerMode(), 'enforce'))
  }
})

// ── Amount bounds ───────────────────────────────────────────────────────────

test('payout policy: the amount floor and ceiling are configurable and sanitised', () => {
  assert.equal(DEFAULT_PAYOUT_MIN_MINOR, 500n)
  assert.equal(DEFAULT_PAYOUT_MAX_MINOR, 5_000_000n)

  withEnv('PAYOUT_MIN_AMOUNT_MINOR', '1000', () => assert.equal(resolvePayoutMinMinor(), 1000n))
  withEnv('PAYOUT_MIN_AMOUNT_MINOR', 'nonsense', () => assert.equal(resolvePayoutMinMinor(), DEFAULT_PAYOUT_MIN_MINOR))
  withEnv('PAYOUT_MIN_AMOUNT_MINOR', '0', () => assert.equal(resolvePayoutMinMinor(), DEFAULT_PAYOUT_MIN_MINOR))
  withEnv('PAYOUT_MIN_AMOUNT_MINOR', '-5', () => assert.equal(resolvePayoutMinMinor(), DEFAULT_PAYOUT_MIN_MINOR))

  withEnv('PAYOUT_MAX_AMOUNT_MINOR', '9000000', () => assert.equal(resolvePayoutMaxMinor(), 9_000_000n))
  // A ceiling below the floor would reject every payout with a message about
  // the wrong bound, so it is treated as unset.
  withEnv('PAYOUT_MAX_AMOUNT_MINOR', '10', () => assert.equal(resolvePayoutMaxMinor(), DEFAULT_PAYOUT_MAX_MINOR))
})

// ── Balance decisions ───────────────────────────────────────────────────────

test('payout policy: a wallet with enough balance is allowed, and the decision says why', () => {
  const decision = decidePayoutBalance({ availableMinor: 100_000n, requestedMinor: 20_000n })
  assert.equal(decision.ok, true)
  assert.equal(decision.reason, 'OK')
  assert.match(decision.detail, /PAYOUT_BALANCE_OK/)
})

test('payout policy: insufficient funds reports the exact shortfall', () => {
  const decision = decidePayoutBalance({ availableMinor: 15_000n, requestedMinor: 20_000n })
  assert.equal(decision.ok, false)
  assert.equal(decision.reason, 'INSUFFICIENT_FUNDS')
  assert.equal(decision.shortfallMinor, 5_000n)
  assert.match(decision.detail, /shortfall_minor=5000/)
})

test('payout policy: amounts outside the floor/ceiling are refused with their own reason', () => {
  assert.equal(decidePayoutBalance({ availableMinor: 100_000n, requestedMinor: 0n }).reason, 'INVALID_AMOUNT')
  assert.equal(decidePayoutBalance({ availableMinor: 100_000n, requestedMinor: 100n }).reason, 'BELOW_MINIMUM')

  const tooBig = decidePayoutBalance({
    availableMinor: 100_000_000n,
    requestedMinor: 6_000_000n,
  })
  assert.equal(tooBig.ok, false)
  assert.equal(tooBig.reason, 'ABOVE_MAXIMUM')
})

test('payout policy: shadow mode only relaxes the decision for a wallet with no history', () => {
  // First payout, no ledger history: allowed and flagged.
  const first = decidePayoutBalance({
    availableMinor: 0n,
    requestedMinor: 20_000n,
    mode: 'shadow',
    hasLedgerHistory: false,
  })
  assert.equal(first.ok, true)
  assert.match(first.detail, /SHADOW_FIRST_PAYOUT/)

  // Same balance, but the wallet has collected before: refused.
  const known = decidePayoutBalance({
    availableMinor: 0n,
    requestedMinor: 20_000n,
    mode: 'shadow',
    hasLedgerHistory: true,
  })
  assert.equal(known.ok, false)
  assert.equal(known.reason, 'INSUFFICIENT_FUNDS')

  // Enforce mode ignores the concession entirely.
  const strict = decidePayoutBalance({
    availableMinor: 0n,
    requestedMinor: 20_000n,
    mode: 'enforce',
    hasLedgerHistory: false,
  })
  assert.equal(strict.ok, false)
})

test('payout policy: funding status is read from metadata and defaults to backed', () => {
  assert.equal(fundingStatusFromMetadata({ fundingStatus: 'unbacked' }), 'unbacked')
  assert.equal(fundingStatusFromMetadata({ fundingStatus: 'backed' }), 'backed')
  assert.equal(fundingStatusFromMetadata({}), 'backed')
  assert.equal(fundingStatusFromMetadata(null), 'backed')
})

// ── Destination numbers ─────────────────────────────────────────────────────

test('payout security: Ugandan numbers in every local format normalise to 2567XXXXXXXX', () => {
  for (const input of [
    '0772123456',
    '0772 123 456',
    '+256772123456',
    '00256772123456',
    '256772123456',
    '772123456',
    '(0772) 123-456',
  ]) {
    const result = checkPayoutPhone(input)
    assert.equal(result.ok, true, `${input} should be accepted`)
    assert.equal(result.normalized, '256772123456', `${input} should normalise to 256772123456`)
  }
})

test('payout security: a typo, a short number and a foreign number are refused, not guessed at', () => {
  assert.equal(checkPayoutPhone('').ok, false)
  assert.equal(checkPayoutPhone('0772-CALL-ME').reason, 'NOT_DIGITS')
  assert.equal(checkPayoutPhone('07721234').reason, 'TOO_SHORT')
  assert.equal(checkPayoutPhone('2568121234567').ok, false, 'a non-mobile prefix must be refused')
  assert.equal(checkPayoutPhone('+254712345678').reason, 'NOT_UGANDAN')
  assert.equal(checkPayoutPhone('1234567890123456').reason, 'TOO_LONG')
})

// ── Tenant selection ────────────────────────────────────────────────────────

test('payout security: the tenant is never guessed on a multi-tenant application', () => {
  const multi = resolvePayoutTenant({
    availableTenantCodes: ['kampala-branch', 'jinja-branch'],
    requiresTenant: true,
  })
  assert.equal(multi.ok, false)
  assert.equal(!multi.ok && multi.reason, 'TENANT_REQUIRED')

  // ...but a single tenant needs no code, which is the one case where guessing
  // cannot produce a wrong wallet.
  const single = resolvePayoutTenant({ availableTenantCodes: ['kampala-branch'], requiresTenant: true })
  assert.deepEqual(single, { ok: true, tenantCode: 'kampala-branch' })

  // An unknown code is a 404, not a fallback to "some tenant".
  const unknown = resolvePayoutTenant({
    requestedTenantCode: 'mbarara-branch',
    availableTenantCodes: ['kampala-branch'],
    requiresTenant: true,
  })
  assert.equal(!unknown.ok && unknown.reason, 'UNKNOWN_TENANT')

  // Case-insensitive match on a real code is fine.
  const cased = resolvePayoutTenant({
    requestedTenantCode: 'KAMPALA-Branch',
    availableTenantCodes: ['kampala-branch'],
    requiresTenant: true,
  })
  assert.deepEqual(cased, { ok: true, tenantCode: 'kampala-branch' })
})

test('payout security: a payout reference can never collide with a payment reference', () => {
  assert.equal(payoutReferenceIsDistinct('SACCO-OUT-1', 'SACCO-PAY-1'), true)
  assert.equal(payoutReferenceIsDistinct('SACCO-OUT-1', 'sacco-out-1'), false)
  assert.equal(payoutReferenceIsDistinct('SACCO-OUT-1', null), true)
})

// ── Request schema ──────────────────────────────────────────────────────────

const validRequest = {
  applicationCode: 'sacco',
  tenantCode: 'kampala-branch',
  amount: 20000,
  currency: 'UGX',
  phoneNumber: '0772123456',
  idempotencyKey: 'idem-payout-0001',
}

test('payout schema: a well-formed withdrawal parses, currency normalised', () => {
  const parsed = CreatePayoutRequestSchema.parse({ ...validRequest, currency: 'ugx' })
  assert.equal(parsed.currency, 'UGX')
  assert.equal(parsed.amount, 20000)
  assert.deepEqual(parsed.metadata, {})
})

test('payout schema: tenantCode, idempotencyKey and a positive amount are mandatory', () => {
  for (const key of ['tenantCode', 'idempotencyKey', 'amount', 'phoneNumber', 'applicationCode']) {
    const body: Record<string, unknown> = { ...validRequest }
    delete body[key]
    assert.throws(() => CreatePayoutRequestSchema.parse(body), undefined, `${key} must be required`)
  }

  assert.throws(() => CreatePayoutRequestSchema.parse({ ...validRequest, amount: 0 }))
  assert.throws(() => CreatePayoutRequestSchema.parse({ ...validRequest, amount: -500 }))
  assert.throws(() => CreatePayoutRequestSchema.parse({ ...validRequest, idempotencyKey: 'short' }))
})

test('payout schema: an out-of-range amount is a validation error, never a Postgres overflow', () => {
  assert.throws(() => CreatePayoutRequestSchema.parse({ ...validRequest, amount: 1_000_000_000_000 }))
})
