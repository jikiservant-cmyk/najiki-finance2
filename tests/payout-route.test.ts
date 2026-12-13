/**
 * POST /api/payouts — the partner-facing contract.
 *
 * These drive the real `payout-handler.ts` through its real dependencies
 * (rate limiting, API-key auth, schema validation, tenant resolution, the debit,
 * `payouts.ts`, the provider adapter) with only the database, the socket and the
 * partner webhook replaced. What is being asserted is the *contract a partner
 * integrates against*:
 *
 *   • a withdrawal debits the wallet and is idempotent per application;
 *   • an insufficient balance is a 409 and touches nothing;
 *   • a rejection refunds the debit and says so;
 *   • an ambiguous outcome returns 200 with `ambiguous: true` and does NOT
 *     release the money — the one response a partner must not retry;
 *   • a withdrawal never resolves its tenant by guessing.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createFakeDb, type Row } from './helpers/fake-db.ts'
import { loadTsModule, srcPath } from './helpers/ts-load.ts'

// `payout-handler.ts` imports the deposit handler for its CORS policy, and that
// module imports the whole deposit stack. Nothing here exercises CORS, so it is
// stubbed to keep this test focused on the disbursement path.
const CORSMODULE = srcPath('lib/payment-intent-handler.ts')

const APPLICATION = {
  id: 'app_sacco',
  code: 'sacco',
  name: 'SACCO App',
  baseUrl: 'https://sacco.najiki.app',
  webhookPath: '/api/webhooks/najiki',
  internalSecretRef: '',
  isActive: true,
  apiKey: 'sacco-test-api-key-0123456789',
  webhookSecretEncrypted: null,
}

const TENANTS = [
  { id: 'tenant_kla', code: 'kampala-branch', name: 'Kampala Branch', applicationId: 'app_sacco', isActive: true, defaultProviderId: null },
  { id: 'tenant_jinja', code: 'jinja-branch', name: 'Jinja Branch', applicationId: 'app_sacco', isActive: true, defaultProviderId: null },
]

const PROVIDER = { id: 'prov_livepay', code: 'livepay', name: 'LivePay', isActive: true }

function walletRow(overrides: Row = {}): Row {
  return {
    id: 'wallet_kla',
    tenantId: 'tenant_kla',
    appCode: 'sacco',
    currency: 'UGX',
    balanceMinor: 100000n,
    version: 2,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
}

function collectionEntry(overrides: Row = {}): Row {
  return {
    id: 'entry_in',
    walletId: 'wallet_kla',
    payoutIntentId: null,
    direction: 'credit',
    amountMinor: 100000n,
    currency: 'UGX',
    entryType: 'payment_in',
    idempotencyKey: 'pi_seed:payment_in',
    balanceAfterMinor: 100000n,
    createdAt: new Date(),
    ...overrides,
  }
}

type SendOutcome =
  | { kind: 'response'; value: any }
  | { kind: 'throw'; error: Error }

function loadHandler(
  seed: Record<string, Row[]> = {},
  options: {
    sendOutcome?: SendOutcome
    /** What `resolveTenantOrPlatformCredentials` reports for this tenant. */
    credentialSource?: 'tenant' | 'platform' | 'platform-env'
  } = {}
) {
  const db = createFakeDb({
    application: [APPLICATION],
    tenant: TENANTS,
    provider: [PROVIDER],
    payoutIntent: [],
    payoutTransaction: [],
    payoutNotification: [],
    payoutRejection: [],
    walletAccount: [walletRow()],
    ledgerEntry: [collectionEntry()],
    ...seed,
  })

  const calls = { sends: 0, notificationSends: 0, rejections: [] as any[] }

  const handler = loadTsModule<any>('src/lib/payout-handler.ts', {
    [CORSMODULE]: {
      paymentCorsHeaders: () => new Response(null, { status: 204 }),
    },
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
    [srcPath('lib/application-auth.ts')]: {
      findApplicationByApiKey: async (key: string) =>
        key === APPLICATION.apiKey ? { application: APPLICATION } : null,
      webhookSecretFromRow: () => 'njk_whsec_test',
      fallbackSigningSecretsFromRow: () => [],
    },
    [srcPath('lib/tenant-credentials.ts')]: {
      resolveTenantOrPlatformCredentials: async () => ({
        source: options.credentialSource ?? 'tenant',
        credentials: {},
      }),
    },
    // The recorder is loaded for real in `payout-rejections.test.ts`. Here it is
    // replaced with a spy so a route test can assert *which* refusal was
    // written without depending on the fake DB understanding Decimal columns.
    [srcPath('lib/payout-rejections.ts')]: {
      recordPayoutRejection: async (input: any) => {
        calls.rejections.push(input)
        return true
      },
      redactRejectionPhone: (raw: string) => raw,
    },
    [srcPath('lib/rate-limit.ts')]: {
      checkRateLimit: async () => ({ ok: true }),
      clientIdentifier: () => '127.0.0.1',
      tenantScopedKey: (key: string, tenant?: string | null) => `test_${tenant ?? 'app'}_${key.length}`,
    },
    [srcPath('lib/providers/index.ts')]: {
      getPaymentProvider: () => ({
        async sendPayout() {
          calls.sends += 1
          const outcome = options.sendOutcome
          if (outcome?.kind === 'throw') throw outcome.error
          return (
            (outcome?.kind === 'response' ? outcome.value : null) ?? {
              success: true,
              status: 'processing',
              providerPayoutId: 'LP_PAYOUT_1',
            }
          )
        },
      }),
      getPayoutProviders: () => ['livepay'],
      isPayoutCapable: (code: string) => code === 'livepay',
      providerDisplayName: (code: string) => (code === 'livepay' ? 'LivePay' : code),
    },
    [srcPath('lib/safe-fetch.ts')]: {
      safeFetch: async () => {
        calls.notificationSends += 1
        return new Response('{"ok":true}', { status: 200 })
      },
      validateSafeUrl: async (url: string) => new URL(url),
    },
  })

  return { handler, db, calls }
}

