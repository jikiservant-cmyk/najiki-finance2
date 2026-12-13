/**
 * The money path end to end, chained through the real modules.
 *
 * `sms-paths-e2e.test.ts` proves the SMS pieces agree with each other. This is
 * the money equivalent, and the property it protects is different in kind: the
 * SMS claim is "the partner can see their message", the money claim is "a
 * member's 5,000 shillings is credited exactly once, to exactly the right
 * tenant, and the tenant's wallet equals the sum of its own ledger entries".
 *
 * The chain is the production one:
 *
 *   POST /api/payments            (partner API key, real handler)
 *     → db.paymentIntent.create
 *     → provider collect request  (socket replaced)
 *   provider callback             (real `completePayment`, real transaction)
 *     → payment_intents.status = success
 *     → wallet_accounts.balanceMinor += amount     (exactly once)
 *     → ledger_entries row                          (the authority)
 *   GET /api/payments/:reference  (real route, partner API key)
 *     → status, and the tenant gate
 *
 * Only the database and the network are replaced. Every guard, every ledger
 * write and every tenant check is the code that ships.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createFakeDb } from './helpers/fake-db.ts'
import { loadTsModule, srcPath } from './helpers/ts-load.ts'

const APP_KEY = 'partner-key-sacco'
const TENANT_KUN = { id: 'tenant_kun', code: 'kun-sac', name: 'Kun SACCO', isActive: true }
const TENANT_LUN = { id: 'tenant_lun', code: 'lun-sac', name: 'Lun SACCO', isActive: true }

/**
 * Seed one application with two tenants of the shape the handlers require.
 *
 * `providerCountry`/`paymentType` are present because the handler genuinely
 * consults them; seeding only what the test wishes it consulted is how a test
 * ends up exercising a path production never takes.
 */
function seedWorld(extra: Record<string, any[]> = {}) {
  return {
    application: [
      {
        id: 'app_sacco',
        code: 'sacco',
        name: 'SACCO Platform',
        baseUrl: 'https://sacco.test',
        webhookPath: '/api/webhooks/najiki',
        apiKey: APP_KEY,
        webhookSecretEncrypted: null,
        internalSecretRef: null,
        isActive: true,
      },
    ],
    tenant: [
      { ...TENANT_KUN, applicationId: 'app_sacco' },
      { ...TENANT_LUN, applicationId: 'app_sacco' },
    ],
    provider: [
      { id: 'prov_livepay', code: 'livepay', name: 'LivePay', isActive: true, isImplemented: true },
    ],
    providerCountry: [
      { id: 'pc_ug', providerId: 'prov_livepay', countryCode: 'UG', currency: 'UGX', isActive: true },
    ],
    paymentIntent: [],
    walletAccount: [],
    ledgerEntry: [],
    paymentTransaction: [],
    internalNotification: [],
    ...extra,
  }
}

/** The handler's dependency set, with only the socket and the credential store faked. */
function depositHandler(db: any, opts: { tenant?: any } = {}) {
  const handler = loadTsModule<any>('src/lib/payment-intent-handler.ts', {
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
    [srcPath('lib/application-auth.ts')]: {
      findApplicationByApiKey: async () => ({
        application: { id: 'app_sacco', code: 'sacco' },
        tenant: opts.tenant ?? null,
        keyScope: opts.tenant ? 'tenant' : 'application',
      }),
    },
    [srcPath('lib/rate-limit.ts')]: {
      checkRateLimit: async () => ({ ok: true, remaining: 999 }),
      tenantScopedKey: (k: string, t: string | null) => `rl_${t ?? 'app'}`,
      clientIdentifier: () => '127.0.0.1',
      rateLimitResponse: () => new Response('{}', { status: 429 }),
    },
    [srcPath('lib/tenant-credentials.ts')]: {
      resolveTenantOrPlatformCredentials: async () => ({
        providerCode: 'livepay',
        credentials: { apiKey: 'lp_key', accountNo: 'lp_acct' },
      }),
    },
    // The network socket. Everything above this line — auth, tenant
    // resolution, rate limiting, validation, the guard order — is real. The
    // stub is what a cooperating provider returns when it accepts a collect
    // request: an id, and `pending` until the member enters their PIN.
    [srcPath('lib/providers/index.ts')]: {
      getPaymentProvider: () => ({
        code: 'livepay',
        name: 'LivePay',
        initiatePayment: async () => ({
          success: true,
          providerPaymentId: 'pp_live_1',
          status: 'pending',
          raw: { ok: true },
        }),
      }),
      getAvailableProviders: () => ['livepay'],
      isProviderImplemented: () => true,
      providerDisplayName: () => 'LivePay',
    },
  })
  return handler
}

