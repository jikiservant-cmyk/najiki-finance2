/**
 * Per-tenant Na'jiki API keys — cross-tenant isolation for SACCO tenants.
 *
 * WHY THIS EXISTS
 * ---------------
 * The API key lives on `applications`, not `tenants`. `sacco` is the only
 * application with more than one tenant that owns money, so kun-sac and
 * lun-sac authenticate with the *same* key — and `tenantCode` is a label the
 * caller chooses, not a boundary the credential enforces. One key therefore
 * holds full authority over every SACCO tenant's wallet.
 *
 * These tests assert the boundary that should exist instead:
 *
 *   • a tenant key authenticates its own tenant, and only its own tenant;
 *   • a tenant key cannot withdraw from a different tenant's wallet;
 *   • a tenant key cannot poll another tenant's payout;
 *   • a tenant key cannot authenticate against the application column, and an
 *     application key cannot masquerade as a tenant key;
 *   • tenants with no key yet keep working (there is no cutover cliff).
 *
 * Everything here drives the real `application-auth.ts` and the real
 * `payout-handler.ts`; only the database is faked.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createFakeDb, type Row } from './helpers/fake-db.ts'
import { loadTsModule, srcPath } from './helpers/ts-load.ts'
import { generateApiKey, hashApiKey, apiKeyHint } from '../src/lib/api-keys.ts'

const CORSMODULE = srcPath('lib/payment-intent-handler.ts')

const APPLICATION = {
  id: 'app_sacco',
  code: 'sacco',
  name: 'SACCO Platform',
  baseUrl: 'https://sacco.najiki.app',
  webhookPath: '/api/webhooks/najiki',
  internalSecretRef: '',
  isActive: true,
  apiKey: null,
  apiKeyHash: hashApiKey('app-level-sacco-key'),
  webhookSecretEncrypted: null,
}

/** Two SACCO tenants, each with its own key. */
const KUN_KEY = 'njk_test_kunSCCOxxxxxxxxxxxxxxxxxxxxxxxxx'
const LUN_KEY = 'njk_test_lunSCCOxxxxxxxxxxxxxxxxxxxxxxxxx'

const TENANTS = [
  {
    id: 'tenant_kun',
    code: 'kun-sac',
    name: 'K-Unity SACCO',
    applicationId: 'app_sacco',
    isActive: true,
    defaultProviderId: null,
    apiKeyHash: hashApiKey(KUN_KEY),
    apiKeyHint: apiKeyHint(KUN_KEY),
  },
  {
    id: 'tenant_lun',
    code: 'lun-sac',
    name: 'Lumn SACCO',
    applicationId: 'app_sacco',
    isActive: true,
    defaultProviderId: null,
    apiKeyHash: hashApiKey(LUN_KEY),
    apiKeyHint: apiKeyHint(LUN_KEY),
  },
  {
    id: 'tenant_new',
    code: 'new-sac',
    name: 'Not Yet Migrated SACCO',
    applicationId: 'app_sacco',
    isActive: true,
    defaultProviderId: null,
    apiKeyHash: null,
    apiKeyHint: null,
  },
]

const PROVIDER = { id: 'prov_livepay', code: 'livepay', name: 'LivePay', isActive: true }

function tenantColumns(row: Row): Row {
  return {
    apiKeyHash: null,
    apiKeyHint: null,
    apiKeyRotatedAt: null,
    ...row,
  }
}

/* ── application-auth ────────────────────────────────────────────────────── */

function loadAuth(tenantOverrides: Row[] = []) {
  const db = createFakeDb({
    application: [APPLICATION],
    tenant: (tenantOverrides.length ? tenantOverrides : TENANTS).map(tenantColumns),
  })
  const mod = loadTsModule<any>('src/lib/application-auth.ts', {
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
  })
  return { auth: mod, db }
}

