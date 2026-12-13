/**
 * From a signature to a shilling: the hop no test covered.
 *
 * `webhook-inbound.test.ts` proves the route verifies, dedupes and rejects
 * correctly — but it replaces `completePayment` with a spy that records the call
 * and sets a status field. Nothing in that file ever asserts a wallet moved. So
 * the one claim that matters to a church that collected 20,000 shillings —
 * *the money arrived in my balance* — was never tested end to end. A route that
 * verified every signature perfectly and credited nobody would pass every
 * inbound webhook test in this repository.
 *
 * This file closes that gap by wiring the REAL settlement engine behind the
 * REAL route:
 *
 *   signed LivePay POST  → route (real HMAC verify, real dedupe)
 *                        → completePayment (real `src/lib/payments.ts`)
 *                        → payment_intents.status = success
 *                        → wallet_accounts.balanceMinor += 20000
 *                        → ledger_entries row
 *
 * Only the database and the network are replaced.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { createFakeDb, type Row } from './helpers/fake-db.ts'
import { loadTsModule, srcPath } from './helpers/ts-load.ts'

const GATEWAY = 'https://gateway.najiki.test'
const TENANT_SECRET = 'tenant-secret-for-ledger-e2e-0123456789'
const CHURCH_API_KEY = 'church-api-key-for-ledger-e2e-0123456789'
const MERCHANT = '256700000000'

const APPLICATION = {
  id: 'app_church',
  code: 'church',
  name: 'Church App',
  baseUrl: 'https://church.najiki.test',
  webhookPath: '/api/webhooks/najiki',
  apiKey: CHURCH_API_KEY,
  webhookSecretEncrypted: null,
  internalSecretRef: null,
  isActive: true,
}

const TENANT = { id: 'tenant_grace', code: 'grace-church', name: 'Grace Community Church' }
const AMOUNT = 20000

function intent(overrides: Row = {}): Row {
  return {
    id: 'pi_grace_1',
    reference: 'CHURCH-0001',
    amount: AMOUNT,
    currency: 'UGX',
    status: 'pending',
    providerPaymentId: null,
    failureReason: null,
    applicationId: APPLICATION.id,
    tenantId: TENANT.id,
    providerId: 'prov_livepay',
    externalEntityId: 'member_42',
    metadata: JSON.stringify({ paymentTypeCode: 'tithe' }),
    lastPolledAt: null,
    ...overrides,
  }
}

/** Official LivePay string-to-sign: `<url><timestamp>` then sorted `key+value`. */
function livePaySignature(params: Record<string, string>, secret: string, timestamp: number): string {
  let stringToSign = `${GATEWAY}/api/webhooks/livepay${timestamp}`
  for (const key of Object.keys(params).sort()) stringToSign += `${key}${params[key]}`
  return `t=${timestamp},v=${crypto.createHmac('sha256', secret).update(stringToSign, 'utf8').digest('hex')}`
}

function delivery(overrides: Record<string, any> = {}) {
  const payload: Record<string, any> = {
    customer_reference: 'CHURCH-0001',
    internal_reference: 'LP_TX_9001',
    status: 'SUCCESSFUL',
    amount: AMOUNT,
    currency: 'UGX',
    ...overrides,
  }
  const signedFields = {
    customer_reference: String(payload.customer_reference ?? ''),
    internal_reference: String(payload.internal_reference ?? ''),
    status: String(payload.status ?? ''),
  }
  return {
    payload,
    signature: livePaySignature(signedFields, TENANT_SECRET, Date.now()),
  }
}

/**
 * The route with the real settlement engine behind it.
 *
 * `payments` is imported for real; `data` is stubbed only because it wraps the
 * same two queries the fake DB already answers.
 */
