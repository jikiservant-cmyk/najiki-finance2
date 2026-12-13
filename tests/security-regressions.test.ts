import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import Module from 'node:module'
import ts from 'typescript'
import { loadTsModule } from './helpers/ts-load.ts'
// Loaded through the shared helper (not a bare ESM import) because
// payment-security now imports ./provider-amount: the raw
// `node --experimental-strip-types` resolver does not add extensions to nested
// relative imports, while the helper transpiles and resolves them.
const { isConfirmedTerminalStatus, parseTenantProviderCredentials } = loadTsModule<{
  isConfirmedTerminalStatus: (result: any, expected?: any) => boolean
  parseTenantProviderCredentials: (raw: unknown) => any
}>('src/lib/payment-security.ts')
import { isAllowedSuperAdminEmail } from '../src/lib/admin-allowlist.ts'
import { allowInsecureDevAuth } from '../src/lib/dev-auth.ts'
import { readTextWithLimit, PayloadTooLargeError } from '../src/lib/request-body.ts'
import { createFakeDb } from './helpers/fake-db.ts'
import { srcPath } from './helpers/ts-load.ts'

// Load the real adapter with only its phone-formatting import stubbed. No HTTP
// server, provider credentials, database, or network access are required.
function livePayClass() {
  const file = path.resolve('src/lib/providers/livepay.ts')
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText
  const loaded = new Module(file)
  loaded.filename = file
  loaded.paths = Module._nodeModulePaths(path.dirname(file))
  const originalRequire = loaded.require.bind(loaded)
  loaded.require = (name: string) => name === '@/lib/phone'
    ? { normalizePhone: (phone: string) => phone }
    : originalRequire(name)
  loaded._compile(code, file)
  return loaded.exports.LivePayProvider
}

const completeTenant = {
  apiKey: 'tenant-api', accountNo: 'tenant-account',
  webhookSecret: 'tenant-webhook-secret-123',
}

test('only an explicitly successful provider response can settle a payment', () => {
  assert.equal(isConfirmedTerminalStatus({ success: false, status: 'failed' }), false)
  assert.equal(isConfirmedTerminalStatus({ success: false, status: 'success' }), false)
  assert.equal(isConfirmedTerminalStatus({ success: true, status: 'processing' }), false)
  assert.equal(isConfirmedTerminalStatus({ success: true, status: 'failed' }), true)
  assert.equal(isConfirmedTerminalStatus({ success: true, status: 'success' }), true)
  const expected = { amount: 100, currency: 'UGX', providerPaymentId: 'provider-1' }
  assert.equal(isConfirmedTerminalStatus({ success: true, status: 'success', amount: 99, currency: 'UGX' }, expected), false)
  assert.equal(isConfirmedTerminalStatus({ success: true, status: 'success', amount: 100, currency: 'USD' }, expected), false)
  assert.equal(isConfirmedTerminalStatus({ success: true, status: 'success', amount: 100, providerPaymentId: 'other' }, expected), false)
  assert.equal(isConfirmedTerminalStatus({ success: true, status: 'success', amount: 100, currency: 'UGX' }, expected), true)
})

test('tenant credentials are complete or rejected, including legacy field names', () => {
  assert.equal(parseTenantProviderCredentials({ _encrypted: 'ciphertext' }), null)
  assert.equal(parseTenantProviderCredentials({ apiKey: 'key' }), null)
  assert.equal(parseTenantProviderCredentials({ ...completeTenant, webhookSecret: '' }), null)
  assert.equal(parseTenantProviderCredentials({ ...completeTenant, accountNo: ' ' }), null)
  assert.deepEqual(parseTenantProviderCredentials(completeTenant), {
    ...completeTenant, baseUrl: 'https://livepay.me',
  })
  assert.deepEqual(parseTenantProviderCredentials({
    api_key: 'legacy-key', account_number: 'legacy-account', webhook_secret: 'legacy-secret-12345',
  }), {
    apiKey: 'legacy-key', accountNo: 'legacy-account',
    webhookSecret: 'legacy-secret-12345', baseUrl: 'https://livepay.me',
  })
})

test('LivePay refuses incomplete tenant credentials rather than mixing platform fields', () => {
  const LivePayProvider = livePayClass()
  assert.throws(() => new LivePayProvider({ apiKey: 'tenant-key', accountNo: 'tenant-account' }),
    /Incomplete tenant LivePay credentials/)
  const client = new LivePayProvider(completeTenant)
  assert.equal(client.apiKey, 'tenant-api')
  assert.equal(client.webhookSecret, completeTenant.webhookSecret)
})

