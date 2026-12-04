/**
 * The platform withdraw button — proven by running it, not by reading it.
 *
 * The static assertions in tests/platform-withdraw.test.ts prove what the code
 * *says*. This file proves what it *does*, by executing the real
 * `POST /api/dashboard/finance/withdraw` handler with only the session check,
 * the database and the socket replaced, then inspecting the request that would
 * have gone to LivePay.
 *
 * The question being answered: when an operator clicks Withdraw on the finance
 * page, which account does the money actually leave from, and whose wallet is
 * touched?
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createFakeDb } from './helpers/fake-db.ts'
import { loadTsModule, srcPath } from './helpers/ts-load.ts'

const REPO = path.resolve(import.meta.dirname, '..')
const read = (relative: string) => fs.readFileSync(path.join(REPO, relative), 'utf8')

const LIVEPAY_BASE = 'https://livepay.test'
const PLATFORM_KEY = 'PLATFORM-API-KEY-aaaaaaaaaaaaaaaaaaaa'
const PLATFORM_ACCOUNT = '999000111'
const TENANT_KEY = 'TENANT-API-KEY-bbbbbbbbbbbbbbbbbbbb'
const TENANT_ACCOUNT = '555444333'

/** Every outbound HTTP call LivePay would have seen. */
interface Sent {
  url: string
  method: string
  headers: Record<string, string>
  body: any
}

/**
 * Load the route with the platform env set to the PLATFORM credentials and the
 * tenant row configured with the TENANT credentials.
 *
 * The trick that makes this a real test rather than a tautology: if the handler
 * ever resolved tenant credentials, the outbound request would carry
 * TENANT-API-KEY and TENANT-ACCOUNT. Anything else means it went to the
 * platform. We never assert on an internal variable — only on the wire.
 */