function stack(seedExtras: Row[] = []) {
  const db = createFakeDb({
    provider: [{ id: 'prov_livepay', code: 'livepay', name: 'LivePay', isActive: true }],
    application: [APPLICATION],
    tenant: [TENANT],
    paymentType: [{ id: 'pt_tithe', code: 'tithe', description: 'Tithe' }],
    paymentIntent: [intent(), ...seedExtras],
    webhookLog: [],
    paymentTransaction: [],
    internalNotification: [],
    walletAccount: [],
    ledgerEntry: [],
  })

  const dataStub = {
    // `src/lib/data.ts:createWebhookLog` takes a FLAT object (verified, not
    // verified-through-a-wrapper) — mirroring that signature is what keeps this
    // stub substitutable for the real thing.
    async createWebhookLog(fields: any) {
      // The real one resolves `provider` (a CODE) to a provider row and throws
      // when it does not exist — the route relies on that, so the stub does too.
      const provider = await db.provider.findFirst({
        where: { code: String(fields.provider ?? '').toLowerCase() },
      })
      if (!provider) throw new Error(`No provider found for webhook: ${fields.provider}`)
      return db.webhookLog.create({
        data: {
          providerId: provider.id,
          payload: fields.payload,
          headers: '{}',
          signatureHash: fields.signatureHash,
          signatureValid: fields.verified,
          processed: fields.processed,
          processingError: fields.processingError ?? null,
          paymentIntentId: fields.paymentIntentId ?? null,
        },
      })
    },
    async getPaymentByReference(reference: string) {
      return db.paymentIntent.findUnique({ where: { reference } })
    },
  }

  const route = loadTsModule<{ POST: any }>('src/app/api/webhooks/[provider]/route.ts', {
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
    '@/lib/data': dataStub,
    // NOTE: '@/lib/payments' is deliberately NOT stubbed — the real one runs.
    [srcPath('lib/reconcile-payments.ts')]: {
      flushPendingNotificationsForPayment: async () => 0,
      reconcileSinglePaymentById: async () => null,
    },
    [srcPath('lib/tenant-credentials.ts')]: {
      resolveTenantOrPlatformCredentials: async () => ({
        credentials: { apiKey: 'tenant-key', accountNo: MERCHANT, webhookSecret: TENANT_SECRET },
      }),
    },
    [srcPath('lib/application-auth.ts')]: {
      webhookSecretFromRow: () => TENANT_SECRET,
      fallbackSigningSecretsFromRow: () => [CHURCH_API_KEY],
    },
    [srcPath('lib/safe-fetch.ts')]: {
      safeFetch: async () => new Response('{"ok":true}', { status: 200 }),
      validateSafeUrl: async (url: string) => new URL(url),
    },
  })

  return { db, POST: route.POST }
}

async function deliver(POST: any, body: any, signature: string) {
  const request = new Request(`${GATEWAY}/api/webhooks/livepay`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-webhook-signature': signature },
    body: JSON.stringify(body),
  })
  const response = await POST(request, { params: Promise.resolve({ provider: 'livepay' }) })
  return { status: response.status, json: await response.json() }
}

test('E2E webhook: a signed collection credits the church wallet, and the ledger agrees', async () => {
  const { db, POST } = stack()
  const { payload, signature } = delivery()

  const result = await deliver(POST, payload, signature)
  assert.equal(result.status, 200, `webhook rejected: ${JSON.stringify(result.json)}`)

  const wallet = db.rows.walletAccount.find((w: Row) => w.tenantId === TENANT.id)
  assert.ok(wallet, 'a signed successful collection did not create a wallet — the money vanished')

  assert.equal(
    wallet.balanceMinor,
    BigInt(AMOUNT),
    'UGX 20,000 must credit 20,000 minor units'
  )

  const credits = db.rows.ledgerEntry.filter((e: Row) => e.direction === 'credit')
  assert.equal(credits.length, 1, 'one collection must produce one credit entry')
  assert.equal(credits[0].amountMinor, BigInt(AMOUNT))
  assert.equal(credits[0].currency, 'UGX')

  const settledIntent = db.rows.paymentIntent.find((p: Row) => p.id === 'pi_grace_1')
  assert.equal(settledIntent.status, 'success', 'the intent must be settled')

  const sum = db.rows.ledgerEntry
    .filter((e: Row) => e.walletId === wallet.id)
    .reduce((a: bigint, e: Row) => a + (e.direction === 'credit' ? 1n : -1n) * BigInt(e.amountMinor), 0n)
  assert.equal(wallet.balanceMinor, sum, 'wallet must equal the signed sum of its entries')
})

test('E2E webhook: a replayed delivery does not credit twice', async () => {
  const { db, POST } = stack()
  const { payload, signature } = delivery()

  const first = await deliver(POST, payload, signature)
  const second = await deliver(POST, payload, signature)

  assert.equal(first.status, 200)
  assert.equal(second.status, 200)

  const wallet = db.rows.walletAccount.find((w: Row) => w.tenantId === TENANT.id)
  assert.equal(wallet.balanceMinor, BigInt(AMOUNT), 'a replayed webhook credited the church twice')
  assert.equal(
    db.rows.ledgerEntry.filter((e: Row) => e.direction === 'credit').length,
    1,
    'a replay must not add a second credit entry'
  )
})

test('E2E webhook: an UNSIGNED or wrongly signed delivery credits nothing', async () => {
  const { db, POST } = stack()
  const { payload } = delivery()

  // Signed with the wrong secret — the classic forgery.
  let forged = livePaySignature(
    {
      customer_reference: payload.customer_reference,
      internal_reference: payload.internal_reference,
      status: payload.status,
    },
    'attacker-guessed-this-secret',
    Date.now()
  )
  const bad = await deliver(POST, payload, forged)
  assert.ok(bad.status >= 400, `a forged signature was accepted: ${bad.status}`)

  assert.equal(
    db.rows.walletAccount.length,
    0,
    'an unverified webhook created a wallet — anyone could mint money'
  )
  assert.equal(
    db.rows.paymentIntent.find((p: Row) => p.id === 'pi_grace_1').status,
    'pending',
    'a forged webhook settled a payment'
  )
})