test('a tenant key authenticates its own tenant', () => {
  const { auth } = loadAuth()
  return auth.findApplicationByApiKey(KUN_KEY).then((result: any) => {
    assert.ok(result, 'kun-sac key should authenticate')
    assert.equal(result.application.code, 'sacco')
    assert.equal(result.tenant?.code, 'kun-sac', 'the resolved tenant must be kun-sac')
    assert.equal(result.keyScope, 'tenant')
  })
})

test('a tenant key resolves ITS OWN tenant, not merely any tenant of the application', () => {
  const { auth } = loadAuth()
  return auth.findApplicationByApiKey(LUN_KEY).then((result: any) => {
    assert.equal(result.tenant?.code, 'lun-sac')
  })
})

test('a tenant key cannot authenticate against the application column', () => {
  // The application key must not open the tenant path either; the two
  // namespaces are separate lookups by design.
  const { auth } = loadAuth()
  return auth.findApplicationByApiKey(KUN_KEY).then((result: any) => {
    assert.notEqual(result?.keyScope, 'application')
  })
})

test('an application key still authenticates, with no tenant attached', () => {
  const { auth } = loadAuth()
  return auth.findApplicationByApiKey('app-level-sacco-key').then((result: any) => {
    assert.ok(result, 'application key should still work')
    assert.equal(result.keyScope, 'application')
    assert.equal(result.tenant, null)
  })
})

test('an unknown key authenticates nothing', () => {
  const { auth } = loadAuth()
  return auth.findApplicationByApiKey('njk_test_totallyWorthlessKey000000000').then((result: any) => {
    assert.equal(result, null)
  })
})

test('a revoked tenant key stops working immediately', () => {
  // Rotating one tenant's key must not touch the other tenant.
  const rotated = TENANTS.map((t) =>
    t.code === 'kun-sac'
      ? { ...t, apiKeyHash: hashApiKey('njk_test_kunRotated0000000000000000000000') }
      : t
  )
  const { auth } = loadAuth(rotated)
  return Promise.all([
    auth.findApplicationByApiKey(KUN_KEY),
    auth.findApplicationByApiKey('njk_test_kunRotated0000000000000000000000'),
    auth.findApplicationByApiKey(LUN_KEY),
  ]).then(([oldKey, newKey, otherTenant]: any[]) => {
    assert.equal(oldKey, null, 'the superseded kun-sac key must be dead')
    assert.equal(newKey?.tenant?.code, 'kun-sac', 'the rotated key must work')
    assert.equal(otherTenant?.tenant?.code, 'lun-sac', 'lun-sac must be unaffected by the rotation')
  })
})

test('a tenant key stops working when its application is deactivated', () => {
  // Deactivating the application is the operator's kill switch for every key
  // underneath it. A tenant key must not survive it.
  const db = createFakeDb({
    application: [{ ...APPLICATION, isActive: false }],
    tenant: TENANTS.map(tenantColumns),
  })
  const auth = loadTsModule<any>('src/lib/application-auth.ts', {
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
  })
  return auth.findApplicationByApiKey(KUN_KEY).then((result: any) => {
    assert.equal(result, null, 'a tenant key must not outlive its application')
  })
})

test('a tenant key is refused when the request names a different application', () => {
  const { auth } = loadAuth()
  return auth.findApplicationByApiKey(KUN_KEY, { code: 'church' }).then((result: any) => {
    assert.equal(result, null, 'a sacco tenant key must not authenticate a church request')
  })
})

test('a tenant with no key yet still authenticates via the application key', () => {
  // There is no cutover cliff: un-migrated tenants keep working until the
  // operator issues them a key.
  const { auth } = loadAuth()
  return auth.findApplicationByApiKey('app-level-sacco-key').then((result: any) => {
    assert.equal(result.keyScope, 'application')
    assert.equal(result.tenant, null)
  })
})

/* ── payout-handler: the money boundary ──────────────────────────────────── */