test('a provider 503 cannot produce a terminal failure', async () => {
  const LivePayProvider = livePayClass()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ success: false, message: 'temporary outage' }), {
    status: 503, headers: { 'content-type': 'application/json' },
  })
  try {
    const provider = new LivePayProvider(completeTenant)
    const result = await provider.checkPaymentStatus('FAKE-REFERENCE')
    assert.equal(result.success, false)
    assert.equal(result.status, 'pending')
    assert.equal(isConfirmedTerminalStatus(result), false)
    const initiation = await provider.initiatePayment({
      reference: 'FAKE-REFERENCE', amount: 1, currency: 'UGX', phoneNumber: '256700000000',
    })
    assert.equal(initiation.status, 'processing')
    globalThis.fetch = async () => new Response(JSON.stringify({
      success: true, status: 'success', amount: 1, currency: 'UGX', internal_reference: 'provider-1',
    }), { status: 200, headers: { 'content-type': 'application/json' } })
    const later = await provider.checkPaymentStatus('FAKE-REFERENCE', 'UGX', 'provider-1')
    assert.equal(isConfirmedTerminalStatus(later, {
      amount: 1, currency: 'UGX', providerPaymentId: 'provider-1',
    }), true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('super-admin allowlist removal is enforced even if a stored role remains', () => {
  assert.equal(isAllowedSuperAdminEmail(' Former@Example.com ', 'new@example.com'), false)
  assert.equal(isAllowedSuperAdminEmail('FORMER@example.com', 'new@example.com, former@example.com'), true)
  assert.equal(isAllowedSuperAdminEmail('former@example.com', ''), false)
})

test('development auth bypass requires an explicit opt-in and cannot run in production', () => {
  assert.equal(allowInsecureDevAuth('development', undefined), false)
  assert.equal(allowInsecureDevAuth('development', 'true'), true)
  assert.equal(allowInsecureDevAuth('production', 'true'), false)
  assert.equal(allowInsecureDevAuth('test', 'true'), false)
})

test('production rate limiter enforces in-memory sliding window when Redis is missing, and fails closed with ENFORCE_REDIS_RATELIMIT=true', async () => {
  const file = path.resolve('src/lib/rate-limit.ts')
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText
  const loaded = new Module(file)
  loaded.filename = file
  loaded.paths = Module._nodeModulePaths(path.dirname(file))
  const originalRequire = loaded.require.bind(loaded)
  loaded.require = (name: string) => name === './client-ip'
    ? { resolveClientIp: () => '' }
    : originalRequire(name)
  loaded._compile(code, file)
  const previous = {
    nodeEnv: process.env.NODE_ENV,
    url: process.env.UPSTASH_REDIS_REST_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN,
    enforce: process.env.ENFORCE_REDIS_RATELIMIT,
  }
  try {
    process.env.NODE_ENV = 'production'
    delete process.env.UPSTASH_REDIS_REST_URL
    delete process.env.UPSTASH_REDIS_REST_TOKEN
    delete process.env.ENFORCE_REDIS_RATELIMIT
    loaded.exports.resetMemoryRateLimits()

    // Default: enforces sliding-window rate limit in memory instead of 503-blocking payments
    const first = await loaded.exports.checkRateLimit('local-test', 'anonymous', { tokens: 2, window: '1 m' })
    const second = await loaded.exports.checkRateLimit('local-test', 'anonymous', { tokens: 2, window: '1 m' })
    const third = await loaded.exports.checkRateLimit('local-test', 'anonymous', { tokens: 2, window: '1 m' })
    assert.deepEqual(first, { ok: true })
    assert.deepEqual(second, { ok: true })
    assert.equal(third.ok, false)
    assert.equal(third.status, 429)
    assert.equal(third.message, 'Too many requests')

    // Explicit strict mode: fails closed with 503 when distributed Redis is mandatory
    process.env.ENFORCE_REDIS_RATELIMIT = 'true'
    const strictDecision = await loaded.exports.checkRateLimit('local-test', 'anonymous', { tokens: 10, window: '1 m' })
    assert.deepEqual(strictDecision, { ok: false, status: 503, message: 'Service temporarily unavailable' })
  } finally {
    for (const [key, value] of [
      ['NODE_ENV', previous.nodeEnv],
      ['UPSTASH_REDIS_REST_URL', previous.url],
      ['UPSTASH_REDIS_REST_TOKEN', previous.token],
      ['ENFORCE_REDIS_RATELIMIT', previous.enforce],
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('streaming callback body cap rejects chunked requests without Content-Length', async () => {
  const request = new Request('http://localhost/callback', { method: 'POST', body: new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(20)); controller.close() },
  }), duplex: 'half' } as RequestInit)
  await assert.rejects(readTextWithLimit(request, 16), PayloadTooLargeError)
})

// ── Body caps on the money routes ──────────────────────────────────────────
//
// The webhook routes have always bounded their bodies; the routes that CREATE
// money did not. `request.json()` buffers the entire payload before any
// validation runs, so a caller with a valid key could force a large allocation
// on the one endpoint class that must not fall over. These drive the real
// handlers through the same fake-DB harnesses the contract tests use, and
// assert on the response the caller would actually receive.

// The same stub set `payout-route.test.ts` uses: the real handler and the real
// schema, with only the database, the socket and the partner webhook replaced.
function loadPayoutHarness() {
  const db = createFakeDb({
    application: [
      {
        id: 'app_sacco', code: 'sacco', name: 'SACCO App',
        baseUrl: 'https://sacco.najiki.app', webhookPath: '/api/webhooks/najiki',
        internalSecretRef: '', isActive: true,
        apiKey: 'sacco-test-api-key-0123456789', webhookSecretEncrypted: null,
      },
    ],
    tenant: [
      { id: 'tenant_kla', code: 'kampala-branch', name: 'Kampala Branch', applicationId: 'app_sacco', isActive: true, defaultProviderId: null },
    ],
    provider: [{ id: 'prov_livepay', code: 'livepay', name: 'LivePay', isActive: true }],
    payoutIntent: [],
    payoutTransaction: [],
    payoutNotification: [],
    payoutRejection: [],
    walletAccount: [{
      id: 'wallet_kla', tenantId: 'tenant_kla', appCode: 'sacco',
      currency: 'UGX', balanceMinor: 100000n, version: 2,
      createdAt: new Date(), updatedAt: new Date(),
    }],
    ledgerEntry: [{
      id: 'entry_in', walletId: 'wallet_kla', payoutIntentId: null,
      direction: 'credit', amountMinor: 100000n, currency: 'UGX',
      entryType: 'payment_in', idempotencyKey: 'pi_seed:payment_in',
      balanceAfterMinor: 100000n, createdAt: new Date(),
    }],
  })

  const calls = { sends: 0 }

  const handler = loadTsModule<any>('src/lib/payout-handler.ts', {
    [srcPath('lib/payment-intent-handler.ts')]: {
      paymentCorsHeaders: () => new Response(null, { status: 204 }),
    },
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
    [srcPath('lib/application-auth.ts')]: {
      findApplicationByApiKey: async (key: string) =>
        key === 'sacco-test-api-key-0123456789'
          ? { application: db.rows.application[0] }
          : null,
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
      tenantScopedKey: (key: string, tenant?: string | null) => `test_${tenant ?? 'app'}_${key.length}`,
    },
    [srcPath('lib/providers/index.ts')]: {
      getPaymentProvider: () => ({
        async sendPayout() {
          calls.sends += 1
          return { success: true, status: 'processing', providerPayoutId: 'LP_PAYOUT_1' }
        },
      }),
      getPayoutProviders: () => ['livepay'],
      isPayoutCapable: (code: string) => code === 'livepay',
      providerDisplayName: (code: string) => (code === 'livepay' ? 'LivePay' : code),
    },
    [srcPath('lib/safe-fetch.ts')]: {
      safeFetch: async () => new Response('{"ok":true}', { status: 200 }),
      validateSafeUrl: async (url: string) => new URL(url),
    },
  })

  return { handler, db, calls }
}

test('a payout body over the cap is refused with 413 and never reaches the provider', async () => {
  const { handler, calls, db } = loadPayoutHarness()

  // A body that is valid JSON and schema-shaped, but far larger than any
  // legitimate payout — the `metadata` field has no size bound of its own.
  const oversized = {
    applicationCode: 'sacco',
    tenantCode: 'kampala-branch',
    amount: 20000,
    currency: 'UGX',
    phoneNumber: '0772123456',
    idempotencyKey: 'idem-oversized-0001',
    metadata: { padding: 'x'.repeat(200_000) },
  }

  const response = await handler.handleCreatePayout(
    new Request('https://gateway.najiki.app/api/payouts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sacco-test-api-key-0123456789' },
      body: JSON.stringify(oversized),
    })
  )

  assert.equal(response.status, 413, 'an oversized payout body must be refused before validation')
  assert.equal(calls.sends, 0, 'no provider call may happen for a refused body')
  assert.equal(db.rows.payoutIntent.length, 0, 'no payout row may be written for a refused body')
})

test('a payout body within the cap still behaves exactly as before', async () => {
  const { handler, calls } = loadPayoutHarness()

  const response = await handler.handleCreatePayout(
    new Request('https://gateway.najiki.app/api/payouts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sacco-test-api-key-0123456789' },
      body: JSON.stringify({
        applicationCode: 'sacco',
        tenantCode: 'kampala-branch',
        amount: 20000,
        currency: 'UGX',
        phoneNumber: '0772123456',
        idempotencyKey: 'idem-normal-0001',
        metadata: { member: 'member_42' },
      }),
    })
  )

  assert.equal(response.status, 200, 'a normal payout must be unaffected by the cap')
  assert.equal(calls.sends, 1)
})