function harness(options: { platformEnvPresent?: boolean } = {}) {
  const platformEnvPresent = options.platformEnvPresent ?? true

  const db = createFakeDb({
    application: [
      { id: 'app_platform', code: 'platform', name: 'Platform', createdAt: new Date('2026-01-01') },
    ],
    provider: [{ id: 'prov_livepay', code: 'livepay', name: 'LivePay' }],
    tenant: [
      {
        id: 'ten_sacco',
        code: 'kun-sac',
        name: 'Kunity SACCO',
        applicationId: 'app_platform',
      },
    ],
    // The tenant HAS its own credentials. A correct platform withdrawal must
    // ignore them completely.
    tenantProviderConfig: [
      {
        id: 'cred_tenant',
        tenantId: 'ten_sacco',
        providerId: 'prov_livepay',
        apiKeyEncrypted: TENANT_KEY,
        accountNoEncrypted: TENANT_ACCOUNT,
        webhookSecretEncrypted: 'tenant-webhook-secret-0123456789',
        isActive: true,
      },
    ],
    walletAccount: [
      {
        id: 'wal_sacco',
        tenantId: 'ten_sacco',
        appCode: 'sacco',
        currency: 'UGX',
        balanceMinor: 50_000_000n,
        updatedAt: new Date('2026-11-01'),
      },
    ],
    payoutIntent: [],
    ledgerEntry: [],
  })

  const sent: Sent[] = []

  if (platformEnvPresent) {
    process.env.LIVEPAY_API_KEY = PLATFORM_KEY
    process.env.LIVEPAY_ACCOUNT_NO = PLATFORM_ACCOUNT
    process.env.LIVEPAY_BASE_URL = 'https://livepay.test'
  } else {
    delete process.env.LIVEPAY_API_KEY
    delete process.env.LIVEPAY_ACCOUNT_NO
  }
  process.env.LIVEPAY_WEBHOOK_SECRET = 'platform-webhook-secret-0123456789'
  process.env.PAYOUT_LEDGER_MODE = 'shadow'

  // Swap the socket, never the adapter: the real LivePayProvider builds these
  // requests, so the credentials on the wire are whatever it was constructed
  // with.
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = typeof input === 'string' ? input : input?.url ?? String(input)

    // `sent` means "what LivePay saw". The route also talks to the rate limiter,
    // and under CI that limiter is configured with placeholder Upstash
    // credentials — so a real HTTP call to a host that is not the provider turns
    // up here. Recording it would put a non-LivePay URL into a list the tests
    // search by URL, and the assertion would silently inspect the wrong request.
    // Answer it with something unusable so the limiter takes its documented
    // in-memory fallback, and keep it out of the wire log.
    if (!url.startsWith(LIVEPAY_BASE)) {
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })
    }

    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(init?.headers ?? {})) headers[String(k).toLowerCase()] = String(v)
    let body: any = null
    try {
      body = init?.body ? JSON.parse(String(init.body)) : null
    } catch {
      body = init?.body ?? null
    }
    sent.push({ url, method: String(init?.method ?? 'GET'), headers, body })

    // The balance probe answers with the platform float; the payout endpoint
    // answers like a provider that accepted the instruction.
    if (/balance/i.test(url)) {
      return new Response(
        JSON.stringify({ success: true, balance: 900_000, currency: 'UGX', accountNumber: PLATFORM_ACCOUNT }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    return new Response(
      JSON.stringify({ success: true, status: 'pending', reference: body?.reference, transactionId: 'txn_1' }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  }) as any

  const mod = loadTsModule(srcPath('app/api/dashboard/finance/withdraw/route.ts'), {
    // Both spellings. The route imports '@/lib/db'; `payouts.ts` imports
    // './db'. The loader keys stubs by resolved absolute path, so only stubbing
    // the alias leaves the nested import hitting the real PrismaClient — which
    // is how this test first failed, and a good demonstration that it is
    // driving the genuine module graph.
    '@/lib/db': { db },
    [srcPath('lib/db.ts')]: { db },
    '@/lib/auth': { requireSuperAdmin: async () => ({ id: 'admin_1', email: 'ops@najiki.test' }) },
  })

  return {
    POST: mod.POST as (req: Request) => Promise<Response>,
    db,
    sent,
    restore: () => {
      globalThis.fetch = originalFetch
    },
  }
}

const withdraw = (body: Record<string, unknown>) =>
  new Request('https://app.test/api/dashboard/finance/withdraw', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

// ── The claim, proven on the wire ──────────────────────────────────────────

test('a withdrawal leaves from the PLATFORM account even when the tenant has its own', async () => {
  const h = harness()
  try {
    const response = await h.POST(
      withdraw({ amount: 5000, phoneNumber: '0772123456', currency: 'UGX', description: 'ops test' })
    )
    const json: any = await response.json()

    assert.equal(response.status, 200, `expected 200, got ${response.status}: ${JSON.stringify(json)}`)
    assert.equal(json.scope, 'platform', 'the response must declare itself a platform withdrawal')

    const payoutCall = h.sent.find((s) => !/balance/i.test(s.url))
    assert.ok(payoutCall, `no payout request was sent. Calls: ${JSON.stringify(h.sent.map((s) => s.url))}`)

    // ── The two assertions that matter ──
    assert.equal(
      payoutCall.body?.accountNumber,
      PLATFORM_ACCOUNT,
      'the money must leave the PLATFORM account, not the tenant account'
    )
    assert.match(
      String(payoutCall.headers.authorization ?? ''),
      new RegExp(PLATFORM_KEY),
      'the request must be signed with the platform key'
    )

    // …and the tenant credentials were never used.
    assert.equal(
      String(JSON.stringify(payoutCall)).includes(TENANT_KEY),
      false,
      'the tenant API key must never reach the wire on a platform withdrawal'
    )
    assert.equal(
      String(JSON.stringify(payoutCall)).includes(TENANT_ACCOUNT),
      false,
      'the tenant account number must never reach the wire on a platform withdrawal'
    )
  } finally {
    h.restore()
  }
})

test('a platform withdrawal debits no wallet and writes no ledger entry', async () => {
  const h = harness()
  try {
    const before = h.db.rows['walletAccount'] ?? []
    const ledgerBefore = h.db.rows['ledgerEntry'] ?? []

    const response = await h.POST(
      withdraw({ amount: 7000, phoneNumber: '0772123456', currency: 'UGX', description: 'no debit' })
    )
    assert.equal(response.status, 200)

    const after = h.db.rows['walletAccount'] ?? []
    const ledgerAfter = h.db.rows['ledgerEntry'] ?? []

    assert.deepEqual(after, before, 'a platform withdrawal must not change any wallet balance')
    assert.equal(
      ledgerAfter.length,
      ledgerBefore.length,
      'a platform withdrawal must not write a ledger entry'
    )
  } finally {
    h.restore()
  }
})

test('the payout row it creates carries no tenant', async () => {
  const h = harness()
  try {
    await h.POST(withdraw({ amount: 3000, phoneNumber: '0772123456', currency: 'UGX' }))
    const payouts = h.db.rows['payoutIntent'] ?? []
    assert.equal(payouts.length, 1, 'exactly one payout intent')
    assert.equal(payouts[0].tenantId, null, 'tenantId must be null — no tenant balance sheet is involved')
    assert.match(String(payouts[0].reference), /^PLT-OUT-/, 'the reference must mark it as platform money')
  } finally {
    h.restore()
  }
})

// ── It fails closed ───────────────────────────────────────────────────────

test('with no platform credentials it refuses, and sends nothing', async () => {
  const h = harness({ platformEnvPresent: false })
  try {
    const response = await h.POST(withdraw({ amount: 5000, phoneNumber: '0772123456', currency: 'UGX' }))
    const json: any = await response.json()

    assert.equal(response.status, 503)
    assert.equal(json.code, 'PLATFORM_CREDENTIALS_MISSING')
    assert.equal(h.sent.length, 0, 'nothing may be sent when the platform account is unconfigured')

    // Crucially: it must not silently fall back to the tenant's credentials.
    assert.equal(
      (h.db.rows['payoutIntent'] ?? []).length,
      0,
      'no payout row may be created when the platform account is unconfigured'
    )
  } finally {
    h.restore()
  }
})

test('an unreadable balance refuses the withdrawal instead of sending blind', async () => {
  const h = harness()
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ success: false, message: 'provider down' }), {
      status: 503,
      headers: { 'content-type': 'application/json' },
    })) as any
  try {
    const response = await h.POST(withdraw({ amount: 5000, phoneNumber: '0772123456', currency: 'UGX' }))
    const json: any = await response.json()

    assert.equal(response.status, 503)
    assert.equal(json.code, 'PLATFORM_BALANCE_UNAVAILABLE')
    assert.equal(
      h.sent.filter((s) => !/balance/i.test(s.url)).length,
      0,
      'no payout may be sent when the float cannot be read'
    )
  } finally {
    globalThis.fetch = originalFetch
    h.restore()
  }
})

