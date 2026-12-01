/**
 * Reading the live float out of a provider account.
 *
 * The finance page is the only screen in the dashboard that shows money the
 * gateway does not control, so the failure modes here are all *presentational
 * lies* rather than crashes:
 *
 *   • an unreadable balance shown as 0 reads as "the account is empty";
 *   • a transport error thrown instead of returned blanks the whole page;
 *   • a missing `balance` field coerced to 0 looks like a drained account.
 *
 * Every one of those is asserted below. Wire format under test:
 *
 *   GET {baseUrl}/api/check-balance?accountNumber=…&currency=…
 *   Authorization: Bearer <account api key>
 *   → { success, account_number, currency, balance, status }
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTsModule } from './helpers/ts-load.ts'

type FetchCall = { url: string; init: RequestInit }

function loadAdapter(handler: (call: FetchCall) => Promise<Response> | Response) {
  const calls: FetchCall[] = []
  const livepay = loadTsModule<any>('src/lib/providers/livepay.ts')

  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: any, init: any) => {
    const call = { url: String(input), init: init ?? {} }
    calls.push(call)
    return handler(call)
  }) as typeof fetch

  const provider = new livepay.LivePayProvider({
    apiKey: 'lp_test_key',
    accountNo: 'LP2305443309',
    webhookSecret: 'a-16-char-secret-value',
    baseUrl: 'https://livepay.example',
  })

  return { provider, calls, restore: () => (globalThis.fetch = originalFetch) }
}

test('balance: reads the float from the documented endpoint', async () => {
  const { provider, calls, restore } = loadAdapter(() =>
    Response.json({
      success: true,
      account_number: 'LP2305443309',
      currency: 'UGX',
      balance: 1250000,
      status: 'active',
    })
  )

  try {
    const result = await provider.checkBalance('UGX')

    const url = new URL(calls[0].url)
    assert.equal(`${url.origin}${url.pathname}`, 'https://livepay.example/api/check-balance')
    assert.equal(url.searchParams.get('accountNumber'), 'LP2305443309')
    assert.equal(url.searchParams.get('currency'), 'UGX')
    assert.equal((calls[0].init.headers as any).Authorization, 'Bearer lp_test_key')

    assert.equal(result.success, true)
    assert.equal(result.balance, 1250000)
    assert.equal(result.currency, 'UGX')
    assert.equal(result.accountNumber, 'LP2305443309')
    assert.equal(result.status, 'active')
  } finally {
    restore()
  }
})

test('balance: a wrapped { data } body is read like send-money is', async () => {
  const { provider, restore } = loadAdapter(() =>
    Response.json({ success: true, data: { balance: 90000, currency: 'UGX', account_number: 'LP1' } })
  )

  try {
    const result = await provider.checkBalance('UGX')
    assert.equal(result.success, true)
    assert.equal(result.balance, 90000)
  } finally {
    restore()
  }
})

test('balance: a response without a balance is null, never zero', async () => {
  const { provider, restore } = loadAdapter(() => Response.json({ success: true, status: 'active' }))

  try {
    const result = await provider.checkBalance('UGX')
    // 0 would read as "the account is empty" on the finance page.
    assert.equal(result.balance, null)
    assert.equal(result.success, false)
    assert.ok(result.failureReason)
  } finally {
    restore()
  }
})

test('balance: an explicit zero balance is reported as a real zero', async () => {
  const { provider, restore } = loadAdapter(() =>
    Response.json({ success: true, account_number: 'LP1', currency: 'UGX', balance: 0, status: 'active' })
  )

  try {
    const result = await provider.checkBalance('UGX')
    assert.equal(result.success, true, '0 is a valid, readable balance')
    assert.equal(result.balance, 0)
  } finally {
    restore()
  }
})

test('balance: a transport failure is returned, not thrown', async () => {
  const { provider, restore } = loadAdapter(() => {
    throw new TypeError('fetch failed')
  })

  try {
    const result = await provider.checkBalance('UGX')
    assert.equal(result.success, false)
    assert.equal(result.balance, null)
    assert.match(String(result.failureReason), /Could not reach LivePay/)
  } finally {
    restore()
  }
})

test('balance: a non-JSON answer does not crash the finance page', async () => {
  const { provider, restore } = loadAdapter(
    () => new Response('<html>gateway error</html>', { status: 502 })
  )

  try {
    const result = await provider.checkBalance('UGX')
    assert.equal(result.success, false)
    assert.equal(result.balance, null)
  } finally {
    restore()
  }
})

test('balance: a provider error body is surfaced verbatim', async () => {
  const { provider, restore } = loadAdapter(() =>
    Response.json({ success: false, message: 'Account suspended' }, { status: 403 })
  )

  try {
    const result = await provider.checkBalance('UGX')
    assert.equal(result.success, false)
    assert.equal(result.failureReason, 'Account suspended')
  } finally {
    restore()
  }
})