function payoutRequest(body: Record<string, unknown>, apiKey = APPLICATION.apiKey) {
  return new Request('https://gateway.najiki.app/api/payouts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
  })
}

const validBody = {
  applicationCode: 'sacco',
  tenantCode: 'kampala-branch',
  amount: 20000,
  currency: 'UGX',
  phoneNumber: '0772123456',
  idempotencyKey: 'idem-route-0001',
  externalEntityId: 'member_42',
}

// ── Happy path ──────────────────────────────────────────────────────────────

test('route: a withdrawal debits the wallet, calls the provider once and returns its state', async () => {
  const { handler, db, calls } = loadHandler()

  const res = await handler.handleCreatePayout(payoutRequest(validBody))
  const json = await res.json()

  assert.equal(res.status, 200)
  assert.equal(json.status, 'processing')
  assert.equal(json.ambiguous, false)
  assert.equal(json.providerPayoutId, 'LP_PAYOUT_1')
  assert.equal(json.tenantCode, 'kampala-branch')
  assert.equal(json.fundingStatus, 'backed')

  assert.equal(calls.sends, 1)
  assert.equal(db.rows.walletAccount[0].balanceMinor, 80000n)

  const payout = db.rows.payoutIntent[0]
  assert.equal(payout.status, 'processing')
  assert.equal(Number(payout.amount), 20000)
  assert.equal(payout.phoneNumber, '256772123456', 'the destination must be stored normalised')
  assert.equal(payout.tenantId, 'tenant_kla')

  const debit = db.rows.ledgerEntry.find((row) => row.entryType === 'payout')!
  assert.equal(debit.amountMinor, 20000n)
  assert.equal(debit.direction, 'debit')
})

test('route: the same idempotency key returns the SAME payout and never sends twice', async () => {
  const { handler, db, calls } = loadHandler()

  const first = await (await handler.handleCreatePayout(payoutRequest(validBody))).json()
  const second = await (await handler.handleCreatePayout(payoutRequest(validBody))).json()

  assert.equal(second.payoutId, first.payoutId)
  assert.equal(second.reference, first.reference)
  assert.equal(second.duplicate, true)
  assert.equal(calls.sends, 1, 'a retried request must never send money twice')
  assert.equal(db.rows.payoutIntent.length, 1)
})

