/**
 * Inbound provider webhooks for *withdrawals*.
 *
 * A payout and a collection arrive on the same signed endpoint and are signed
 * with the same tenant secret, so the reference is the only thing that says
 * which table settles the delivery. These tests drive the real route handler and
 * the real LivePay verifier and assert the properties that decide whether a
 * withdrawal is recorded correctly:
 *
 *   • a correctly signed payout callback settles exactly once;
 *   • a signed body for the wrong amount never settles it;
 *   • a callback signed by the platform secret for a tenant payout is rejected;
 *   • the tenant's own credentials are used for verification (a payout on a
 *     tenant-configured account must verify, otherwise every real withdrawal
 *     callback fails closed);
 *   • a retried delivery is a no-op, not a second notification.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { createFakeDb, type Row } from './helpers/fake-db.ts'
import { loadTsModule, srcPath } from './helpers/ts-load.ts'

const PLATFORM_SECRET = 'platform-livepay-webhook-secret'
const TENANT_SECRET = 'sacco-kampala-webhook-secret-1234'
const GATEWAY = 'https://gateway.najiki.test'
const SACCO_API_KEY = 'sacco_api_key_abcdefghijklmnop'
const SACCO_WEBHOOK_SECRET = 'sacco-outbound-webhook-secret'

process.env.NEXTAUTH_URL = GATEWAY
process.env.LIVEPAY_WEBHOOK_SECRET = PLATFORM_SECRET
delete process.env.PUBLIC_BASE_URL
delete process.env.VERCEL_URL
delete process.env.URL
delete process.env.DEPLOY_PRIME_URL
delete process.env.QSTASH_TOKEN

const SACCO_APPLICATION = {
  id: 'app_sacco',
  code: 'sacco',
  name: 'SACCO App',
  baseUrl: 'https://sacco.najiki.test',
  webhookPath: '/api/webhooks/najiki',
  apiKey: SACCO_API_KEY,
  webhookSecretEncrypted: null,
  internalSecretRef: 'SACCO_INTERNAL_SECRET',
}

const KAMPALA = { id: 'tenant_kla', code: 'kampala-branch', name: 'Kampala Branch' }

function payoutIntent(overrides: Row = {}): Row {
  return {
    id: 'po_1',
    reference: 'SACCO-OUT-0001',
    amount: 20000,
    currency: 'UGX',
    status: 'processing',
    providerPayoutId: 'LP_PAYOUT_1',
    failureReason: null,
    ambiguous: false,
    applicationId: SACCO_APPLICATION.id,
    tenantId: KAMPALA.id,
    providerId: 'prov_livepay',
    externalEntityId: 'member_42',
    metadata: JSON.stringify({ fundingStatus: 'backed' }),
    lastPolledAt: null,
    application: SACCO_APPLICATION,
    tenant: KAMPALA,
    provider: { id: 'prov_livepay', code: 'livepay' },
    ...overrides,
  }
}

function baseSeed(payout: Row = payoutIntent()): Record<string, Row[]> {
  return {
    provider: [{ id: 'prov_livepay', code: 'livepay', name: 'LivePay', isActive: true }],
    application: [SACCO_APPLICATION],
    tenant: [KAMPALA],
    paymentIntent: [],
    payoutIntent: [payout],
    payoutTransaction: [],
    payoutNotification: [],
    webhookLog: [],
    paymentTransaction: [],
    internalNotification: [],
    walletAccount: [
      {
        id: 'wallet_kla',
        tenantId: KAMPALA.id,
        appCode: 'sacco',
        currency: 'UGX',
        balanceMinor: 80000n,
        version: 2,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ],
    ledgerEntry: [
      {
        id: 'entry_in',
        walletId: 'wallet_kla',
        direction: 'credit',
        amountMinor: 100000n,
        currency: 'UGX',
        entryType: 'payment_in',
        idempotencyKey: 'pi_seed:payment_in',
        balanceAfterMinor: 100000n,
        createdAt: new Date(),
      },
      {
        id: 'entry_out',
        walletId: 'wallet_kla',
        payoutIntentId: 'po_1',
        direction: 'debit',
        amountMinor: 20000n,
        currency: 'UGX',
        entryType: 'payout',
        idempotencyKey: 'po_1:payout_out',
        balanceAfterMinor: 80000n,
        createdAt: new Date(),
      },
    ],
  }
}

type Harness = {
  POST: (request: Request, ctx: { params: Promise<{ provider: string }> }) => Promise<Response>
  db: any
  notificationCalls: any[]
  paymentSettleCalls: any[]
  tenantCredentialCalls: string[]
  resolveTenantCredentials: (value: any) => void
}

function loadWebhookRoute(
  payout: Row = payoutIntent(),
  options: { seed?: Record<string, Row[]>; tenantCredentials?: any } = {}
): Harness {
  const db = createFakeDb(options.seed ?? baseSeed(payout))
  const notificationCalls: any[] = []
  const paymentSettleCalls: any[] = []
  const tenantCredentialCalls: string[] = []

  let tenantCredentialResult: any = options.tenantCredentials ?? {
    credentials: {
      apiKey: 'tenant-livepay-api-key',
      accountNo: '256700000000',
      webhookSecret: TENANT_SECRET,
      baseUrl: 'https://livepay.me',
    },
  }

  const dataStub = {
    async createWebhookLog(data: any) {
      const provider = await db.provider.findFirst({ where: { code: data.provider.toLowerCase() } })
      if (!provider) throw new Error(`No provider found for webhook: ${data.provider}`)
      return db.webhookLog.upsert({
        where: { signatureHash: data.signatureHash },
        update: {
          payload: data.payload,
          signatureValid: data.verified,
          processed: data.processed,
          providerId: provider.id,
          ...(data.processingError !== undefined ? { processingError: data.processingError } : {}),
        },
        create: {
          providerId: provider.id,
          payload: data.payload,
          signatureHash: data.signatureHash,
          signatureValid: data.verified,
          processed: data.processed,
          processingError: data.processingError ?? null,
        },
      })
    },
    async getPaymentByReference(reference: string) {
      return db.paymentIntent.findUnique({ where: { reference } })
    },
  }

  const payouts = loadTsModule<any>('src/lib/payouts.ts', {
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
    [srcPath('lib/tenant-credentials.ts')]: {
      resolveTenantOrPlatformCredentials: async (tenantId: string) => {
        tenantCredentialCalls.push(tenantId)
        return tenantCredentialResult
      },
    },
    [srcPath('lib/providers/index.ts')]: {
      getPaymentProvider: () => ({
        async checkPayoutStatus() {
          return { success: true, status: 'processing' }
        },
        async sendPayout() {
          throw new Error('a webhook must never initiate a payout')
        },
      }),
      getAvailableProviders: () => ['livepay'],
    },
    [srcPath('lib/application-auth.ts')]: {
      webhookSecretFromRow: () => SACCO_WEBHOOK_SECRET,
      fallbackSigningSecretsFromRow: () => [SACCO_API_KEY],
    },
    [srcPath('lib/safe-fetch.ts')]: {
      safeFetch: async () => new Response('{"ok":true}', { status: 200 }),
      validateSafeUrl: async (url: string) => new URL(url),
    },
  })

  // The collection settlement path. It is recorded rather than stubbed away, so
  // a test can prove a *payout* callback never reaches it.
  const paymentsStub = {
    async completePayment(data: any) {
      paymentSettleCalls.push(data)
      return { wasAlreadyProcessed: false }
    },
    async enqueueWebhookNotification(data: any) {
      notificationCalls.push(data)
    },
  }

  const route = loadTsModule<any>('src/app/api/webhooks/[provider]/route.ts', {
    [srcPath('lib/db.ts')]: { db },
    '@/lib/data': dataStub,
    '@/lib/payments': paymentsStub,
    '@/lib/reconcile-payments': {
      async flushPendingNotificationsForPayment() {
        return 0
      },
      async reconcileSinglePaymentById() {
        return { status: 'pending' }
      },
    },
    [srcPath('lib/payouts.ts')]: payouts,
    '@/lib/payouts': payouts,
    [srcPath('lib/tenant-credentials.ts')]: {
      resolveTenantOrPlatformCredentials: async (tenantId: string) => {
        tenantCredentialCalls.push(tenantId)
        return tenantCredentialResult
      },
    },
    [srcPath('lib/application-auth.ts')]: {
      webhookSecretFromRow: () => SACCO_WEBHOOK_SECRET,
      fallbackSigningSecretsFromRow: () => [SACCO_API_KEY],
    },
  })

  return {
    POST: route.POST,
    db,
    notificationCalls,
    paymentSettleCalls,
    tenantCredentialCalls,
    resolveTenantCredentials: (value: any) => {
      tenantCredentialResult = value
    },
  }
}

function livePaySignature(
  params: Record<string, string>,
  secret: string,
  opts: { url?: string; timestamp?: number } = {}
): string {
  const timestamp = opts.timestamp ?? Date.now()
  const url = opts.url ?? `${GATEWAY}/api/webhooks/livepay`
  let stringToSign = `${url}${timestamp}`
  for (const key of Object.keys(params).sort()) stringToSign += `${key}${params[key]}`
  return `t=${timestamp},v=${crypto.createHmac('sha256', secret).update(stringToSign, 'utf8').digest('hex')}`
}

let ipCounter = 0

function buildDelivery(
  payload: Record<string, unknown>,
  signature: string,
  ip?: string
): Request {
  return new Request(`${GATEWAY}/api/webhooks/livepay`, {
    method: 'POST',
    body: JSON.stringify(payload),
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': ip ?? `198.51.100.${(++ipCounter % 250) + 1}`,
      'x-webhook-signature': signature,
    },
  })
}

function signedPayoutDelivery(
  overrides: Record<string, unknown> = {},
  opts: { secret?: string } = {}
) {
  const payload: Record<string, any> = {
    customer_reference: 'SACCO-OUT-0001',
    internal_reference: 'LP_PAYOUT_1',
    status: 'Success',
    amount: 20000,
    currency: 'UGX',
    type: 'disbursement',
    ...overrides,
  }
  const signature = livePaySignature(
    {
      customer_reference: String(payload.customer_reference),
      internal_reference: String(payload.internal_reference),
      status: String(payload.status),
    },
    opts.secret ?? TENANT_SECRET
  )
  return { payload, signature }
}

async function deliver(harness: Harness, request: Request) {
  const response = await harness.POST(request, { params: Promise.resolve({ provider: 'livepay' }) })
  const text = await response.text()
  let json: any = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  return { status: response.status, json, text }
}

// ── Tests ───────────────────────────────────────────────────────────────────

test('payout webhook: a correctly signed success settles the withdrawal and debits nothing further', async () => {
  const harness = loadWebhookRoute()
  const { payload, signature } = signedPayoutDelivery()

  const result = await deliver(harness, buildDelivery(payload, signature))

  assert.equal(result.status, 200)
  assert.deepEqual(result.json, { success: true, payout: true })

  const payout = harness.db.rows.payoutIntent[0]
  assert.equal(payout.status, 'success')
  assert.ok(payout.completedAt)

  // The debit happened at initiation; settling must not move the wallet again.
  assert.equal(harness.db.rows.walletAccount[0].balanceMinor, 80000n)
  assert.equal(harness.db.rows.ledgerEntry.length, 2)

  // The partner's webhook row is written by the real `payouts.ts` into
  // `payout_notifications`; a partner notification is never routed through the
  // collection path (that is what `notificationCalls` would catch).
  const queued = harness.db.rows.payoutNotification
  assert.equal(queued.length, 1)
  assert.equal(queued[0].status, 'delivered')
  assert.equal(harness.notificationCalls.length, 0, 'a payout must never notify via the collection path')
  assert.equal(harness.paymentSettleCalls.length, 0, 'a payout callback must never settle a collection')
  assert.equal(JSON.parse(queued[0].payload).status, 'success')
})

test('payout webhook: the tenant\'s own credentials are used to verify the signature', async () => {
  // A payout on a tenant-configured LivePay account is signed with that
  // tenant's secret. Verifying against the platform secret instead makes every
  // real withdrawal callback fail closed.
  const harness = loadWebhookRoute()
  const { payload, signature } = signedPayoutDelivery()

  const result = await deliver(harness, buildDelivery(payload, signature))

  assert.equal(result.status, 200)
  assert.ok(
    harness.tenantCredentialCalls.includes(KAMPALA.id),
    'the tenant behind the reference must be asked for its credentials'
  )
})

test('payout webhook: a callback signed with the platform secret is rejected', async () => {
  const harness = loadWebhookRoute()
  const { payload, signature } = signedPayoutDelivery({}, { secret: PLATFORM_SECRET })

  const result = await deliver(harness, buildDelivery(payload, signature))

  assert.equal(result.status, 401)
  assert.equal(harness.db.rows.payoutIntent[0].status, 'processing', 'an unverified body must settle nothing')
})

test('payout webhook: a signed body for a different amount never settles the withdrawal', async () => {
  const harness = loadWebhookRoute()
  const { payload, signature } = signedPayoutDelivery({ amount: 200000 })

  const result = await deliver(harness, buildDelivery(payload, signature))

  assert.equal(result.status, 422)
  assert.equal(harness.db.rows.payoutIntent[0].status, 'processing')
  assert.ok(
    harness.db.rows.payoutTransaction.some((row) => row.status === 'disputed'),
    'the mismatch must be recorded for an operator'
  )
})

test('payout webhook: a signed body for a different currency never settles the withdrawal', async () => {
  const harness = loadWebhookRoute()
  const { payload, signature } = signedPayoutDelivery({ currency: 'KES' })

  const result = await deliver(harness, buildDelivery(payload, signature))

  assert.equal(result.status, 422)
  assert.equal(harness.db.rows.payoutIntent[0].status, 'processing')
})

test('payout webhook: a retried delivery is acknowledged as a duplicate and notifies once', async () => {
  const harness = loadWebhookRoute()
  const { payload, signature } = signedPayoutDelivery()

  const first = await deliver(harness, buildDelivery(payload, signature))
  const second = await deliver(harness, buildDelivery(payload, signature))

  assert.equal(first.status, 200)
  assert.equal(second.status, 200)
  assert.equal(second.json.duplicate, true)
  assert.equal(harness.db.rows.payoutNotification.length, 1, 'the partner must be told once')
  assert.equal(harness.db.rows.payoutIntent[0].status, 'success')
})

test('payout webhook: a confirmed failure reverses the debit exactly once', async () => {
  const harness = loadWebhookRoute()
  const { payload, signature } = signedPayoutDelivery({
    status: 'Failed',
    message: 'Recipient wallet blocked',
  })

  const result = await deliver(harness, buildDelivery(payload, signature))

  assert.equal(result.status, 200)
  assert.equal(harness.db.rows.payoutIntent[0].status, 'failed')
  assert.equal(
    harness.db.rows.walletAccount[0].balanceMinor,
    100000n,
    'the withdrawal debit must come back to the wallet'
  )

  const reversals = harness.db.rows.ledgerEntry.filter((row) => row.entryType === 'reversal')
  assert.equal(reversals.length, 1)
  assert.equal(reversals[0].amountMinor, 20000n)

  // And a retry of the same failed callback must not credit it again.
  await deliver(harness, buildDelivery(payload, signature))
  assert.equal(harness.db.rows.walletAccount[0].balanceMinor, 100000n)
})

test('payout webhook: an unknown reference is a 404, exactly as before payouts existed', async () => {
  // The delivery is signed by the *platform* secret: with no reference to
  // resolve, there is no tenant whose credentials could be used, which is how a
  // real unmatched callback would arrive.
  const harness = loadWebhookRoute()
  const { payload, signature } = signedPayoutDelivery(
    { customer_reference: 'NOBODY-0001', internal_reference: 'LP_UNKNOWN' },
    { secret: PLATFORM_SECRET }
  )

  const result = await deliver(harness, buildDelivery(payload, signature))

  assert.equal(result.status, 404)
  assert.equal(result.json.error, 'Payment not found')
})

test('payout webhook: when a reference exists in both tables, the payment wins and the payout is untouched', async () => {
  // References are generated with distinct shapes (`-OUT-`), so a collision
  // should be impossible. This test pins the precedence anyway: if one ever
  // happens, the delivery resolves as a collection and the withdrawal row is
  // left exactly as it was rather than being settled by the wrong body.
  const seed = baseSeed()
  seed.paymentIntent = [
    {
      id: 'pi_1',
      reference: 'SACCO-OUT-0001',
      amount: 20000,
      currency: 'UGX',
      status: 'pending',
      applicationId: SACCO_APPLICATION.id,
      tenantId: KAMPALA.id,
      providerId: 'prov_livepay',
      metadata: '{}',
      application: SACCO_APPLICATION,
      tenant: KAMPALA,
      paymentType: null,
      provider: { id: 'prov_livepay', code: 'livepay' },
    },
  ]
  const harness = loadWebhookRoute(payoutIntent(), { seed })
  const { payload, signature } = signedPayoutDelivery()

  const result = await deliver(harness, buildDelivery(payload, signature))

  assert.equal(result.status, 200)
  assert.equal(harness.paymentSettleCalls.length, 1, 'a reference present in payments resolves as a collection')
  assert.equal(harness.db.rows.payoutIntent[0].status, 'processing')
  assert.equal(harness.db.rows.walletAccount[0].balanceMinor, 80000n, 'no wallet movement from a callback')
})
