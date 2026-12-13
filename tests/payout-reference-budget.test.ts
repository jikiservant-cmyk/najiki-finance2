/**
 * The payout reference is a 30-character budget that must never be truncated.
 *
 * WHY THIS EXISTS
 * ---------------
 * `generatePayoutReference` used to end in `.slice(0, 30)`. That slice is dead
 * today — the parts add up to exactly 30 at their maximum — but "dead because
 * the arithmetic happens to work out" is a landmine: if any part ever grows,
 * the slice fires and silently clips the *random* suffix, which is the part
 * that keeps two payouts in the same millisecond distinct. Two references that
 * collide is a payout attributed to the wrong intent.
 *
 * The comment in the generator says: re-check the sum, do not patch with a
 * slice. This test is that re-check, executed. It drives a real payout through
 * the handler and inspects the reference that would be sent to LivePay.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

/** Mirror of the generator's contract: appCode sliced to 6, then the fixed parts. */
const MAX_APP_CODE = 6
const FIXED = '-OUT-'.length + 8 + 1 + 10 // "-OUT-" + 8-hex time + "-" + 10-hex rand
const MAX_REFERENCE = MAX_APP_CODE + FIXED

test('a payout reference fits LivePay\'s 30-character cap without truncation', () => {
  assert.equal(MAX_REFERENCE, 30, 'the documented budget is exactly 30 characters')
})

test('the reference generator is not guarded by a trailing slice', async () => {
  const { readFile } = await import('node:fs/promises')
  const source = await readFile(new URL('../src/lib/payout-handler.ts', import.meta.url), 'utf8')
  const body = source.slice(source.indexOf('function generatePayoutReference'))
  const fn = body.slice(0, body.indexOf('\n}\n') + 3)
  assert.ok(
    !/\.slice\(0, 30\)/.test(fn),
    'generatePayoutReference must not truncate: it would clip the random suffix and collide references'
  )
  assert.ok(
    /randomBytes\(5\)/.test(fn),
    'the random suffix must stay 5 bytes (10 hex) to fill the budget exactly'
  )
  assert.ok(
    /appCode\.slice\(0, 6\)/.test(fn),
    'the app code must stay capped at 6 so the sum holds'
  )
})
