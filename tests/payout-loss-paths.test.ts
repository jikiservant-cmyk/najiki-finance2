/**
 * Adversarial tests: the ways this payout code loses real money.
 *
 * Each test below was written by attacking the implementation, not by describing
 * it. They are the specific sequences that take money out of a wallet (or refuse
 * to put it back) when two events land in the wrong order.
 *
 *   • a failure callback for a payout that already SUCCEEDED must not refund it;
 *   • a cancellation racing an in-flight send must not refund money that may
 *     already be on its way;
 *   • a reversal must be exactly the debited amount — a negative or mismatched
 *     figure must never touch the wallet;
 *   • a provider that throws during reconciliation must not stall the sweep.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createFakeDb, type Row } from './helpers/fake-db.ts'
import { loadTsModule, srcPath } from './helpers/ts-load.ts'

const APPLICATION = {
  id: 'app_sacco',
  code: 'sacco',
  name: 'SACCO',
  baseUrl: 'https://sacco.test',
  webhookPath: '/api/webhooks/najiki',
  internalSecretRef: '',
  apiKey: 'sacco-key-0123456789',
  webhookSecretEncrypted: null,
  isActive: true,
}
const TENANT = { id: 'tenant_1', code: 'kampala', name: 'Kampala', applicationId: 'app_sacco', isActive: true }
const PROVIDER = { id: 'prov_livepay', code: 'livepay', name: 'LivePay', isActive: true }

function wallet(balanceMinor: bigint): Row {
  return {
    id: 'wallet_1',
    tenantId: TENANT.id,
    appCode: 'sacco',
    currency: 'UGX',
    balanceMinor,
    version: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
  }
}

function payout(overrides: Row = {}): Row {
  return {
    id: 'po_1',
    reference: 'SACCO-OUT-1',
    idempotencyKey: 'idem-1',
    amount: 20000,
    currency: 'UGX',
    phoneNumber: '256772123456',
    status: 'processing',
    providerPayoutId: 'LP_1',
    failureReason: null,
    ambiguous: false,
    applicationId: APPLICATION.id,
    tenantId: TENANT.id,
    providerId: PROVIDER.id,
    metadata: '{}',
    lastPolledAt: null,
    createdAt: new Date(),
    application: APPLICATION,
    tenant: TENANT,
    provider: PROVIDER,
    ...overrides,
  }
}

function debitEntry(overrides: Row = {}): Row {
  return {
    id: 'le_out',
    walletId: 'wallet_1',
    payoutIntentId: 'po_1',
    direction: 'debit',
    amountMinor: 20000n,
    currency: 'UGX',
    entryType: 'payout',
    idempotencyKey: 'po_1:payout_out',
    balanceAfterMinor: 80000n,
    createdAt: new Date(),
    ...overrides,
  }
}

function seed(overrides: Record<string, Row[]> = {}): Record<string, Row[]> {
  return {
    application: [APPLICATION],
    tenant: [TENANT],
    provider: [PROVIDER],
    payoutIntent: [payout()],
    payoutTransaction: [],
    payoutNotification: [],
    walletAccount: [wallet(80000n)],
    ledgerEntry: [debitEntry()],
    ...overrides,
  }
}

function loadPayouts(
  options: { seed?: Record<string, Row[]>; pollThrow?: Error; poll?: (ref: string) => any } = {}
) {
  const db = createFakeDb(options.seed ?? seed())
  const pollCalls: string[] = []

  const payouts = loadTsModule<any>('src/lib/payouts.ts', {
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
    [srcPath('lib/tenant-credentials.ts')]: {
      resolveTenantOrPlatformCredentials: async () => ({ source: 'tenant', credentials: {} }),
    },
    [srcPath('lib/providers/index.ts')]: {
      getPaymentProvider: () => ({
        async sendPayout() {
          throw new Error('a settlement must never send money')
        },
        async checkPayoutStatus(reference: string) {
          pollCalls.push(reference)
          if (options.pollThrow) throw options.pollThrow
          return options.poll?.(reference) ?? { success: true, status: 'processing' }
        },
      }),
      getPayoutProviders: () => ['livepay'],
      isPayoutCapable: () => true,
      providerDisplayName: () => 'LivePay',
    },
    [srcPath('lib/safe-fetch.ts')]: {
      safeFetch: async () => new Response('{"ok":true}', { status: 200 }),
      validateSafeUrl: async (url: string) => new URL(url),
    },
    [srcPath('lib/application-auth.ts')]: {
      webhookSecretFromRow: () => 'njk_whsec_test_secret_value',
      fallbackSigningSecretsFromRow: () => [],
    },
  })

  return { payouts, db, pollCalls }
}

// ── 1. A failure after a success must not refund ────────────────────────────

test('loss: a failure callback for an already-SUCCEEDED payout does not refund the wallet', async () => {
  // The sequence: provider pays the member → success settles → a stale or
  // mis-routed "failed" arrives. Refunding here means the tenant keeps the money
  // AND the member received it.
  const { payouts, db } = loadPayouts({
    seed: seed({ payoutIntent: [payout({ status: 'success' })] }),
  })

  const result = await payouts.settlePayoutFailure({
    payoutIntentId: 'po_1',
    reason: 'Provider reported the withdrawal failed',
    providerStatus: 'failed',
  })

  assert.equal(result.intentStatus, 'success', 'a successful payout must stay successful')
  assert.equal(result.reversed, false, 'the debit must NOT be given back')
  assert.equal(db.rows.walletAccount[0].balanceMinor, 80000n, 'the wallet must not be credited')
  assert.equal(
    db.rows.ledgerEntry.filter((row) => row.entryType === 'reversal').length,
    0,
    'no reversal entry may be written'
  )

  const disputed = db.rows.payoutTransaction.find((row) => row.status === 'disputed')
  assert.ok(disputed, 'the conflict must be recorded for an operator')
  assert.match(String(disputed!.note), /FAILURE_AFTER_SUCCESS/)
})

test('loss: repeating that failure callback does not pile up duplicate disputes', async () => {
  const { payouts, db } = loadPayouts({
    seed: seed({ payoutIntent: [payout({ status: 'success' })] }),
  })

  await payouts.settlePayoutFailure({ payoutIntentId: 'po_1', reason: 'failed' })
  await payouts.settlePayoutFailure({ payoutIntentId: 'po_1', reason: 'failed' })

  assert.equal(
    db.rows.payoutTransaction.filter((row) => row.status === 'disputed').length,
    1,
    'one dispute row, not one per callback'
  )
  assert.equal(db.rows.walletAccount[0].balanceMinor, 80000n)
})

test('loss: a genuine failure on a non-settled payout still reverses once', async () => {
  // The fix must not disable the normal path.
  const { payouts, db } = loadPayouts()

  const result = await payouts.settlePayoutFailure({ payoutIntentId: 'po_1', reason: 'wallet blocked' })

  assert.equal(result.intentStatus, 'failed')
  assert.equal(result.reversed, true)
  assert.equal(db.rows.walletAccount[0].balanceMinor, 100000n)
})

// ── 2. Reversal amount integrity ────────────────────────────────────────────

test('loss: a reversal of a negative amount never touches the wallet', async () => {
  // A negative amount would be a negative increment — a second debit.
  const { payouts, db } = loadPayouts()

  const result = await payouts.reversePayoutDebit({
    payoutIntentId: 'po_1',
    currency: 'UGX',
    amountMinor: -20000n,
    reason: 'malformed',
  })

  assert.equal(result.credited, false)
  assert.equal(db.rows.walletAccount[0].balanceMinor, 80000n, 'the wallet must be untouched')
  assert.equal(db.rows.ledgerEntry.filter((row) => row.entryType === 'reversal').length, 0)
})

test('loss: a reversal for a different amount than was debited is refused', async () => {
  const { payouts, db } = loadPayouts()

  const result = await payouts.reversePayoutDebit({
    payoutIntentId: 'po_1',
    currency: 'UGX',
    amountMinor: 500000n, // far more than the 20000 actually debited
    reason: 'mismatch',
  })

  assert.equal(result.credited, false)
  assert.equal(db.rows.walletAccount[0].balanceMinor, 80000n, 'no windfall to the tenant')
})

test('loss: a zero-amount reversal is a no-op, not a zero ledger row', async () => {
  const { payouts, db } = loadPayouts()

  const result = await payouts.reversePayoutDebit({
    payoutIntentId: 'po_1',
    currency: 'UGX',
    amountMinor: 0n,
    reason: 'zero',
  })

  assert.equal(result.credited, false)
  assert.equal(db.rows.ledgerEntry.filter((row) => row.entryType === 'reversal').length, 0)
})

// ── 3. Reconciliation must survive a throwing provider ──────────────────────

test('loss: a provider that throws while being polled does not abort the sweep', async () => {
  const { payouts, db, pollCalls } = loadPayouts({
    seed: seed({
      payoutIntent: [
        payout({ id: 'po_1', reference: 'SACCO-OUT-1' }),
        payout({ id: 'po_2', reference: 'SACCO-OUT-2', providerPayoutId: 'LP_2' }),
      ],
      ledgerEntry: [
        debitEntry(),
        debitEntry({ id: 'le_out2', payoutIntentId: 'po_2', idempotencyKey: 'po_2:payout_out' }),
      ],
    }),
    poll: (reference) => {
      if (reference === 'SACCO-OUT-1') throw new Error('socket hang up')
      return { success: true, status: 'Success', amount: 20000, currency: 'UGX', providerPaymentId: 'LP_2' }
    },
  })

  const result = await payouts.reconcileProcessingPayouts({ minAgeMs: 0, minPollIntervalMs: 0 })

  // The first payout must not stop the second from being reconciled.
  assert.equal(pollCalls.length, 2, 'both payouts are still polled')
  const settled = db.rows.payoutIntent.find((row: Row) => row.id === 'po_2')
  assert.equal(settled!.status, 'success', 'the healthy payout still settles')
  const stuck = db.rows.payoutIntent.find((row: Row) => row.id === 'po_1')
  assert.equal(stuck!.status, 'processing', 'the throwing one is left untouched, not failed')
})

test('loss: a throwing poll does not fail (and therefore refund) the payout', async () => {
  const { payouts, db } = loadPayouts({ pollThrow: new Error('ETIMEDOUT') })

  await payouts.reconcileProcessingPayouts({ minAgeMs: 0, minPollIntervalMs: 0 })

  assert.equal(db.rows.payoutIntent[0].status, 'processing')
  assert.equal(db.rows.walletAccount[0].balanceMinor, 80000n, 'no refund on an unknown outcome')
})

// ── 4. Cancel must not refund a send that is already on its way ─────────────

test('loss: cancelling a payout whose send already claimed it is refused, not refunded', async () => {
  const CORSMODULE = srcPath('lib/payment-intent-handler.ts')

  const db = createFakeDb(
    seed({
      // `processing` with no provider id: the send has started but the row has
      // not been updated with the provider's id yet.
      payoutIntent: [payout({ status: 'processing', providerPayoutId: null })],
    })
  )

  const handler = loadTsModule<any>('src/lib/payout-handler.ts', {
    [CORSMODULE]: { paymentCorsHeaders: () => new Response(null, { status: 204 }) },
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
    [srcPath('lib/application-auth.ts')]: {
      findApplicationByApiKey: async () => ({ application: APPLICATION }),
      webhookSecretFromRow: () => 'njk_whsec_test_secret_value',
      fallbackSigningSecretsFromRow: () => [],
    },
    [srcPath('lib/tenant-credentials.ts')]: {
      resolveTenantOrPlatformCredentials: async () => ({ source: 'tenant', credentials: {} }),
    },
    [srcPath('lib/rate-limit.ts')]: { checkRateLimit: async () => ({ ok: true }), clientIdentifier: () => 'ip', tenantScopedKey: (key: string, tenant?: string | null) => `test_${tenant ?? 'app'}_${key.length}` },
    [srcPath('lib/providers/index.ts')]: {
      getPaymentProvider: () => ({ async sendPayout() { return { success: true, status: 'processing' } } }),
      getPayoutProviders: () => ['livepay'],
      isPayoutCapable: () => true,
      providerDisplayName: () => 'LivePay',
    },
    [srcPath('lib/safe-fetch.ts')]: {
      safeFetch: async () => new Response('{"ok":true}', { status: 200 }),
      validateSafeUrl: async (url: string) => new URL(url),
    },
  })

  const request = new Request('https://gateway.test/api/payouts/SACCO-OUT-1', {
    method: 'DELETE',
    headers: { Authorization: 'Bearer sacco-key-0123456789' },
  })

  const response = await handler.handleCancelPayout(request, 'SACCO-OUT-1')
  const json = await response.json()

  assert.equal(response.status, 409, 'a send in flight cannot be cancelled')
  assert.equal(json.code, 'PAYOUT_CANCEL_RACED_PROVIDER')
  assert.equal(db.rows.walletAccount[0].balanceMinor, 80000n, 'NO refund while the money may be moving')
  assert.equal(
    db.rows.ledgerEntry.filter((row) => row.entryType === 'reversal').length,
    0,
    'no reversal entry'
  )
  assert.equal(db.rows.payoutIntent[0].status, 'processing', 'the row is left to reconcile')
})

test('loss: cancelling a payout still pending with no provider id does refund', async () => {
  const CORSMODULE = srcPath('lib/payment-intent-handler.ts')
  const db = createFakeDb(seed({ payoutIntent: [payout({ status: 'pending', providerPayoutId: null })] }))

  const handler = loadTsModule<any>('src/lib/payout-handler.ts', {
    [CORSMODULE]: { paymentCorsHeaders: () => new Response(null, { status: 204 }) },
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
    [srcPath('lib/application-auth.ts')]: {
      findApplicationByApiKey: async () => ({ application: APPLICATION }),
      webhookSecretFromRow: () => 'njk_whsec_test_secret_value',
      fallbackSigningSecretsFromRow: () => [],
    },
    [srcPath('lib/tenant-credentials.ts')]: {
      resolveTenantOrPlatformCredentials: async () => ({ source: 'tenant', credentials: {} }),
    },
    [srcPath('lib/rate-limit.ts')]: { checkRateLimit: async () => ({ ok: true }), clientIdentifier: () => 'ip', tenantScopedKey: (key: string, tenant?: string | null) => `test_${tenant ?? 'app'}_${key.length}` },
    [srcPath('lib/providers/index.ts')]: {
      getPaymentProvider: () => ({}),
      getPayoutProviders: () => ['livepay'],
      isPayoutCapable: () => true,
      providerDisplayName: () => 'LivePay',
    },
    [srcPath('lib/safe-fetch.ts')]: {
      safeFetch: async () => new Response('{"ok":true}', { status: 200 }),
      validateSafeUrl: async (url: string) => new URL(url),
    },
  })

  const request = new Request('https://gateway.test/api/payouts/SACCO-OUT-1', {
    method: 'DELETE',
    headers: { Authorization: 'Bearer sacco-key-0123456789' },
  })

  const response = await handler.handleCancelPayout(request, 'SACCO-OUT-1')
  const json = await response.json()

  assert.equal(response.status, 200)
  assert.equal(json.cancelled, true)
  assert.equal(db.rows.walletAccount[0].balanceMinor, 100000n, 'the held money comes back')
})

// ── 5. A spent idempotency key must never become a second send ──────────────

function loadCreateHandler(db: any) {
  const CORSMODULE = srcPath('lib/payment-intent-handler.ts')
  let sends = 0

  const handler = loadTsModule<any>('src/lib/payout-handler.ts', {
    [CORSMODULE]: { paymentCorsHeaders: () => new Response(null, { status: 204 }) },
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
    [srcPath('lib/application-auth.ts')]: {
      findApplicationByApiKey: async () => ({ application: APPLICATION }),
      webhookSecretFromRow: () => 'njk_whsec_test_secret_value',
      fallbackSigningSecretsFromRow: () => [],
    },
    [srcPath('lib/tenant-credentials.ts')]: {
      resolveTenantOrPlatformCredentials: async () => ({ source: 'tenant', credentials: {} }),
    },
    [srcPath('lib/rate-limit.ts')]: { checkRateLimit: async () => ({ ok: true }), clientIdentifier: () => 'ip', tenantScopedKey: (key: string, tenant?: string | null) => `test_${tenant ?? 'app'}_${key.length}` },
    [srcPath('lib/providers/index.ts')]: {
      getPaymentProvider: () => ({
        async sendPayout() {
          sends += 1
          return { success: true, status: 'processing', providerPayoutId: `LP_${sends}` }
        },
      }),
      getPayoutProviders: () => ['livepay'],
      isPayoutCapable: () => true,
      providerDisplayName: () => 'LivePay',
    },
    [srcPath('lib/safe-fetch.ts')]: {
      safeFetch: async () => new Response('{"ok":true}', { status: 200 }),
      validateSafeUrl: async (url: string) => new URL(url),
    },
  })

  return { handler, sends: () => sends }
}

function createRequest(body: Record<string, unknown> = {}) {
  return new Request('https://gateway.test/api/payouts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sacco-key-0123456789' },
    body: JSON.stringify({
      applicationCode: 'sacco',
      tenantCode: 'kampala',
      amount: 20000,
      currency: 'UGX',
      phoneNumber: '0772123456',
      idempotencyKey: 'idem-replay-1',
      ...body,
    }),
  })
}

test('loss: replaying the key of an AMBIGUOUS payout is refused, not silently repeated', async () => {
  const db = createFakeDb(
    seed({
      payoutIntent: [
        payout({
          status: 'processing',
          ambiguous: true,
          providerPayoutId: null,
          idempotencyKey: 'idem-replay-1',
        }),
      ],
    })
  )
  const { handler, sends } = loadCreateHandler(db)

  const response = await handler.handleCreatePayout(createRequest())
  const json = await response.json()

  assert.equal(response.status, 409)
  assert.equal(json.code, 'PAYOUT_IDEMPOTENCY_AMBIGUOUS')
  assert.equal(sends(), 0, 'money may have moved once already — never send again')
  assert.equal(db.rows.payoutIntent.length, 1, 'no second payout row')
  assert.equal(db.rows.walletAccount[0].balanceMinor, 80000n, 'no second debit')
})

test('loss: replaying the key of a FAILED payout is reported as spent, not as a success', async () => {
  const db = createFakeDb(
    seed({
      payoutIntent: [
        payout({ status: 'failed', failureReason: 'wallet blocked', idempotencyKey: 'idem-replay-1' }),
      ],
    })
  )
  const { handler, sends } = loadCreateHandler(db)

  const response = await handler.handleCreatePayout(createRequest())
  const json = await response.json()

  assert.equal(response.status, 409)
  assert.equal(json.code, 'PAYOUT_IDEMPOTENCY_SPENT')
  assert.equal(sends(), 0, 'a spent key must not send')
  assert.equal(json.reference, 'SACCO-OUT-1', 'but the original is still reported')
})

test('loss: replaying a SUCCESSFUL payout still returns the original (no second send)', async () => {
  const db = createFakeDb(
    seed({ payoutIntent: [payout({ status: 'success', idempotencyKey: 'idem-replay-1' })] })
  )
  const { handler, sends } = loadCreateHandler(db)

  const response = await handler.handleCreatePayout(createRequest())
  const json = await response.json()

  assert.equal(response.status, 200)
  assert.equal(json.duplicate, true)
  assert.equal(json.status, 'success')
  assert.equal(sends(), 0)
})

test('loss: a fresh key on a healthy wallet sends exactly once', async () => {
  const db = createFakeDb(seed({ payoutIntent: [] }))
  const { handler, sends } = loadCreateHandler(db)

  const response = await handler.handleCreatePayout(createRequest())
  const json = await response.json()

  assert.equal(response.status, 200)
  assert.equal(sends(), 1)
  // The seeded wallet starts at 80,000 (the 20,000 debit is already recorded),
  // so a fresh 20,000 withdrawal leaves 60,000 — exactly one debit.
  assert.equal(db.rows.walletAccount[0].balanceMinor, 60000n, 'debited once')
})