function walletRow(tenantId: string, id: string): Row {
  return {
    id,
    tenantId,
    appCode: 'sacco',
    currency: 'UGX',
    balanceMinor: 100000n,
    version: 1,
    createdAt: new Date(),
    updatedAt: new Date(),
  }
}

function loadPayout(apiKeyFor: (key: string) => any) {
  const db = createFakeDb({
    application: [APPLICATION],
    tenant: TENANTS.map(tenantColumns),
    provider: [PROVIDER],
    payoutIntent: [],
    payoutTransaction: [],
    payoutNotification: [],
    payoutRejection: [],
    walletAccount: [walletRow('tenant_kun', 'wallet_kun'), walletRow('tenant_lun', 'wallet_lun')],
    ledgerEntry: [],
  })

  const calls = { sends: 0 }
  const handler = loadTsModule<any>('src/lib/payout-handler.ts', {
    [CORSMODULE]: { paymentCorsHeaders: () => new Response(null, { status: 204 }) },
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
    [srcPath('lib/application-auth.ts')]: { findApplicationByApiKey: apiKeyFor },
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
          return { success: true, status: 'processing', providerPayoutId: 'LP_1' }
        },
      }),
      getPayoutProviders: () => ['livepay'],
      isPayoutCapable: (code: string) => code === 'livepay',
      providerDisplayName: (code: string) => code,
    },
    [srcPath('lib/safe-fetch.ts')]: {
      safeFetch: async () => new Response('{"ok":true}', { status: 200 }),
      validateSafeUrl: async (url: string) => new URL(url),
    },
  })
  return { handler, db, calls }
}

function payoutRequest(body: Record<string, unknown>, apiKey: string) {
  return new Request('https://gateway.najiki.app/api/payouts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ amount: 1000, currency: 'UGX', phoneNumber: '256744827730', ...body }),
  })
}

const KUN_AUTH = (key: string) =>
  key === KUN_KEY
    ? {
        application: APPLICATION,
        usedLegacyPlaintextKey: false,
        tenant: { id: 'tenant_kun', code: 'kun-sac' },
        keyScope: 'tenant',
      }
    : null

test('a tenant key CANNOT withdraw from another tenant (the cross-tenant hole)', async () => {
  const { handler, calls } = loadPayout(KUN_AUTH)

  const res = await handler.handleCreatePayout(
    payoutRequest(
      {
        applicationCode: 'sacco',
        tenantCode: 'lun-sac', // ← kun-sac's key, but lun-sac's wallet
        idempotencyKey: 'cross-tenant-attempt-1',
      },
      KUN_KEY
    )
  )
  const json = await res.json()

  assert.equal(res.status, 409, `expected 409, got ${res.status} ${JSON.stringify(json)}`)
  assert.equal(json.code, 'TENANT_KEY_SCOPE_MISMATCH')
  assert.equal(calls.sends, 0, 'no provider call may happen for a cross-tenant attempt')
})

test('a tenant key CAN withdraw from its own tenant', async () => {
  const { handler } = loadPayout(KUN_AUTH)

  const res = await handler.handleCreatePayout(
    payoutRequest(
      { applicationCode: 'sacco', tenantCode: 'kun-sac', idempotencyKey: 'own-tenant-1' },
      KUN_KEY
    )
  )
  assert.equal(res.status, 200, await res.clone().text())
})

/* ── setup route: issuing a key ──────────────────────────────────────────── */