test('route: snake_case field names are accepted, like the deposit endpoint', async () => {
  const { handler, db } = loadHandler()

  const res = await handler.handleCreatePayout(
    payoutRequest({
      application_code: 'sacco',
      tenant_code: 'kampala-branch',
      amount: '20000',
      currency: 'UGX',
      phone_number: '0772 123 456',
      idempotency_key: 'idem-snake-0001',
    })
  )
  const json = await res.json()

  assert.equal(res.status, 200)
  assert.equal(json.status, 'processing')
  assert.equal(db.rows.payoutIntent[0].phoneNumber, '256772123456')
})

// ── Refusals that touch no money ─────────────────────────────────────────────

test('route: an insufficient balance is a 409, the wallet is untouched and nothing is sent', async () => {
  const { handler, db, calls } = loadHandler({
    walletAccount: [walletRow({ balanceMinor: 5000n })],
    ledgerEntry: [collectionEntry({ amountMinor: 5000n, balanceAfterMinor: 5000n })],
  })

  const res = await handler.handleCreatePayout(payoutRequest(validBody))
  const json = await res.json()

  assert.equal(res.status, 409)
  assert.equal(json.code, 'PAYOUT_INSUFFICIENT_FUNDS')
  assert.equal(json.availableBalance, 5000)
  assert.equal(calls.sends, 0, 'a refused withdrawal must never reach the provider')
  assert.equal(db.rows.walletAccount[0].balanceMinor, 5000n)
  assert.equal(db.rows.payoutIntent[0].status, 'failed', 'the attempt is recorded for support')
})

test('route: an unknown tenant is a 404 and no wallet is touched', async () => {
  const { handler, db, calls } = loadHandler()

  const res = await handler.handleCreatePayout(
    payoutRequest({ ...validBody, tenantCode: 'mbarara-branch' })
  )
  const json = await res.json()

  assert.equal(res.status, 404)
  assert.equal(json.code, 'PAYOUT_UNKNOWN_TENANT')
  assert.equal(calls.sends, 0)
  assert.equal(db.rows.walletAccount[0].balanceMinor, 100000n)
})

test('route: a payout without a tenantCode is refused before anything is created', async () => {
  // The schema makes `tenantCode` mandatory, and `resolvePayoutTenant` never
  // guesses on a multi-tenant application. Either way the request dies here —
  // a withdrawal spends one specific tenant's balance.
  const { handler, db, calls } = loadHandler()
  const body: Record<string, unknown> = { ...validBody }
  delete body.tenantCode

  const res = await handler.handleCreatePayout(payoutRequest(body))
  const json = await res.json()

  assert.equal(res.status, 400)
  assert.ok(
    json.details.some((detail: string) => detail.startsWith('tenantCode')),
    `expected a tenantCode validation detail, got ${JSON.stringify(json.details)}`
  )
  assert.equal(calls.sends, 0)
  assert.equal(db.rows.payoutIntent.length, 0, 'no payout row may exist for a refused request')
})

test('route: a foreign or malformed destination is refused before any debit', async () => {
  const { handler, db } = loadHandler()

  const foreign = await handler.handleCreatePayout(
    payoutRequest({ ...validBody, phoneNumber: '+254712345678' })
  )
  assert.equal(foreign.status, 400)
  assert.equal((await foreign.json()).code, 'PAYOUT_PHONE_NOT_UGANDAN')
  assert.equal(db.rows.walletAccount[0].balanceMinor, 100000n)
})

test('route: an amount below the floor is a 400 that names the minimum', async () => {
  const { handler, calls } = loadHandler()

  const res = await handler.handleCreatePayout(payoutRequest({ ...validBody, amount: 100 }))
  const json = await res.json()

  assert.equal(res.status, 400)
  assert.equal(json.code, 'PAYOUT_BELOW_MINIMUM')
  assert.equal(json.minimum, 500)
  assert.equal(calls.sends, 0)
})

test('route: a bad API key is a 401 and reveals nothing', async () => {
  const { handler, db } = loadHandler()

  const res = await handler.handleCreatePayout(payoutRequest(validBody, 'wrong-key'))
  assert.equal(res.status, 401)
  assert.equal(db.rows.payoutIntent.length, 0)
})

