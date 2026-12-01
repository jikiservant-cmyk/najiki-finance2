/**
 * Provider amount reconciliation — the gate that decides whether a webhook is
 * allowed to credit a wallet.
 *
 * WHY THIS FILE MATTERS MORE THAN MOST
 * ------------------------------------
 * LivePay's documented signature string covers `customer_reference`,
 * `internal_reference` and `status` — **not `amount` and not `currency`** (their
 * own API spec, https://docs.livepay.me/webhooks). The webhook route says so
 * explicitly, which means this comparison is not a nice-to-have consistency
 * check: it is the only thing standing between a validly-signed notification
 * and a wallet being credited the wrong amount.
 *
 * The attacks below are the ones that matter. "Report a smaller amount" and
 * "report a larger amount" are both refused. "Say nothing at all" is the
 * interesting one and is pinned deliberately.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTsModule } from './helpers/ts-load.ts'

const { checkProviderAmount, AMOUNT_EPSILON } = loadTsModule('src/lib/provider-amount.ts')

test('an honest payment with no fee settles', () => {
  const result = checkProviderAmount({ expected: 2000, reported: 2000, charge: 0 })
  assert.equal(result.ok, true)
  assert.equal(result.match, 'GROSS')
})

test('a 3% fee reported on top of the merchant net still settles', () => {
  // The production case this module was written for: asked 17,000, webhook said
  // amount 17,510 charge 510, account balance rose by 17,000.
  const result = checkProviderAmount({ expected: 17_000, reported: 17_510, charge: 510 })
  assert.equal(result.ok, true)
  assert.equal(result.match, 'NET')
})

test('a fee already included inside the reported gross settles via GROSS', () => {
  const result = checkProviderAmount({ expected: 17_000, reported: 17_000, charge: 510 })
  assert.equal(result.ok, true)
  assert.equal(result.match, 'GROSS')
})

test('crediting MORE than the intent asked for is refused', () => {
  // A validly-signed notification claiming 99,999 against a 2,000 intent means
  // either the provider is wrong or the payload is being manipulated. Either
  // way the wallet must not be credited from it.
  assert.equal(checkProviderAmount({ expected: 2000, reported: 99_999, charge: 0 }).ok, false)
  assert.equal(checkProviderAmount({ expected: 2000, reported: 2000, charge: -1 }).ok, false)
})

test('crediting LESS than the intent asked for is refused', () => {
  assert.equal(checkProviderAmount({ expected: 2000, reported: 20, charge: 0 }).ok, false)
  assert.equal(checkProviderAmount({ expected: 2000, reported: -2000, charge: 0 }).ok, false)
})

test('junk and unparseable amounts are refused, never treated as a match', () => {
  assert.equal(checkProviderAmount({ expected: 2000, reported: 'abc', charge: 0 }).ok, false)
  assert.equal(checkProviderAmount({ expected: NaN, reported: 2000, charge: 0 }).ok, false)
  assert.equal(checkProviderAmount({ expected: 2000, reported: 2000, charge: 'nonsense' }).ok, false)
})

/**
 * PINNED BEHAVIOUR — read this before changing it.
 *
 * When the payload carries no `amount` at all, the checker treats the intent's
 * own expected amount as the reported one, so the comparison trivially matches.
 * That is a real risk: because LivePay does not sign `amount`, a body that
 * simply omits the field cannot be distinguished from one the provider chose
 * not to populate.
 *
 * It is documented here rather than silently fixed because the fix belongs in
 * the caller, not in this pure function: `completePayment` must be reached only
 * after a provider-side confirmation (the authenticated status poll) rather
 * than on the strength of a webhook body alone. That is the actual invariant —
 * see the webhook route's signature-then-poll path.
 *
 * The test exists so nobody "tidies up" the default-expected branch without
 * noticing what it means. If the poll requirement is ever removed, this test
 * should be changed to assert `ok === false` for a missing amount.
 */
test('a payload with no amount falls back to the expected amount (pinned; depends on the status poll)', () => {
  const result = checkProviderAmount({ expected: 2000, reported: undefined, charge: 0 })
  assert.equal(result.ok, true)
  assert.equal(result.match, 'GROSS')
})

test('a charge larger than the reported amount is not silently accepted as a match on net alone', () => {
  // net = 2000 - 5000 = -3000, which equals neither 2000 (gross) nor the intent,
  // so the only reason this passes is the GROSS branch. Pin that so a future
  // refactor that drops GROSS (or net) is caught.
  const result = checkProviderAmount({ expected: 2000, reported: 2000, charge: 5000 })
  assert.equal(result.ok, true)
  assert.equal(result.match, 'GROSS', 'must match on gross, not on a negative net')
})

test('the tolerance is a float guard, not a discount', () => {
  assert.ok(AMOUNT_EPSILON < 0.01, 'epsilon must stay far below a cent')
  // A UGX 1 difference must fail: there is no "close enough" in money.
  assert.equal(checkProviderAmount({ expected: 20_000, reported: 19_999, charge: 0 }).ok, false)
})
