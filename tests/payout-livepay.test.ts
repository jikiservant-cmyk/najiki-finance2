/**
 * The LivePay disbursement adapter.
 *
 * `send-money` is the only place in this codebase where a bug sends real money
 * to the wrong place, so the wire format is asserted field by field against the
 * provider's documented request rather than by shape:
 *
 *   POST {baseUrl}/api/send-money
 *   Authorization: Bearer <account api key>
 *   { accountNumber, phoneNumber, amount, currency, reference, description }
 *   → { success, message, reference, internal_reference }
 *
 * The error mapping matters just as much. Every branch below decides whether the
 * caller may release the wallet debit:
 *
 *   • definitive failure → LivePay was never contacted → debit may be reversed;
 *   • ambiguous (timeout after the request was written, 5xx, 2xx without an id)
 *     → money may have moved → the debit must stay and the payout reconciled.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTsModule } from './helpers/ts-load.ts'

type FetchCall = { url: string; init: RequestInit }

function loadAdapter(handler: (call: FetchCall) => Promise<Response> | Response) {
  const calls: FetchCall[] = []

  // The adapter talks through `livePayFetch`, whose default (no proxy
  // configured) is `globalThis.fetch` — so the socket is swapped, never the
  // module. The real provider class, the real payload builder and the real error
  // mapping stay in play.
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

  return {
    provider,
    calls,
    restore: () => {
      globalThis.fetch = originalFetch
    },
  }
}

const sendArgs = {
  amount: 20000,
  currency: 'UGX',
  phoneNumber: '0772 123 456',
  reference: 'SACCO-OUT-ABC123',
  description: 'Savings withdrawal',
  idempotencyKey: 'idem-payout-0001',
}

test('livepay payout: sends the documented /api/send-money payload', async () => {
  const { provider, calls, restore } = loadAdapter(() =>
    Response.json(
      {
        success: true,
        message: 'Payment request in progress.',
        reference: 'SACCO-OUT-ABC123',
        internal_reference: '550e8400-e29b-41d4-a716-446655440002',
      },
      { status: 200 }
    )
  )

  try {
    const result = await provider.sendPayout(sendArgs)

    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://livepay.example/api/send-money')
    assert.equal(calls[0].init.method, 'POST')

    const headers = calls[0].init.headers as Record<string, string>
    assert.equal(headers.Authorization, 'Bearer lp_test_key')
    assert.equal(headers['Content-Type'], 'application/json')
    // The provider honours Idempotency-Key; forwarding it is what stops a
    // retried withdrawal from paying the recipient twice at the rail level.
    assert.equal(headers['Idempotency-Key'], 'idem-payout-0001')

    const body = JSON.parse(String(calls[0].init.body))
    assert.deepEqual(body, {
      accountNumber: 'LP2305443309',
      phoneNumber: '256772123456',
      amount: 20000,
      currency: 'UGX',
      reference: 'SACCO-OUT-ABC123',
      description: 'Savings withdrawal',
    })

    assert.equal(result.success, true)
    assert.equal(result.status, 'processing')
    assert.equal(result.providerPayoutId, '550e8400-e29b-41d4-a716-446655440002')
    assert.equal(result.ambiguous, false)
  } finally {
    restore()
  }
})

test('livepay payout: a 4xx rejection is a definite failure, safe to reverse', async () => {
  const { provider, restore } = loadAdapter(() =>
    Response.json({ success: false, message: 'Recipient not registered' }, { status: 400 })
  )
  try {
    const result = await provider.sendPayout(sendArgs)
    assert.equal(result.success, false)
    assert.equal(result.status, 'failed')
    assert.equal(result.ambiguous, false, 'a 4xx means LivePay did not move money')
    assert.equal(result.failureReason, 'Recipient not registered')
  } finally {
    restore()
  }
})

test('livepay payout: a 5xx is ambiguous — money may have moved', async () => {
  const { provider, restore } = loadAdapter(() =>
    Response.json({ success: false, message: 'Gateway error' }, { status: 502 })
  )
  try {
    const result = await provider.sendPayout(sendArgs)
    assert.equal(result.status, 'processing')
    assert.equal(result.ambiguous, true)
  } finally {
    restore()
  }
})

test('livepay payout: 429 is ambiguous, not a rejection', async () => {
  const { provider, restore } = loadAdapter(() =>
    Response.json({ success: false, message: 'Too many requests' }, { status: 429 })
  )
  try {
    const result = await provider.sendPayout(sendArgs)
    assert.equal(result.status, 'processing')
    assert.equal(result.ambiguous, true)
  } finally {
    restore()
  }
})

test('livepay payout: a 2xx without an internal_reference is ambiguous', async () => {
  // Accepted but unidentifiable: money is moving and we have no handle on it.
  // This must never be reported as a plain success.
  const { provider, restore } = loadAdapter(() =>
    Response.json({ success: true, message: 'Accepted' }, { status: 200 })
  )
  try {
    const result = await provider.sendPayout(sendArgs)
    assert.equal(result.success, true)
    assert.equal(result.providerPayoutId, undefined)
    assert.equal(result.ambiguous, true)
    assert.match(String(result.failureReason), /internal_reference/)
  } finally {
    restore()
  }
})

test('livepay payout: a network error/timeout is ambiguous', async () => {
  const { provider, restore } = loadAdapter(() => {
    const err: any = new Error('The operation was aborted due to timeout')
    err.name = 'TimeoutError'
    throw err
  })
  try {
    const result = await provider.sendPayout(sendArgs)
    assert.equal(result.success, false)
    assert.equal(result.status, 'processing')
    assert.equal(result.ambiguous, true)
  } finally {
    restore()
  }
})

test('livepay payout: a non-JSON 4xx is a definite failure, a non-JSON 5xx is ambiguous', async () => {
  const four = loadAdapter(() => new Response('<html>Bad request</html>', { status: 400 }))
  try {
    const result = await four.provider.sendPayout(sendArgs)
    assert.equal(result.status, 'processing')
    assert.equal(result.ambiguous, false)
  } finally {
    four.restore()
  }

  const five = loadAdapter(() => new Response('<html>Internal error</html>', { status: 500 }))
  try {
    const result = await five.provider.sendPayout(sendArgs)
    assert.equal(result.status, 'processing')
    assert.equal(result.ambiguous, true)
  } finally {
    five.restore()
  }
})

test('livepay payout: references are sanitised and capped at the provider limit', async () => {
  const { provider, calls, restore } = loadAdapter(() =>
    Response.json({ success: true, internal_reference: 'LP_1' }, { status: 200 })
  )
  try {
    await provider.sendPayout({
      ...sendArgs,
      reference: 'A reference with spaces and a very long tail that exceeds thirty characters',
    })
    const body = JSON.parse(String(calls[0].init.body))
    assert.equal(body.reference.includes(' '), false)
    assert.ok(body.reference.length <= 30)
  } finally {
    restore()
  }
})

test('livepay payout: status polling reuses /api/transaction-status keyed by our reference', async () => {
  const { provider, calls, restore } = loadAdapter(() =>
    Response.json(
      {
        success: true,
        status: 'Success',
        reference: 'SACCO-OUT-ABC123',
        internal_reference: 'LP_PAYOUT_1',
        amount: 20000,
        currency: 'UGX',
      },
      { status: 200 }
    )
  )
  try {
    const result = await provider.checkPayoutStatus('SACCO-OUT-ABC123', 'UGX')
    assert.equal(calls[0].url.startsWith('https://livepay.example/api/transaction-status?'), true)
    const url = new URL(calls[0].url)
    assert.equal(url.searchParams.get('accountNumber'), 'LP2305443309')
    assert.equal(url.searchParams.get('reference'), 'SACCO-OUT-ABC123')
    assert.equal(url.searchParams.get('currency'), 'UGX')
    assert.equal(result.status, 'success')
    assert.equal(result.amount, 20000)
  } finally {
    restore()
  }
})

test('livepay payout: a disbursement webhook is parsed with direction=payout', async () => {
  const { provider, restore } = loadAdapter(() => Response.json({}, { status: 200 }))
  try {
    const parsed = await provider.parseWebhookPayload({
      status: 'Success',
      type: 'disbursement',
      customer_reference: 'SACCO-OUT-ABC123',
      internal_reference: 'LP_PAYOUT_1',
      amount: 20000,
      currency: 'UGX',
      msisdn: '256772123456',
    })
    assert.equal(parsed.direction, 'payout')
    assert.equal(parsed.reference, 'SACCO-OUT-ABC123')
    assert.equal(parsed.providerPaymentId, 'LP_PAYOUT_1')
    assert.equal(parsed.status, 'success')
  } finally {
    restore()
  }
})

test('livepay payout: a collection webhook still parses as before (direction absent or collection)', async () => {
  const { provider, restore } = loadAdapter(() => Response.json({}, { status: 200 }))
  try {
    const legacy = await provider.parseWebhookPayload({
      status: 'Success',
      customer_reference: 'CHURCH-PAY-1',
      internal_reference: 'LP_1',
      amount: 5000,
      charge: 150,
      currency: 'UGX',
    })
    assert.equal(legacy.direction, undefined)
    assert.equal(legacy.status, 'success')
    assert.equal(legacy.charge, 150)

    const typed = await provider.parseWebhookPayload({
      status: 'Success',
      type: 'collection',
      customer_reference: 'CHURCH-PAY-1',
      internal_reference: 'LP_1',
    })
    assert.equal(typed.direction, 'collection')
  } finally {
    restore()
  }
})