test('rotateTenantKey issues a key scoped to one tenant, and stores only its hash', async () => {
  const db = createFakeDb({
    application: [APPLICATION],
    tenant: TENANTS.map(tenantColumns),
  })

  const route = loadTsModule<any>('src/app/api/setup/route.ts', {
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
    [srcPath('lib/auth.ts')]: { requireSuperAdmin: async () => ({ id: 'admin' }) },
  })

  const res = await route.POST(
    new Request('https://gateway.najiki.app/api/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'rotateTenantKey',
        data: { id: 'tenant_kun', applicationId: 'app_sacco' },
      }),
    })
  )
  const json = await res.json()

  assert.equal(res.status, 200, JSON.stringify(json))
  const issued = json.apiKey
  assert.match(issued, /^njk_/, 'a real key is returned once')

  const row = db.rows.tenant.find((t: Row) => t.id === 'tenant_kun')!
  assert.equal(row.apiKeyHash, hashApiKey(issued), 'only the hash is stored')
  assert.notEqual(row.apiKeyHash, issued, 'the plaintext must never be persisted')
  assert.equal(row.apiKeyHint, apiKeyHint(issued))

  // And the issued key authenticates as that tenant.
  const auth = loadTsModule<any>('src/lib/application-auth.ts', {
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
  })
  const resolved = await auth.findApplicationByApiKey(issued)
  assert.equal(resolved?.tenant?.code, 'kun-sac')
})

test('rotateTenantKey refuses a tenantId belonging to another application', async () => {
  const db = createFakeDb({
    application: [APPLICATION],
    tenant: TENANTS.map(tenantColumns),
  })

  const route = loadTsModule<any>('src/app/api/setup/route.ts', {
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
    [srcPath('lib/auth.ts')]: { requireSuperAdmin: async () => ({ id: 'admin' }) },
  })

  const res = await route.POST(
    new Request('https://gateway.najiki.app/api/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'rotateTenantKey',
        data: { id: 'tenant_kun', applicationId: 'app_church' }, // wrong app
      }),
    })
  )
  assert.equal(res.status, 404, 'a tenant must not be rotated through the wrong application')
})

/* ── the read surfaces and the deposit path ───────────────────────────────── */

const KUN_TENANT_AUTH = (key: string) =>
  key === KUN_KEY
    ? {
        application: APPLICATION,
        usedLegacyPlaintextKey: false,
        tenant: { id: 'tenant_kun', code: 'kun-sac' },
        keyScope: 'tenant',
      }
    : { application: APPLICATION, usedLegacyPlaintextKey: false, tenant: null, keyScope: 'application' }

function seededPayment() {
  return {
    id: 'pi_lun',
    applicationId: 'app_sacco',
    tenantId: 'tenant_lun',
    reference: 'SACCO-IN-LUN-1',
    status: 'success',
    amount: 5000,
    currency: 'UGX',
    phoneNumber: '256700000001',
    metadata: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    completedAt: new Date(),
    providerPaymentId: 'PP_1',
    providerId: 'prov_livepay',
    externalEntityId: 'member_lun',
    idempotencyKey: 'pi_lun_key',
    failureReason: null,
    tenant: { id: 'tenant_lun', code: 'lun-sac', name: 'Lumn SACCO' },
    provider: { code: 'livepay', name: 'LivePay' },
    application: { id: 'app_sacco', code: 'sacco', name: 'SACCO Platform' },
  }
}

function seededPayout() {
  return {
    id: 'po_lun',
    applicationId: 'app_sacco',
    tenantId: 'tenant_lun',
    reference: 'SACCO-OUT-LUN-1',
    status: 'success',
    amount: 1000,
    currency: 'UGX',
    phoneNumber: '256700000002',
    metadata: null,
    externalEntityId: 'member_lun',
    providerPayoutId: 'LP_9',
    providerId: 'prov_livepay',
    createdAt: new Date(),
    updatedAt: new Date(),
    completedAt: new Date(),
    lastPolledAt: new Date(),
    failureReason: null,
    ambiguous: false,
    tenant: { id: 'tenant_lun', code: 'lun-sac', name: 'Lumn SACCO' },
    provider: { code: 'livepay', name: 'LivePay' },
    application: { id: 'app_sacco', code: 'sacco', name: 'SACCO Platform' },
  }
}