// ── The same cap on the deposit route ──────────────────────────────────────
//
// `payment-intent-handler` is the single implementation behind BOTH
// `/api/payments` and the legacy `/api/payments/intent` alias, so proving it here
// covers both endpoints.

// Minimal deposit harness. The 413 is asserted from the response, so everything
// downstream of the body read (payments, tenant resolution, credentials) only
// needs to exist for the module to load — no DB behaviour is exercised.
function loadDepositHarness() {
  const db = createFakeDb({ application: [], tenant: [], provider: [] })

  const handler = loadTsModule<any>('src/lib/payment-intent-handler.ts', {
    '@/lib/db': { db },
    [srcPath('lib/db.ts')]: { db },
    [srcPath('lib/rate-limit.ts')]: {
      checkRateLimit: async () => ({ ok: true }),
      clientIdentifier: () => '127.0.0.1',
      tenantScopedKey: (key: string, tenant?: string | null) => `test_${tenant ?? 'app'}_${key.length}`,
    },
    [srcPath('lib/application-auth.ts')]: {
      findApplicationByApiKey: async () => null,
      webhookSecretFromRow: () => 'njk_whsec_test',
      fallbackSigningSecretsFromRow: () => [],
    },
    [srcPath('lib/payments.ts')]: { processPayment: async () => ({}) },
    [srcPath('lib/tenant-credentials.ts')]: {
      resolveTenantOrPlatformCredentials: async () => ({ source: 'tenant', credentials: {} }),
    },
    [srcPath('lib/tenant-resolution.ts')]: { resolveTenantForApplication: async () => null },
  })

  return { handler, db }
}