test('route: validation errors are JSON with field-level details, never HTML', async () => {
  const { handler } = loadHandler()

  const res = await handler.handleCreatePayout(payoutRequest({ applicationCode: 'sacco' }))
  const json = await res.json()

  assert.equal(res.status, 400)
  assert.equal(json.error, 'Validation failed')
  assert.ok(Array.isArray(json.details) && json.details.length > 0)
})

// ── Provider outcomes ───────────────────────────────────────────────────────

test('route: a provider rejection refunds the debit and returns 422 with debitReversed', async () => {
  const { handler, db } = loadHandler({}, {
    sendOutcome: {
      kind: 'response',
      value: { success: false, status: 'failed', ambiguous: false, failureReason: 'Recipient not registered' },
    },
  })

  const res = await handler.handleCreatePayout(payoutRequest(validBody))
  const json = await res.json()

  assert.equal(res.status, 422)
  assert.equal(json.code, 'PAYOUT_PROVIDER_REJECTED')
  assert.equal(json.debitReversed, true)
  assert.equal(db.rows.walletAccount[0].balanceMinor, 100000n, 'the wallet must be whole again')
  assert.equal(db.rows.payoutIntent[0].status, 'failed')
})

test('route: an ambiguous provider answer keeps the money and is flagged for the partner', async () => {
  // The partner gets a 200 saying "in flight, do not retry". Releasing the debit
  // here is how a member gets paid twice.
  const { handler, db } = loadHandler({}, {
    sendOutcome: {
      kind: 'throw',
      error: Object.assign(new Error('socket hang up'), { name: 'TimeoutError' }),
    },
  })

  const res = await handler.handleCreatePayout(payoutRequest(validBody))
  const json = await res.json()

  assert.equal(res.status, 200)
  assert.equal(json.ambiguous, true)
  assert.equal(json.status, 'processing')
  assert.equal(db.rows.walletAccount[0].balanceMinor, 80000n, 'the debit must stay while money is unaccounted for')
  assert.equal(db.rows.payoutIntent[0].ambiguous, true)
})

// ── Ledger modes ────────────────────────────────────────────────────────────

test('route: shadow mode pays a first withdrawal from an unknown wallet and marks it unbacked', async () => {
  const original = process.env.PAYOUT_LEDGER_MODE
  process.env.PAYOUT_LEDGER_MODE = 'shadow'
  try {
    const { handler, db } = loadHandler({ walletAccount: [], ledgerEntry: [] })

    const res = await handler.handleCreatePayout(
      payoutRequest({ ...validBody, tenantCode: 'jinja-branch' })
    )
    const json = await res.json()

    assert.equal(res.status, 200)
    assert.equal(json.fundingStatus, 'unbacked')

    const wallet = db.rows.walletAccount.find((row) => row.tenantId === 'tenant_jinja')!
    assert.equal(wallet.balanceMinor, -20000n)
    assert.match(String(db.rows.payoutIntent[0].metadata), /"fundingStatus":"unbacked"/)
  } finally {
    if (original === undefined) delete process.env.PAYOUT_LEDGER_MODE
    else process.env.PAYOUT_LEDGER_MODE = original
  }
})

test('route: the default (enforce) mode refuses a first withdrawal from an unknown wallet', async () => {
  const original = process.env.PAYOUT_LEDGER_MODE
  delete process.env.PAYOUT_LEDGER_MODE
  try {
    const { handler, calls } = loadHandler({ walletAccount: [], ledgerEntry: [] })

    const res = await handler.handleCreatePayout(
      payoutRequest({ ...validBody, tenantCode: 'jinja-branch' })
    )

    assert.equal(res.status, 409)
    assert.equal(calls.sends, 0)
  } finally {
    if (original !== undefined) process.env.PAYOUT_LEDGER_MODE = original
  }
})

// ── Cancel ──────────────────────────────────────────────────────────────────
//
// Cancelling is the one operation that gives money BACK, so it must be narrow:
// only before the provider has it, only once, and only for the owning app.

function cancelRequest(reference: string, apiKey = APPLICATION.apiKey) {
  return new Request(`https://gateway.najiki.app/api/payouts/${reference}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${apiKey}` },
  })
}