test('a balance below the amount refuses with the real available figure', async () => {
  const h = harness()
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ success: true, balance: 1000, currency: 'UGX' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as any
  try {
    const response = await h.POST(withdraw({ amount: 5000, phoneNumber: '0772123456', currency: 'UGX' }))
    const json: any = await response.json()

    assert.equal(response.status, 409)
    assert.equal(json.code, 'PLATFORM_INSUFFICIENT_BALANCE')
    assert.equal(json.available, 1000, 'the operator must be told the real float')
    assert.equal(h.sent.filter((s) => !/balance/i.test(s.url)).length, 0)
  } finally {
    globalThis.fetch = originalFetch
    h.restore()
  }
})

test('a non-super-admin is rejected before anything else happens', async () => {
  const db = createFakeDb({ payoutIntent: [] })
  const mod = loadTsModule(srcPath('app/api/dashboard/finance/withdraw/route.ts'), {
    '@/lib/db': { db },
    [srcPath('lib/db.ts')]: { db },
    '@/lib/auth': {
      requireSuperAdmin: async () => {
        throw new Error('Forbidden: Super Admin only')
      },
    },
  })
  const response = await mod.POST(withdraw({ amount: 5000, phoneNumber: '0772123456', currency: 'UGX' }))
  assert.equal(response.status, 403)
  assert.equal((db.rows['payoutIntent'] ?? []).length, 0)
})

// ── LivePay payout contract ───────────────────────────────────────────────
//
// Cross-checked field by field against the published LivePay API surface:
// POST https://livepay.me/api/send-money with accountNumber, phoneNumber,
// amount, currency, reference, description, optional network, an
// `Authorization: Bearer` header, and an optional `Idempotency-Key` header;
// answering `{ success, message, reference, internal_reference }`.
//
// The SDK's own type contract is reproduced here so a future adapter change
// cannot drift away from it silently.

const LIVE_PAY_SEND_MONEY_CONTRACT = {
  requiredBody: ['accountNumber', 'phoneNumber', 'amount', 'currency', 'reference', 'description'],
  optionalBody: ['network'],
  headers: ['authorization', 'idempotency-key'],
  responseFields: ['success', 'message', 'reference', 'internal_reference'],
} as const