test('a deposit body over the cap is refused with 413 before any validation runs', async () => {
  const { handler } = loadDepositHarness()

  const oversized = {
    applicationCode: 'sacco',
    tenantCode: 'kampala-branch',
    amount: 5000,
    currency: 'UGX',
    phoneNumber: '0772123456',
    externalEntityId: 'member_42',
    metadata: { padding: 'x'.repeat(100_000) },
  }

  const response = await handler.handleCreatePaymentIntent(
    new Request('https://gateway.najiki.app/api/payments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sacco-test-api-key-0123456789' },
      body: JSON.stringify(oversized),
    })
  )

  assert.equal(response.status, 413, 'an oversized deposit body must be refused')
})

test('a deposit body over the cap is refused even when chunked with no Content-Length', async () => {
  const { handler } = loadDepositHarness()

  // A chunked body omits content-length, so a `content-length` check alone would
  // let it through. The cap has to be applied during the read.
  const chunk = new TextEncoder().encode(JSON.stringify({ padding: 'x'.repeat(40_000) }))
  const response = await handler.handleCreatePaymentIntent(
    new Request('https://gateway.najiki.app/api/payments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sacco-test-api-key-0123456789' },
      body: new ReadableStream({
        start(controller) { controller.enqueue(chunk); controller.close() },
      }),
      duplex: 'half',
    } as RequestInit)
  )

  assert.equal(response.status, 413, 'a chunked oversized body must be refused too')
})