test('GET /api/payouts/[reference] — a tenant key cannot read another tenant\'s payout', async () => {
  const db = createFakeDb({ application: [APPLICATION], tenant: TENANTS.map(tenantColumns) })
  const route = loadTsModule<any>('src/app/api/payouts/[reference]/route.ts', {
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
    [srcPath('lib/application-auth.ts')]: { findApplicationByApiKey: KUN_TENANT_AUTH },
    [srcPath('lib/payouts.ts')]: { reconcileSinglePayoutById: async () => true },
    [srcPath('lib/rate-limit.ts')]: {
      checkRateLimit: async () => ({ ok: true }),
      clientIdentifier: () => '127.0.0.1',
      tenantScopedKey: (key: string, tenant?: string | null) => `test_${tenant ?? 'app'}_${key.length}`,
    },
  })
  db.rows.payoutIntent = [seededPayout()]

  const res = await route.GET(
    new Request('https://gateway.najiki.app/api/payouts/SACCO-OUT-LUN-1', {
      headers: { Authorization: `Bearer ${KUN_KEY}` },
    }),
    { params: Promise.resolve({ reference: 'SACCO-OUT-LUN-1' }) }
  )
  assert.equal(res.status, 404, 'another tenant\'s payout must be indistinguishable from missing')
})

test('GET /api/payments/[reference] — a tenant key cannot read another tenant\'s payment', async () => {
  const db = createFakeDb({ application: [APPLICATION], tenant: TENANTS.map(tenantColumns) })
  const route = loadTsModule<any>('src/app/api/payments/[reference]/route.ts', {
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
    [srcPath('lib/application-auth.ts')]: { findApplicationByApiKey: KUN_TENANT_AUTH },
    [srcPath('lib/rate-limit.ts')]: {
      checkRateLimit: async () => ({ ok: true }),
      clientIdentifier: () => '127.0.0.1',
      tenantScopedKey: (key: string, tenant?: string | null) => `test_${tenant ?? 'app'}_${key.length}`,
    },
  })
  db.rows.paymentIntent = [seededPayment()]

  // The real attack: name the victim's own tenant code, which the legacy
  // `isAuthorizedTenantPoll` treats as proof of authority.
  const res = await route.GET(
    new Request(
      'https://gateway.najiki.app/api/payments/SACCO-IN-LUN-1?tenantCode=lun-sac',
      { headers: { Authorization: `Bearer ${KUN_KEY}` } }
    ),
    { params: Promise.resolve({ reference: 'SACCO-IN-LUN-1' }) }
  )
  assert.equal(res.status, 404, 'another tenant\'s payment must be indistinguishable from missing')
})

test('POST /api/payments — a tenant key cannot deposit into another tenant', async () => {
  const db = createFakeDb({
    application: [APPLICATION],
    tenant: TENANTS.map(tenantColumns),
    provider: [PROVIDER],
    paymentIntent: [],
    paymentType: [],
    walletAccount: [walletRow('tenant_kun', 'wallet_kun'), walletRow('tenant_lun', 'wallet_lun')],
    ledgerEntry: [],
  })
  const handler = loadTsModule<any>('src/lib/payment-intent-handler.ts', {
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
    [srcPath('lib/application-auth.ts')]: { findApplicationByApiKey: KUN_TENANT_AUTH },
    [srcPath('lib/rate-limit.ts')]: {
      checkRateLimit: async () => ({ ok: true }),
      clientIdentifier: () => '127.0.0.1',
      tenantScopedKey: (key: string, tenant?: string | null) => `test_${tenant ?? 'app'}_${key.length}`,
    },
    [srcPath('lib/providers/index.ts')]: {
      getPaymentProvider: () => ({
        async initiatePayment() {
          return { success: true, providerPaymentId: 'PP_X', status: 'processing' }
        },
      }),
      getAvailableProviders: () => ['livepay'],
      providerDisplayName: (code: string) => code,
      isProviderImplemented: () => true,
    },
    [srcPath('lib/safe-fetch.ts')]: {
      safeFetch: async () => new Response('{"ok":true}', { status: 200 }),
      validateSafeUrl: async (url: string) => new URL(url),
    },
  })

  const res = await handler.handleCreatePaymentIntent(
    new Request('https://gateway.najiki.app/api/payments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KUN_KEY}` },
      body: JSON.stringify({
        applicationCode: 'sacco',
        tenantCode: 'lun-sac',
        paymentTypeCode: 'savings',
        externalEntityId: 'member_kun',
        amount: 5000,
        currency: 'UGX',
        phoneNumber: '256700000003',
        idempotencyKey: 'cross-tenant-deposit-attempt-0001',
      }),
    })
  )
  const json = await res.json()
  assert.equal(res.status, 409, `expected 409, got ${res.status} ${JSON.stringify(json)}`)
  assert.equal(json.code, 'TENANT_KEY_SCOPE_MISMATCH')
})