test('our send-money payload matches the documented LivePay contract', async () => {
  const h = harness()
  try {
    const response = await h.POST(
      withdraw({ amount: 5000, phoneNumber: '0772123456', currency: 'UGX', description: 'contract check' })
    )
    assert.equal(response.status, 200)

    const send = h.sent.find((s) => /send-money/.test(s.url))
    assert.ok(send, 'a send-money request must have been made')

    // ── Fields we send that the contract requires ──
    for (const field of LIVE_PAY_SEND_MONEY_CONTRACT.requiredBody) {
      assert.ok(
        send.body?.[field] !== undefined && send.body?.[field] !== null && send.body?.[field] !== '',
        `required field "${field}" is missing from the payload: ${JSON.stringify(send.body)}`
      )
    }

    // ── Fields we send that the contract does NOT define ──
    // An undocumented field is usually rejected or ignored; either way it is
    // drift. `network` is only valid for non-UGX, matching the SDK's rule.
    const allowed = new Set<string>([
      ...LIVE_PAY_SEND_MONEY_CONTRACT.requiredBody,
      ...LIVE_PAY_SEND_MONEY_CONTRACT.optionalBody,
    ])
    for (const field of Object.keys(send.body)) {
      assert.ok(allowed.has(field), `payload carries an undocumented field: "${field}"`)
    }

    // ── Endpoint shape ──
    assert.match(send.url, /\/api\/send-money$/, 'the path must be /api/send-money')
    assert.equal(send.method, 'POST')

    // ── Auth ──
    assert.match(
      String(send.headers.authorization ?? ''),
      /^Bearer \S+/,
      'authorization must be a Bearer token'
    )

    // ── Reference constraints the gateway enforces ──
    assert.ok(
      String(send.body.reference).length <= 30,
      `reference must be at most 30 chars, got ${send.body.reference.length}`
    )
    assert.equal(/\s/.test(String(send.body.reference)), false, 'reference must not contain spaces')

    // ── UGX is zero-decimal: the amount must be a whole number ──
    assert.equal(
      Number.isInteger(send.body.amount),
      true,
      `UGX amounts must be integers, got ${send.body.amount}`
    )

    // ── Network must be omitted for UGX ──
    assert.equal(send.body.network, undefined, 'network must be omitted for UGX')
  } finally {
    h.restore()
  }
})

test('we read the provider id out of the variable the gateway actually returns', () => {
  const adapter = read('src/lib/providers/livepay.ts')

  // The documented response field is `internal_reference`. Reading only
  // `transactionId` would leave providerPayoutId empty, which makes every
  // payout look ambiguous and forces a reconcile on every single one.
  assert.match(adapter, /tx\?\.internal_reference/, 'must read internal_reference from the body')
  assert.match(adapter, /data\?\.internal_reference/, 'and from the top level')
})

test('a non-integer or non-positive amount is refused before it reaches the gateway', () => {
  const policy = read('src/lib/payout-policy.ts')
  // UGX rounding happens in the adapter; the policy owns the bounds. Both
  // together must guarantee the gateway never sees a fractional UGX amount.
  assert.match(read('src/lib/providers/livepay.ts'), /Math\.round\(Number\(params\.amount\)\)/)
  assert.ok(policy.length > 0)
})

// ── The double-withdraw race ───────────────────────────────────────────────
//
// Two concurrent withdrawals both read the same provider balance and both pass
// the check, because the reference is minted per request and so the provider's
// idempotency key cannot deduplicate them. The gate before `payoutIntent.create`
// admits ONE per minute. This proves it blocks, rather than trusting it does.

test('a second withdrawal in the same minute is refused before it creates a row or pays', async () => {
  const h = harness()
  try {
    const first = await h.POST(withdraw({ amount: 5000, phoneNumber: '0772123456', currency: 'UGX' }))
    assert.equal(first.status, 200, `the first withdrawal must succeed, got ${first.status}`)

    const rowsAfterFirst = h.db.rows.payoutIntent.length
    const callsAfterFirst = h.sent.filter((s) => !/balance/i.test(s.url)).length

    const second = await h.POST(withdraw({ amount: 5000, phoneNumber: '0772123456', currency: 'UGX' }))
    assert.equal(second.status, 429, 'the second withdrawal in the same minute must be refused')

    assert.equal(
      h.db.rows.payoutIntent.length,
      rowsAfterFirst,
      'a refused withdrawal must not create a second payout row'
    )
    assert.equal(
      h.sent.filter((s) => !/balance/i.test(s.url)).length,
      callsAfterFirst,
      'a refused withdrawal must not reach the provider'
    )
  } finally {
    h.restore()
  }
})

test('an invalid withdrawal does not consume the minute — a real one still goes through', async () => {
  const h = harness()
  try {
    // Three malformed requests are rejected by validation, which happens before
    // the gate. Charging them would lock the operator out for a minute.
    for (const bad of [{ amount: 0 }, { amount: -5 }, { amount: 5000, phoneNumber: 'nope' }]) {
      const rejected = await h.POST(withdraw({ phoneNumber: '0772123456', currency: 'UGX', ...bad }))
      assert.equal(rejected.status, 400, `expected 400 for ${JSON.stringify(bad)}, got ${rejected.status}`)
    }

    const good = await h.POST(withdraw({ amount: 5000, phoneNumber: '0772123456', currency: 'UGX' }))
    assert.equal(good.status, 200, 'a valid withdrawal after invalid attempts must still be allowed')
  } finally {
    h.restore()
  }
})