function cancellablePayout(overrides: Row = {}): Row {
  return {
    id: 'po_cancel',
    reference: 'SACCO-OUT-CANCEL',
    idempotencyKey: 'idem-cancel-0001',
    amount: 20000,
    currency: 'UGX',
    phoneNumber: '256772123456',
    status: 'pending',
    providerPayoutId: null,
    failureReason: null,
    ambiguous: false,
    applicationId: APPLICATION.id,
    tenantId: 'tenant_kla',
    providerId: PROVIDER.id,
    metadata: JSON.stringify({}),
    lastPolledAt: null,
    createdAt: new Date(),
    ...overrides,
  }
}

test('cancel: a pending withdrawal that never reached the provider is reversed exactly once', async () => {
  const { handler, db } = loadHandler({
    payoutIntent: [cancellablePayout()],
    ledgerEntry: [
      collectionEntry(),
      {
        id: 'entry_out',
        walletId: 'wallet_kla',
        payoutIntentId: 'po_cancel',
        direction: 'debit',
        amountMinor: 20000n,
        currency: 'UGX',
        entryType: 'payout',
        idempotencyKey: 'po_cancel:payout_out',
        balanceAfterMinor: 80000n,
        createdAt: new Date(),
      },
    ],
    walletAccount: [walletRow({ balanceMinor: 80000n })],
  })

  const res = await handler.handleCancelPayout(cancelRequest('SACCO-OUT-CANCEL'), 'SACCO-OUT-CANCEL')
  const json = await res.json()

  assert.equal(res.status, 200)
  assert.equal(json.cancelled, true)
  assert.equal(json.debitReversed, true)
  assert.equal(json.status, 'failed')

  assert.equal(db.rows.walletAccount[0].balanceMinor, 100000n, 'the held money must come back')
  assert.equal(db.rows.payoutIntent[0].status, 'failed')
})

test('cancel: cancelling twice credits the money back only once', async () => {
  const { handler, db } = loadHandler({
    payoutIntent: [cancellablePayout()],
    ledgerEntry: [
      collectionEntry(),
      {
        id: 'entry_out',
        walletId: 'wallet_kla',
        payoutIntentId: 'po_cancel',
        direction: 'debit',
        amountMinor: 20000n,
        currency: 'UGX',
        entryType: 'payout',
        idempotencyKey: 'po_cancel:payout_out',
        balanceAfterMinor: 80000n,
        createdAt: new Date(),
      },
    ],
    walletAccount: [walletRow({ balanceMinor: 80000n })],
  })

  const first = await handler.handleCancelPayout(cancelRequest('SACCO-OUT-CANCEL'), 'SACCO-OUT-CANCEL')
  assert.equal(first.status, 200)

  const second = await handler.handleCancelPayout(cancelRequest('SACCO-OUT-CANCEL'), 'SACCO-OUT-CANCEL')
  const secondJson = await second.json()

  assert.equal(second.status, 409, 'a finished withdrawal cannot be cancelled again')
  assert.equal(db.rows.walletAccount[0].balanceMinor, 100000n, 'no second credit')
  assert.equal(
    db.rows.ledgerEntry.filter((row) => row.entryType === 'reversal').length,
    1,
    'one reversal row, not two'
  )
})

test('cancel: a withdrawal already handed to the provider is refused', async () => {
  // Once LivePay has the request we cannot recall it by wishing; refunding here
  // would credit the tenant while the money also leaves, paying twice.
  const { handler, db } = loadHandler({
    payoutIntent: [cancellablePayout({ status: 'processing', providerPayoutId: 'LP_PAYOUT_1' })],
    ledgerEntry: [
      collectionEntry(),
      {
        id: 'entry_out',
        walletId: 'wallet_kla',
        payoutIntentId: 'po_cancel',
        direction: 'debit',
        amountMinor: 20000n,
        currency: 'UGX',
        entryType: 'payout',
        idempotencyKey: 'po_cancel:payout_out',
        balanceAfterMinor: 80000n,
        createdAt: new Date(),
      },
    ],
    walletAccount: [walletRow({ balanceMinor: 80000n })],
  })

  const res = await handler.handleCancelPayout(cancelRequest('SACCO-OUT-CANCEL'), 'SACCO-OUT-CANCEL')
  const json = await res.json()

  assert.equal(res.status, 409)
  assert.equal(json.providerPayoutId, 'LP_PAYOUT_1')
  assert.equal(db.rows.walletAccount[0].balanceMinor, 80000n, 'the balance must not move')
  assert.equal(db.rows.payoutIntent[0].status, 'processing')
})