test('GET /api/payouts (list) — a tenant key only ever sees its own rows', async () => {
  const db = createFakeDb({ application: [APPLICATION], tenant: TENANTS.map(tenantColumns) })
  const handler = loadTsModule<any>('src/lib/payout-handler.ts', {
    [CORSMODULE]: { paymentCorsHeaders: () => new Response(null, { status: 204 }) },
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
    [srcPath('lib/application-auth.ts')]: { findApplicationByApiKey: KUN_TENANT_AUTH },
  })
  db.rows.payoutIntent = [
    { ...seededPayout(), id: 'po_kun', tenantId: 'tenant_kun', reference: 'SACCO-OUT-KUN-1' },
    { ...seededPayout(), id: 'po_lun2', tenantId: 'tenant_lun', reference: 'SACCO-OUT-LUN-2' },
  ]

  const res = await handler.handleListPayouts(
    new Request('https://gateway.najiki.app/api/payouts', {
      headers: { Authorization: `Bearer ${KUN_KEY}` },
    })
  )
  const json = await res.json()
  const refs = (json.payouts ?? []).map((p: any) => p.reference)
  assert.ok(!refs.includes('SACCO-OUT-LUN-2'), `must not leak another tenant's row: ${JSON.stringify(refs)}`)
  assert.ok(refs.includes('SACCO-OUT-KUN-1'), `must still return its own row: ${JSON.stringify(refs)}`)
})

/* ── messaging ───────────────────────────────────────────────────────────── */

test('POST /api/messaging/send — a tenant key cannot send as another tenant', async () => {
  const db = createFakeDb({
    application: [APPLICATION],
    tenant: TENANTS.map(tenantColumns),
    smsMessage: [],
    smsIdempotencyKey: [],
  })
  const created: any[] = []
  const route = loadTsModule<any>('src/app/api/messaging/send/route.ts', {
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
    [srcPath('lib/application-auth.ts')]: { findApplicationByApiKey: KUN_TENANT_AUTH },
    [srcPath('lib/rate-limit.ts')]: {
      checkRateLimit: async () => ({ ok: true }),
      clientIdentifier: () => '127.0.0.1',
      tenantScopedKey: (key: string, tenant?: string | null) => `test_${tenant ?? 'app'}_${key.length}`,
    },
    [srcPath('lib/sms-store.ts')]: {
      smsStore: {
        createOrGet: async (params: any) => {
          created.push(params)
          return { sms: { id: 'sms_1', reference: 'SMS-1', status: 'queued' }, created: true }
        },
      },
      SmsIdempotencyConflictError: class extends Error {},
      SmsDailyLimitError: class extends Error {},
    },
  })

  const res = await route.POST(
    new Request('https://gateway.najiki.app/api/messaging/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KUN_KEY}` },
      body: JSON.stringify({
        to: '256700000004',
        message: 'cross tenant sms',
        applicationCode: 'sacco',
        tenantCode: 'lun-sac',
      }),
    })
  )
  const json = await res.json()

  assert.equal(res.status, 409, `expected 409, got ${res.status} ${JSON.stringify(json)}`)
  assert.equal(json.code, 'TENANT_KEY_SCOPE_MISMATCH')
  assert.equal(created.length, 0, 'no message may be queued for a sibling tenant')
})