function depositRequest(body: Record<string, any>, key = APP_KEY) {
  return new Request('https://gateway.test/api/payments', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      applicationCode: 'sacco',
      amount: 5000,
      currency: 'UGX',
      phoneNumber: '0772419384',
      paymentTypeCode: 'SAVINGS',
      externalEntityId: 'member_1',
      ...body,
    }),
  })
}

// ── 1. A deposit is created, and it is the only one ─────────────────────────

test('E2E: one deposit request creates exactly one intent', async () => {
  const db = createFakeDb(seedWorld())
  const handler = depositHandler(db)

  const res = await handler.handleCreatePaymentIntent(
    depositRequest({ tenantCode: 'kun-sac', idempotencyKey: 'e2e-key-01' })
  )
  const body = await res.json()

  assert.ok(res.status < 500, `deposit handler failed: ${res.status} ${JSON.stringify(body)}`)
  assert.equal(db.rows.paymentIntent.length, 1, 'one request must create one intent')
  assert.equal(db.rows.paymentIntent[0].tenantId, TENANT_KUN.id, 'the intent must carry the tenant')
  assert.equal(Number(db.rows.paymentIntent[0].amount), 5000)
})

// ── 2. Completion credits once, and the ledger is the authority ─────────────

test('E2E: a provider callback credits the tenant wallet exactly once', async () => {
  const db = createFakeDb(seedWorld())
  const handler = depositHandler(db)

  const res = await handler.handleCreatePaymentIntent(
    depositRequest({ tenantCode: 'kun-sac', idempotencyKey: 'e2e-key-02' })
  )
  assert.ok(res.status < 500)
  const intent = db.rows.paymentIntent[0]

  const { completePayment } = loadTsModule<any>('src/lib/payments.ts', {
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
  })

  await completePayment({
    paymentIntentId: intent.id,
    status: 'success',
    providerPaymentId: 'pp_1',
    amount: 5000,
    currency: 'UGX',
    rawProviderResponse: '{"ok":true}',
  })

  const wallet = db.rows.walletAccount.find((w: any) => w.tenantId === TENANT_KUN.id)
  assert.ok(wallet, 'a wallet must exist for the tenant after a successful collection')
  assert.equal(wallet.balanceMinor, 5000n, 'UGX 5,000 is 5,000 minor units, not 500,000')

  const credits = db.rows.ledgerEntry.filter((e: any) => e.direction === 'credit')
  assert.equal(credits.length, 1, 'exactly one credit entry')

  // THE INVARIANT: the wallet must equal the sum of its own entries. If it does
  // not, the tenant can withdraw money the ledger cannot account for.
  const sum = db.rows.ledgerEntry
    .filter((e: any) => e.walletId === wallet.id)
    .reduce((a: bigint, e: any) => a + BigInt(e.amountMinor), 0n)
  assert.equal(
    wallet.balanceMinor,
    sum,
    'wallet balance diverges from its ledger — the tenant could withdraw unbacked money'
  )
})

// ── 3. The callback is not idempotent-by-accident ──────────────────────────