test('cancel: a settled withdrawal cannot be cancelled', async () => {
  const { handler, db } = loadHandler({
    payoutIntent: [cancellablePayout({ status: 'success', providerPayoutId: 'LP_PAYOUT_1' })],
    walletAccount: [walletRow({ balanceMinor: 80000n })],
  })

  const res = await handler.handleCancelPayout(cancelRequest('SACCO-OUT-CANCEL'), 'SACCO-OUT-CANCEL')

  assert.equal(res.status, 409)
  assert.equal(db.rows.walletAccount[0].balanceMinor, 80000n)
})

test("cancel: another application's withdrawal is a 404, never a cancellation", async () => {
  const { handler, db } = loadHandler({
    payoutIntent: [cancellablePayout({ applicationId: 'app_other' })],
    walletAccount: [walletRow({ balanceMinor: 80000n })],
  })

  const res = await handler.handleCancelPayout(cancelRequest('SACCO-OUT-CANCEL'), 'SACCO-OUT-CANCEL')

  assert.equal(res.status, 404)
  assert.equal(db.rows.payoutIntent[0].status, 'pending', 'a foreign row must be untouched')
  assert.equal(db.rows.walletAccount[0].balanceMinor, 80000n)
})

test('cancel: an unauthenticated cancel is refused', async () => {
  const { handler, db } = loadHandler({ payoutIntent: [cancellablePayout()] })

  const res = await handler.handleCancelPayout(
    new Request('https://gateway.najiki.app/api/payouts/SACCO-OUT-CANCEL', { method: 'DELETE' }),
    'SACCO-OUT-CANCEL'
  )

  assert.equal(res.status, 401)
  assert.equal(db.rows.payoutIntent[0].status, 'pending')
})

// ── CORS preflight ──────────────────────────────────────────────────────────
//
// A browser-based partner cannot call an endpoint whose preflight does not
// advertise the method. This is invisible to a curl-based test suite, so it is
// pinned here: the status/cancel path serves GET and DELETE.

test('preflight: the status path advertises DELETE, so a browser can cancel', async () => {
  const route = loadTsModule<any>('src/app/api/payouts/[reference]/route.ts', {
    '@/lib/db': { db: createFakeDb({ payoutIntent: [] }) },
    '@/lib/payout-handler': {
      handleCancelPayout: async () => new Response(null, { status: 204 }),
    },
    '@/lib/payouts': { reconcileSinglePayoutById: async () => null },
    '@/lib/payout-policy': {
      isTerminalPayoutStatus: () => false,
      fundingStatusFromMetadata: () => 'backed',
    },
    '@/lib/application-auth': { findApplicationByApiKey: async () => null },
    '@/lib/rate-limit': { checkRateLimit: async () => ({ ok: true }), clientIdentifier: () => 'ip', tenantScopedKey: (key: string, tenant?: string | null) => `test_${tenant ?? 'app'}_${key.length}` },
  })

  const previous = process.env.NODE_ENV
  const response = route.OPTIONS(
    new Request('https://gateway.najiki.app/api/payouts/SACCO-OUT-1', {
      method: 'OPTIONS',
      headers: { origin: 'https://sacco.najiki.app' },
    })
  )
  process.env.NODE_ENV = previous

  const allowed = (response.headers.get('access-control-allow-methods') || '').toUpperCase()
  assert.ok(allowed.includes('GET'), 'status polling must be allowed')
  assert.ok(allowed.includes('DELETE'), 'cancel must be allowed')
  assert.ok(!allowed.includes('POST'), 'a collection method has no meaning at this path')
})

// ── Tenant money never leaves the platform account ──────────────────────────
//
// `resolveTenantOrPlatformCredentials` falls back to the platform LivePay env
// credentials when a tenant has none. That is a safe convenience for a
// *collection* (money only flows in, to a wallet identified by tenantCode) and
// never safe for a *payout*: the tenant's own account is the source of funds,
// so paying out of the platform account would quietly make the platform the
// tenant's lender.