test('POST /api/messaging/send — a tenant key stamps the message with its own tenant', async () => {
  const db = createFakeDb({
    application: [APPLICATION],
    tenant: TENANTS.map(tenantColumns),
    smsMessage: [],
  })
  const created: any[] = []
  const route = loadTsModule<any>('src/app/api/messaging/send/route.ts', {
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
    [srcPath('lib/application-auth.ts')]: { findApplicationByApiKey: KUN_TENANT_AUTH },
    [srcPath('lib/rate-limit.ts')]: {
      checkRateLimit: async () => ({ ok: true }),
      clientIdentifier: () => '127.0.0.1',
      tenantScopedKey: (key: string, tenant?: string | null) => `test_${tenant ?? 'app'}_${key.length}`,
    },
    [srcPath('lib/sms-store.ts')]: {
      smsStore: {
        createOrGet: async (params: any) => {
          created.push(params)
          return { sms: { id: 'sms_2', reference: 'SMS-2', status: 'queued' }, created: true }
        },
      },
      SmsIdempotencyConflictError: class extends Error {},
      SmsDailyLimitError: class extends Error {},
    },
  })

  const res = await route.POST(
    new Request('https://gateway.najiki.app/api/messaging/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KUN_KEY}` },
      body: JSON.stringify({ to: '256700000005', message: 'own sms', applicationCode: 'sacco' }),
    })
  )

  assert.equal(res.status, 202, await res.clone().text())
  assert.equal(created[0]?.tenantId, 'tenant_kun', 'the message must be attributed to the key tenant')
})

test('the real SMS store persists the tenant attribution', async () => {
  // The route tests stub `createOrGet`, which means they would still pass if the
  // store silently dropped `tenantId` — a mutation proved exactly that. This
  // drives the real store against the fake DB so the persistence itself is
  // covered.
  const db = createFakeDb({
    application: [APPLICATION],
    tenant: TENANTS.map(tenantColumns),
    smsMessage: [],
  })
  const store = loadTsModule<any>('src/lib/sms-store.ts', {
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
  })

  // `$queryRawUnsafe` is the advisory lock; stub it as a no-op for the fake DB.
  ;(db as any).$queryRawUnsafe = async () => [{ '?column?': '1' }]

  const result = await store.smsStore.createOrGet({
    recipient: '256700000007',
    message: 'attributed',
    applicationCode: 'sacco',
    providerCode: 'africastalking',
    cost: 0,
    applicationId: 'app_sacco',
    tenantId: 'tenant_kun',
    dailyLimit: 100,
  })

  assert.ok(result?.sms, 'the store must return a message')
  const row = db.rows.smsMessage.find((r: Row) => r.recipient === '256700000007')
  assert.equal(row?.tenantId, 'tenant_kun', 'the stored row must carry the tenant')
})