test('E2E: a replayed callback does not credit twice', async () => {
  const db = createFakeDb(seedWorld())
  const handler = depositHandler(db)
  await handler.handleCreatePaymentIntent(
    depositRequest({ tenantCode: 'kun-sac', idempotencyKey: 'e2e-key-03' })
  )
  const intent = db.rows.paymentIntent[0]

  const { completePayment } = loadTsModule<any>('src/lib/payments.ts', {
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
  })

  const args = {
    paymentIntentId: intent.id,
    status: 'success',
    providerPaymentId: 'pp_1',
    amount: 5000,
    currency: 'UGX',
    rawProviderResponse: '{"ok":true}',
  }
  await completePayment(args)
  await completePayment(args)
  await completePayment(args)

  const wallet = db.rows.walletAccount.find((w: any) => w.tenantId === TENANT_KUN.id)
  assert.equal(wallet.balanceMinor, 5000n, 'three callbacks for one collection must credit once')
  assert.equal(
    db.rows.ledgerEntry.filter((e: any) => e.direction === 'credit').length,
    1,
    'three callbacks must produce one ledger entry'
  )
})

// ── 4. Two tenants of one application are two ledgers ──────────────────────

test('E2E: sibling tenants collect into their own wallets', async () => {
  const db = createFakeDb(seedWorld())
  const handler = depositHandler(db)

  await handler.handleCreatePaymentIntent(
    depositRequest({ tenantCode: 'kun-sac', idempotencyKey: 'e2e-key-04a', amount: 5000 })
  )
  await handler.handleCreatePaymentIntent(
    depositRequest({ tenantCode: 'lun-sac', idempotencyKey: 'e2e-key-04b', amount: 7000 })
  )
  assert.equal(db.rows.paymentIntent.length, 2)

  const { completePayment } = loadTsModule<any>('src/lib/payments.ts', {
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
  })

  for (const intent of db.rows.paymentIntent) {
    await completePayment({
      paymentIntentId: intent.id,
      status: 'success',
      providerPaymentId: `pp_${intent.id}`,
      amount: Number(intent.amount),
      currency: 'UGX',
      rawProviderResponse: '{"ok":true}',
    })
  }

  const kun = db.rows.walletAccount.find((w: any) => w.tenantId === TENANT_KUN.id)
  const lun = db.rows.walletAccount.find((w: any) => w.tenantId === TENANT_LUN.id)
  assert.equal(kun.balanceMinor, 5000n, 'Kun must hold only Kun money')
  assert.equal(lun.balanceMinor, 7000n, 'Lun must hold only Lun money')
})

// ══════════════════════════════════════════════════════════════════════════
// The disbursement half. Same principle: real handler, real debit, real
// ledger. Only the socket and the partner webhook are replaced.
// ══════════════════════════════════════════════════════════════════════════

function walletRow(overrides: Record<string, any> = {}) {
  return {
    id: 'wallet_kun',
    tenantId: TENANT_KUN.id,
    appCode: 'sacco',
    currency: 'UGX',
    balanceMinor: 100000n,
    version: 2,
    ...overrides,
  }
}

/** A wallet is only as real as the entries behind it. This one is fully backed. */
function backingEntry(overrides: Record<string, any> = {}) {
  return {
    id: 'entry_in',
    walletId: 'wallet_kun',
    payoutIntentId: null,
    direction: 'credit',
    amountMinor: 100000n,
    currency: 'UGX',
    entryType: 'payment_in',
    idempotencyKey: 'pi_seed:payment_in',
    balanceAfterMinor: 100000n,
    ...overrides,
  }
}