test('isolation: a SACCO with no credentials of its own cannot withdraw from the platform account', async () => {
  const { handler, db, calls } = loadHandler({}, { credentialSource: 'platform' })

  const res = await handler.handleCreatePayout(payoutRequest(validBody))
  const json = await res.json()

  assert.equal(res.status, 409)
  assert.equal(json.code, 'PAYOUT_TENANT_CREDENTIALS_REQUIRED')
  assert.equal(json.credentialSource, 'platform')

  // The refusal must happen BEFORE the debit and BEFORE the provider call.
  assert.equal(calls.sends, 0, 'no money may be sent from the platform account')
  assert.equal(db.rows.payoutIntent.length, 0, 'no payout row may be created')
  assert.equal(db.rows.walletAccount[0].balanceMinor, 100000n, 'the wallet must not move')
  assert.equal(db.rows.ledgerEntry.length, 1, 'only the seeded collection entry exists')
})

test('isolation: platform-env credentials are refused for a SACCO payout too', async () => {
  const { handler, db, calls } = loadHandler({}, { credentialSource: 'platform-env' })

  const res = await handler.handleCreatePayout(payoutRequest(validBody))

  assert.equal(res.status, 409)
  assert.equal(calls.sends, 0)
  assert.equal(db.rows.walletAccount[0].balanceMinor, 100000n)
})

test('isolation: a tenant with its OWN credentials still pays out normally', async () => {
  const { handler, db, calls } = loadHandler({}, { credentialSource: 'tenant' })

  const res = await handler.handleCreatePayout(payoutRequest(validBody))

  assert.equal(res.status, 200)
  assert.equal(calls.sends, 1, 'a tenant-funded payout is allowed')
  assert.equal(db.rows.walletAccount[0].balanceMinor, 80000n)
})

// ── Refusals leave an audit trail ───────────────────────────────────────────
//
// Every refusal in `handleCreatePayout` returns BEFORE `payoutIntent.create`,
// which is correct (that table means "the wallet was debited") but used to mean
// the attempt vanished. A partner could call this endpoint for days and the
// database held no record of it — which is how a real SACCO integration was
// debugged by reading source for two days.
//
// These tests pin the new contract: a refusal writes `payout_rejections` with
// the reason, and it still writes NOTHING to the money tables.

test('audit: a platform-credential refusal is recorded with its reason', async () => {
  const { handler, db, calls } = loadHandler({}, { credentialSource: 'platform' })

  const res = await handler.handleCreatePayout(payoutRequest(validBody))
  assert.equal(res.status, 409)

  assert.equal(calls.rejections.length, 1, 'the refused attempt must be recorded')
  const recorded = calls.rejections[0]
  assert.equal(recorded.code, 'PAYOUT_TENANT_CREDENTIALS_REQUIRED')
  assert.equal(recorded.reason, 'PLATFORM_CREDENTIALS_REFUSED')
  assert.equal(recorded.httpStatus, 409)
  assert.equal(recorded.credentialSource, 'platform')
  assert.equal(recorded.tenantCode, 'kampala-branch')
  assert.equal(recorded.tenantId, 'tenant_kla')
  assert.equal(Number(recorded.amount), 20000)
  assert.equal(recorded.idempotencyKey, 'idem-route-0001')

  // And still nothing committed.
  assert.equal(db.rows.payoutIntent.length, 0)
  assert.equal(db.rows.walletAccount[0].balanceMinor, 100000n)
})

test('audit: an amount below the floor is recorded before any intent exists', async () => {
  const { handler, db, calls } = loadHandler()

  // The floor is 500 UGX (50000 minor units). This is the shape a SACCO with a
  // near-empty wallet hits: refused at bounds, never reaching the create.
  const res = await handler.handleCreatePayout(
    payoutRequest({ ...validBody, amount: 100, idempotencyKey: 'idem-below-min' })
  )
  const json = await res.json()

  assert.equal(res.status, 400)
  assert.equal(json.code, 'PAYOUT_BELOW_MINIMUM')

  assert.equal(calls.rejections.length, 1)
  assert.equal(calls.rejections[0].reason, 'BELOW_MINIMUM')
  assert.equal(calls.rejections[0].code, 'PAYOUT_BELOW_MINIMUM')
  assert.equal(calls.rejections[0].httpStatus, 400)
  assert.equal(Number(calls.rejections[0].amount), 100)

  assert.equal(db.rows.payoutIntent.length, 0, 'no money row for a below-floor request')
  assert.equal(calls.sends, 0)
})