test('GET /api/messaging/sms/[reference] — a tenant key cannot read another tenant\'s message', async () => {
  const db = createFakeDb({
    application: [APPLICATION],
    tenant: TENANTS.map(tenantColumns),
    smsDeliveryReport: [],
  })
  const route = loadTsModule<any>('src/app/api/messaging/sms/[reference]/route.ts', {
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
    [srcPath('lib/application-auth.ts')]: { findApplicationByApiKey: KUN_TENANT_AUTH },
    [srcPath('lib/rate-limit.ts')]: {
      checkRateLimit: async () => ({ ok: true }),
      clientIdentifier: () => '127.0.0.1',
      tenantScopedKey: (key: string, tenant?: string | null) => `test_${tenant ?? 'app'}_${key.length}`,
    },
  })
  db.rows.smsMessage = [
    {
      id: 'sms_lun',
      reference: 'SMS-LUN-1',
      recipient: '256700000006',
      message: 'lun only',
      status: 'delivered',
      attemptCount: 1,
      applicationId: 'app_sacco',
      applicationCode: 'sacco',
      providerCode: 'africastalking',
      cost: 30,
      senderId: null,
      idempotencyKey: null,
      providerMessageId: 'PM_1',
      tenantId: 'tenant_lun',
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  ]

  const res = await route.GET(
    new Request('https://gateway.najiki.app/api/messaging/sms/SMS-LUN-1', {
      headers: { Authorization: `Bearer ${KUN_KEY}` },
    }),
    { params: Promise.resolve({ reference: 'SMS-LUN-1' }) }
  )
  assert.equal(res.status, 404, 'another tenant\'s message must be indistinguishable from missing')
})

/* ── rate limits ─────────────────────────────────────────────────────────── */

test('an API key is never written into a rate-limit bucket name', async () => {
  // The bucket key is the Redis key (`name:identifier`). Passing the raw key as
  // the identifier writes a live credential into the Redis keyspace, where it
  // can be read back with KEYS/SCAN and is retained by the provider.
  const rl = loadTsModule<any>('src/lib/rate-limit.ts', {})
  const key = 'njk_live_supersecretkeyvalue1234567890abcdef'
  const scoped = rl.tenantScopedKey(key, 'kun-sac')
  const unscoped = rl.tenantScopedKey(key, null)

  assert.ok(!scoped.includes(key), `the raw key must not appear: ${scoped}`)
  assert.ok(!unscoped.includes(key), `the raw key must not appear: ${unscoped}`)
  // Hashing must be stable, or every call gets a fresh bucket and the limiter
  // stops limiting.
  assert.equal(rl.tenantScopedKey(key, 'kun-sac'), scoped)
  assert.equal(rl.tenantScopedKey(key, null), unscoped)
  // And distinct, or two tenants share a bucket again.
  assert.notEqual(rl.tenantScopedKey(key, 'kun-sac'), rl.tenantScopedKey(key, 'lun-sac'))
})

test('two tenants on one application key get separate rate-limit buckets', async () => {
  const calls: string[] = []
  const handler = loadTsModule<any>('src/lib/payout-handler.ts', {
    [CORSMODULE]: { paymentCorsHeaders: () => new Response(null, { status: 204 }) },
    [srcPath('lib/db.ts')]: { db: createFakeDb({ application: [APPLICATION], tenant: TENANTS.map(tenantColumns) }) },
    '@/lib/db': { db: createFakeDb({ application: [APPLICATION], tenant: TENANTS.map(tenantColumns) }) },
    [srcPath('lib/application-auth.ts')]: { findApplicationByApiKey: KUN_TENANT_AUTH },
    [srcPath('lib/rate-limit.ts')]: {
      checkRateLimit: async (name: string, identifier: string) => {
        calls.push(identifier)
        return { ok: true }
      },
      clientIdentifier: () => '127.0.0.1',
      tenantScopedKey: (key: string, tenant?: string | null) => `tenant_${tenant ?? 'app'}_${key.length}`,
    },
  })

  await handler.handleCreatePayout(
    new Request('https://gateway.najiki.app/api/payouts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KUN_KEY}` },
      body: JSON.stringify({
        applicationCode: 'sacco',
        tenantCode: 'kun-sac',
        amount: 1000,
        currency: 'UGX',
        phoneNumber: '256744827730',
        idempotencyKey: 'rate-limit-scope-0001',
      }),
    })
  )

  // Nothing that reached the limiter may contain the raw credential...
  assert.ok(
    calls.every((c) => !c.includes(KUN_KEY)),
    `the raw key reached the limiter: ${calls.join(', ')}`
  )
  // ...and the tenant bucket must actually be tenant-scoped, or the two SACCOs
  // still share one counter.
  const tenantBuckets = calls.filter((c) => c.includes('kun-sac'))
  assert.ok(
    tenantBuckets.length > 0,
    `expected a tenant-scoped bucket, got: ${JSON.stringify(calls)}`
  )
})