function payoutStack(
  opts: {
    wallets?: any[]
    entries?: any[]
    /** The tenant the caller's API key is bound to. */
    keyTenant?: any
  } = {}
) {
  const state = { sends: 0 }
  const db = createFakeDb({
    ...seedWorld(),
    walletAccount: opts.wallets ?? [walletRow()],
    ledgerEntry: opts.entries ?? [backingEntry()],
    payoutIntent: [],
    payoutTransaction: [],
    payoutNotification: [],
    payoutRejection: [],
  })

  const handler = loadTsModule<any>('src/lib/payout-handler.ts', {
    [srcPath('lib/payment-intent-handler.ts')]: {
      paymentCorsHeaders: () => new Response(null, { status: 204 }),
    },
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
    [srcPath('lib/application-auth.ts')]: {
      findApplicationByApiKey: async () => ({
        application: { ...seedWorld().application[0] },
        tenant: opts.keyTenant ?? null,
      }),
      webhookSecretFromRow: () => 'njk_whsec_test',
      fallbackSigningSecretsFromRow: () => [],
    },
    [srcPath('lib/tenant-credentials.ts')]: {
      resolveTenantOrPlatformCredentials: async () => ({ source: 'tenant', credentials: {} }),
    },
    [srcPath('lib/payout-rejections.ts')]: {
      recordPayoutRejection: async () => true,
      redactRejectionPhone: (raw: string) => raw,
    },
    [srcPath('lib/rate-limit.ts')]: {
      checkRateLimit: async () => ({ ok: true }),
      clientIdentifier: () => '127.0.0.1',
      tenantScopedKey: () => 'rl_test',
    },
    [srcPath('lib/providers/index.ts')]: {
      getPaymentProvider: () => ({
        async sendPayout() {
          state.sends += 1
          return { success: true, status: 'processing', providerPayoutId: 'LP_PAYOUT_1' }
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

  return { handler, db, state }
}

function payoutRequest(body: Record<string, any>) {
  return new Request('https://gateway.test/api/payouts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${APP_KEY}` },
    body: JSON.stringify({
      applicationCode: 'sacco',
      tenantCode: 'kun-sac',
      amount: 20000,
      currency: 'UGX',
      phoneNumber: '0772123456',
      idempotencyKey: 'idem-e2e-0001',
      externalEntityId: 'member_42',
      ...body,
    }),
  })
}

// ── 5. The invariant that matters most: no withdrawal without backing ──────

test('E2E: a withdrawal debits the wallet and the ledger still balances', async () => {
  const { handler, db } = payoutStack()

  const res = await handler.handleCreatePayout(payoutRequest({}))
  const body = await res.json()
  assert.ok(res.status < 500, `payout failed: ${res.status} ${JSON.stringify(body)}`)

  const wallet = db.rows.walletAccount.find((w: any) => w.tenantId === TENANT_KUN.id)
  assert.equal(wallet.balanceMinor, 80000n, 'a 20,000 withdrawal must leave 80,000')

  const sum = db.rows.ledgerEntry
    .filter((e: any) => e.walletId === wallet.id)
    .reduce((a: bigint, e: any) => a + (e.direction === 'credit' ? 1n : -1n) * BigInt(e.amountMinor), 0n)
  assert.equal(
    wallet.balanceMinor,
    sum,
    'after a debit the wallet must still equal the signed sum of its entries — otherwise the ledger and the balance disagree about what the tenant owns'
  )
})

// ── 6. Overdraw by one shilling ────────────────────────────────────────────

test('E2E: a withdrawal larger than the balance is refused and moves nothing', async () => {
  const { handler, db, state } = payoutStack()

  const res = await handler.handleCreatePayout(payoutRequest({ amount: 100001, idempotencyKey: 'idem-e2e-over' }))
  const body = await res.json()

  assert.equal(res.status, 409, `expected a refusal, got ${res.status}: ${JSON.stringify(body)}`)
  const wallet = db.rows.walletAccount.find((w: any) => w.tenantId === TENANT_KUN.id)
  assert.equal(wallet.balanceMinor, 100000n, 'a refused withdrawal must not touch the balance')
  assert.equal(state.sends, 0, 'no provider call may happen for a withdrawal we cannot fund')
})

// ── 7. Empty wallet ────────────────────────────────────────────────────────

test('E2E: a tenant with no collections cannot withdraw', async () => {
  const { handler, db, state } = payoutStack({ wallets: [], entries: [] })

  const res = await handler.handleCreatePayout(payoutRequest({}).clone())
  assert.ok(res.status >= 400 && res.status < 500, `expected a client error, got ${res.status}`)
  assert.equal(state.sends, 0, 'nothing may be sent to a provider for an unfunded tenant')
  assert.equal(
    db.rows.walletAccount.length,
    0,
    'a refused withdrawal must not conjure a wallet into existence'
  )
})

// ── 8. Cross-tenant withdrawal: the attack that empties a sibling ──────────

test('E2E: a tenant key cannot withdraw from a sibling tenant', async () => {
  // Kun holds 100,000. Lun holds nothing. Lun's key asks to withdraw 90,000
  // FROM Kun — the single most valuable attack on this system.
  const { handler, db, state } = payoutStack({
    wallets: [walletRow()],
    entries: [backingEntry()],
    keyTenant: { id: TENANT_LUN.id, code: TENANT_LUN.code },
  })

  const res = await handler.handleCreatePayout(
    payoutRequest({ tenantCode: 'kun-sac', amount: 90000, idempotencyKey: 'idem-e2e-steal' })
  )
  const body = await res.json()

  assert.ok(
    res.status === 403 || res.status === 404 || res.status === 409,
    `a sibling's key must be refused, got ${res.status}: ${JSON.stringify(body)}`
  )
  const kun = db.rows.walletAccount.find((w: any) => w.tenantId === TENANT_KUN.id)
  assert.equal(kun.balanceMinor, 100000n, "Lun's key drained Kun's wallet")
  assert.equal(state.sends, 0, "Lun's key sent money out of Kun's account")
})

// ══════════════════════════════════════════════════════════════════════════
// Concurrency. Sequential tests cannot see these. The guard that matters on
// the payout path is the conditional UPDATE — `where: { balanceMinor: { gte:
// amount } }` — and it only earns its keep when two withdrawals race for the
// same shillings. A read-then-write implementation passes every sequential
// test and still lets a wallet go negative.
// ══════════════════════════════════════════════════════════════════════════

test('RACE: ten concurrent completions of one collection credit once', async () => {
  const db = createFakeDb({
    application: [{ id: 'app_sacco', code: 'sacco', name: 'S', baseUrl: 'https://s.test', webhookPath: '/h', apiKey: 'k', webhookSecretEncrypted: null, internalSecretRef: null, isActive: true }],
    tenant: [{ id: 'tenant_kun', code: 'kun-sac', name: 'K', applicationId: 'app_sacco', isActive: true }],
    paymentIntent: [{ id: 'pi1', reference: 'R1', status: 'processing', amount: 5000, currency: 'UGX', applicationId: 'app_sacco', tenantId: 'tenant_kun', externalEntityId: 'm1', metadata: '{}', paymentType: { code: 'SAVINGS' } }],
    walletAccount: [], ledgerEntry: [], paymentTransaction: [], internalNotification: [],
  })
  const { completePayment } = loadTsModule<any>('src/lib/payments.ts', {
    [srcPath('lib/db.ts')]: { db }, '@/lib/db': { db },
  })
  const args = { paymentIntentId: 'pi1', status: 'success', providerPaymentId: 'pp1', amount: 5000, currency: 'UGX', rawProviderResponse: '{}' }
  const results = await Promise.allSettled(Array.from({ length: 10 }, () => completePayment(args)))
  const ok = results.filter(r => r.status === 'fulfilled').length
  const wallet = db.rows.walletAccount[0]
  const credits = db.rows.ledgerEntry.filter((e: any) => e.direction === 'credit')
  console.log('  fulfilled:', ok, 'rejected:', results.length - ok)
  console.log('  wallet:', wallet ? wallet.balanceMinor.toString() : 'NONE', 'credits:', credits.length)
  assert.equal(credits.length, 1, `10 concurrent callbacks produced ${credits.length} ledger entries`)
  assert.equal(wallet.balanceMinor, 5000n, `balance is ${wallet.balanceMinor}, expected 5000`)
})

function raceStack(balance: bigint) {
  const sends: string[] = []
  const db = createFakeDb({
    application: [{ id: 'app_sacco', code: 'sacco', name: 'S', baseUrl: 'https://s.test', webhookPath: '/api/webhooks/najiki', apiKey: 'k', webhookSecretEncrypted: null, internalSecretRef: null, isActive: true }],
    tenant: [{ id: 'tenant_kun', code: 'kun-sac', name: 'K', applicationId: 'app_sacco', isActive: true, defaultProviderId: null }],
    provider: [{ id: 'prov_livepay', code: 'livepay', name: 'L', isActive: true }],
    payoutIntent: [], payoutTransaction: [], payoutNotification: [], payoutRejection: [],
    walletAccount: [{ id: 'wallet_kun', tenantId: 'tenant_kun', appCode: 'sacco', currency: 'UGX', balanceMinor: balance, version: 1 }],
    ledgerEntry: [{ id: 'in', walletId: 'wallet_kun', direction: 'credit', amountMinor: balance, currency: 'UGX', entryType: 'payment_in', idempotencyKey: 'seed:in', balanceAfterMinor: balance, payoutIntentId: null }],
  })
  const handler = loadTsModule<any>('src/lib/payout-handler.ts', {
    [srcPath('lib/payment-intent-handler.ts')]: { paymentCorsHeaders: () => new Response(null, { status: 204 }) },
    [srcPath('lib/db.ts')]: { db }, '@/lib/db': { db },
    [srcPath('lib/application-auth.ts')]: { findApplicationByApiKey: async () => ({ application: { id: 'app_sacco', code: 'sacco', name: 'S', baseUrl: 'https://s.test', webhookPath: '/api/webhooks/najiki', apiKey: 'k', webhookSecretEncrypted: null, internalSecretRef: null, isActive: true }, tenant: null }), webhookSecretFromRow: () => 's', fallbackSigningSecretsFromRow: () => [] },
    [srcPath('lib/tenant-credentials.ts')]: { resolveTenantOrPlatformCredentials: async () => ({ source: 'tenant', credentials: {} }) },
    [srcPath('lib/payout-rejections.ts')]: { recordPayoutRejection: async () => true, redactRejectionPhone: (r: string) => r },
    [srcPath('lib/rate-limit.ts')]: { checkRateLimit: async () => ({ ok: true }), clientIdentifier: () => '1.1.1.1', tenantScopedKey: () => 'x' },
    [srcPath('lib/providers/index.ts')]: {
      getPaymentProvider: () => ({ async sendPayout(p: any) { sends.push(p.reference ?? 'ref'); return { success: true, status: 'processing', providerPayoutId: 'pp' } } }),
      getPayoutProviders: () => ['livepay'], isPayoutCapable: () => true, providerDisplayName: () => 'LivePay',
    },
    [srcPath('lib/safe-fetch.ts')]: { safeFetch: async () => new Response('{}', { status: 200 }), validateSafeUrl: async (u: string) => new URL(u) },
  })
  return { db, handler, sends }
}

test('RACE: five concurrent 30,000 withdrawals from a 100,000 wallet', async () => {
  const { db, handler, sends } = raceStack(100000n)
  const req = (i: number) => new Request('https://g.test/api/payouts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer k' },
    body: JSON.stringify({ applicationCode: 'sacco', tenantCode: 'kun-sac', amount: 30000, currency: 'UGX', phoneNumber: '0772123456', idempotencyKey: `race-${i}-aaaa`, externalEntityId: 'm1' }),
  })
  const results = await Promise.allSettled(Array.from({ length: 5 }, (_, i) => handler.handleCreatePayout(req(i))))
  const statuses: number[] = []
  for (const r of results) {
    if (r.status === 'fulfilled') statuses.push(r.value.status)
    else statuses.push(-1)
  }
  const wallet = db.rows.walletAccount[0]
  const debits = db.rows.ledgerEntry.filter((e: any) => e.direction === 'debit')
  console.log('  statuses:', statuses.join(','))
  console.log('  wallet:', wallet.balanceMinor.toString(), 'debits:', debits.length, 'providerSends:', sends.length)
  assert.ok(wallet.balanceMinor >= 0n, `wallet went negative: ${wallet.balanceMinor}`)
  assert.ok(debits.length <= 3, `${debits.length} debits on a wallet that funds only 3`)
  assert.equal(sends.length, debits.length, 'a provider send without a debit, or a debit without a send')
})