test('audit: an unknown tenantCode is recorded even though no tenant row exists', async () => {
  const { handler, db, calls } = loadHandler()

  const res = await handler.handleCreatePayout(
    payoutRequest({ ...validBody, tenantCode: 'does-not-exist', idempotencyKey: 'idem-bad-tenant' })
  )

  assert.equal(res.status, 404)
  assert.equal(calls.rejections.length, 1)
  assert.equal(calls.rejections[0].reason, 'UNKNOWN_TENANT')
  assert.equal(calls.rejections[0].code, 'PAYOUT_UNKNOWN_TENANT')
  assert.equal(calls.rejections[0].httpStatus, 404)
  // The bogus code is preserved verbatim — it is the evidence.
  assert.equal(calls.rejections[0].tenantCode, 'does-not-exist')
  assert.equal(calls.rejections[0].tenantId ?? null, null, 'no tenant row resolved')

  assert.equal(db.rows.payoutIntent.length, 0)
})

test('audit: a SUCCESSFUL payout records no rejection', async () => {
  const { handler, db, calls } = loadHandler()

  const res = await handler.handleCreatePayout(payoutRequest(validBody))
  assert.equal(res.status, 200)

  assert.equal(calls.rejections.length, 0, 'the happy path must never touch the audit table')
  assert.equal(db.rows.payoutIntent.length, 1)
})

test('audit: a failing recorder never changes the caller response', async () => {
  // The recorder is best-effort by design: an audit write must not be able to
  // turn a correct refusal into a 500. Simulate the table being unavailable.
  const db = createFakeDb({
    application: [APPLICATION],
    tenant: TENANTS,
    provider: [PROVIDER],
    payoutIntent: [],
    payoutTransaction: [],
    payoutNotification: [],
    walletAccount: [walletRow()],
    ledgerEntry: [collectionEntry()],
  })

  const handler = loadTsModule<any>('src/lib/payout-handler.ts', {
    [CORSMODULE]: { paymentCorsHeaders: () => new Response(null, { status: 204 }) },
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
    [srcPath('lib/application-auth.ts')]: {
      findApplicationByApiKey: async (key: string) =>
        key === APPLICATION.apiKey ? { application: APPLICATION } : null,
      webhookSecretFromRow: () => 'njk_whsec_test',
      fallbackSigningSecretsFromRow: () => [],
    },
    [srcPath('lib/tenant-credentials.ts')]: {
      resolveTenantOrPlatformCredentials: async () => ({ source: 'tenant', credentials: {} }),
    },
    [srcPath('lib/rate-limit.ts')]: {
      checkRateLimit: async () => ({ ok: true }),
      clientIdentifier: () => '127.0.0.1',
      tenantScopedKey: (key: string, tenant?: string | null) => `test_${tenant ?? 'app'}_${key.length}`,
    },
    [srcPath('lib/providers/index.ts')]: {
      getPaymentProvider: () => ({ async sendPayout() { return { success: true, status: 'processing', providerPayoutId: 'LP_X' } } }),
      getPayoutProviders: () => ['livepay'],
      isPayoutCapable: (code: string) => code === 'livepay',
      providerDisplayName: (code: string) => (code === 'livepay' ? 'LivePay' : code),
    },
    [srcPath('lib/safe-fetch.ts')]: {
      safeFetch: async () => new Response('{"ok":true}', { status: 200 }),
      validateSafeUrl: async (url: string) => new URL(url),
    },
    [srcPath('lib/payout-rejections.ts')]: {
      // The recorder swallows its own failures; this mimics the same contract.
      recordPayoutRejection: async () => false,
      redactRejectionPhone: (raw: string) => raw,
    },
  })

  const res = await handler.handleCreatePayout(
    payoutRequest({ ...validBody, amount: 100, idempotencyKey: 'idem-recorder-down' })
  )

  assert.equal(res.status, 400, 'the refusal the caller sees is unchanged')
  const json = await res.json()
  assert.equal(json.code, 'PAYOUT_BELOW_MINIMUM')
})
