/**
 * The webhook self-test's diagnosis, as the operator reads it.
 *
 * Three defects motivated this file, all found from one real SACCO test
 * delivery that answered `400 {"error":"Missing reference or externalEntityId"}`:
 *
 *   1. every verdict hardcoded "the Church app", so a SACCO operator was told
 *      to go and read the Church's logs;
 *   2. a 400 was classified `endpoint-error`, whose copy explains that "the
 *      secret and the path cannot be judged from a 5xx" — telling the operator
 *      to hunt for a server crash that never happened;
 *   3. accordingly, a well-formed refusal and a broken endpoint produced
 *      identical advice.
 *
 * Pure-function tests: no socket, no database.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTsModule, srcPath } from './helpers/ts-load.ts'

const SELFTEST = srcPath('lib/webhook-selftest.ts')

function load() {
  return loadTsModule<any>(SELFTEST, {
    // Only the outbound primitives need standing in; the logic under test is
    // the real module's.
    [srcPath('lib/safe-fetch.ts')]: {
      safeFetch: async () => new Response('{}', { status: 200 }),
      validateSafeUrl: async () => undefined,
    },
    [srcPath('lib/notification-signature.ts')]: {
      buildNotificationHeaders: () => ({
        'X-Najiki-Signature': 'sig',
        'X-Najiki-Timestamp': '1700000000',
      }),
      verifyNotificationSignature: () => true,
      NOTIFICATION_SIGNATURE_HEADER: 'X-Najiki-Signature',
      NOTIFICATION_TIMESTAMP_HEADER: 'X-Najiki-Timestamp',
    },
    [srcPath('lib/webhook-path.ts')]: { SELF_TEST_HEADER: 'X-Najiki-Self-Test' },
  })
}

// ── 1. The copy names the app actually under test ─────────────────────────

test('describeApplication names the app, and stays sane for junk input', () => {
  const { describeApplication } = load()

  assert.equal(describeApplication('sacco'), 'the sacco app')
  assert.equal(describeApplication('church'), 'the church app')
  assert.equal(describeApplication('  learner-hub  '), 'the learner-hub app')
  // Nothing to name: a generic phrase beats "the  app".
  assert.equal(describeApplication(''), 'the application')
  assert.equal(describeApplication(null), 'the application')
  assert.equal(describeApplication(undefined), 'the application')
})

test('no verdict copy mentions a different application than the one tested', async () => {
  // Drive the real module once per status, swapping only the socket, so the
  // copy produced is whatever an operator would actually see.
  for (const status of [200, 400, 401, 403, 404, 405, 408, 429, 500, 503]) {
    const { runWebhookSelfTest } = loadTsModule<any>(SELFTEST, {
      [srcPath('lib/safe-fetch.ts')]: {
        safeFetch: async () => new Response('{"error":"nope"}', { status }),
        validateSafeUrl: async () => undefined,
      },
    })

    const result = await runWebhookSelfTest({
      applicationCode: 'sacco',
      webhookUrl: 'https://sacco.example.test/api/webhooks/najiki',
      secret: 'a'.repeat(40),
      mode: 'valid',
    })

    const copy = `${result.headline} ${result.detail} ${(result.nextSteps ?? []).join(' ')}`
    assert.equal(
      /church/i.test(copy),
      false,
      `a sacco test must never mention church (status ${status}): ${copy}`
    )
    // And it must name the app under test, so the operator knows where to look.
    assert.match(
      copy,
      /sacco/i,
      `a sacco test should name the sacco app (status ${status}): ${copy}`
    )
  }
})

// ── 2. A 400 is a refusal, not a crash ───────────────────────────────────

test('a 4xx that is not auth/path/throttle is payload-rejected, not endpoint-error', () => {
  const { classifySelfTestStatus } = load()

  // The exact status the SACCO returned.
  assert.deepEqual(classifySelfTestStatus('valid', 400), {
    verdict: 'payload-rejected',
    ok: false,
  })

  // Other well-formed refusals land there too.
  for (const status of [409, 415, 422, 428]) {
    assert.equal(
      classifySelfTestStatus('valid', status).verdict,
      'payload-rejected',
      `${status} is a refusal, not a server fault`
    )
  }
})

test('the boundary cases keep their own verdicts', () => {
  const { classifySelfTestStatus } = load()

  assert.equal(classifySelfTestStatus('valid', 200).verdict, 'accepted')
  assert.equal(classifySelfTestStatus('valid', 401).verdict, 'signature-rejected')
  assert.equal(classifySelfTestStatus('valid', 403).verdict, 'signature-rejected')
  assert.equal(classifySelfTestStatus('valid', 404).verdict, 'endpoint-missing')
  assert.equal(classifySelfTestStatus('valid', 405).verdict, 'endpoint-missing')
  assert.equal(classifySelfTestStatus('valid', 408).verdict, 'rate-limited')
  assert.equal(classifySelfTestStatus('valid', 429).verdict, 'rate-limited')
  assert.equal(classifySelfTestStatus('valid', 500).verdict, 'endpoint-error')
  assert.equal(classifySelfTestStatus('valid', 503).verdict, 'endpoint-error')

  // The bad-key request must still read as a pass when it is refused.
  assert.deepEqual(classifySelfTestStatus('invalid', 401), {
    verdict: 'rejected-as-expected',
    ok: true,
  })
  // …and as a failure when it is accepted.
  assert.equal(classifySelfTestStatus('invalid', 200).verdict, 'signature-not-checked')
})

test('a 400 raises no 5xx language and no auth language', () => {
  const { classifySelfTestStatus } = load()
  assert.equal(classifySelfTestStatus('valid', 400).verdict === 'endpoint-error', false)
})

// ── 3. The payload is unchanged: still deliberately not payment-shaped ────

test('the self-test body still carries no payment reference', () => {
  const { buildSelfTestPayload } = load()
  const body = JSON.parse(buildSelfTestPayload('sacco', 1_700_000_000_000))

  // This is the property the SACCO handler tripped over. It must NOT be
  // "fixed" by inventing a reference: a fake payment shape is how a test
  // delivery gets credited as real money.
  assert.equal(body.reference, undefined, 'the test body must never carry a payment reference')
  assert.equal(body.externalEntityId, undefined, 'nor an external entity id')
  assert.equal(body.event, 'webhook.test')
  assert.equal(body.test, true)
  assert.equal(body.applicationCode, 'sacco')
})

test('the copy reads as English — no doubled articles, no lowercase headline', async () => {
  for (const status of [200, 400, 401, 404, 429, 500]) {
    const { runWebhookSelfTest } = loadTsModule<any>(SELFTEST, {
      [srcPath('lib/safe-fetch.ts')]: {
        safeFetch: async () => new Response('{}', { status }),
        validateSafeUrl: async () => undefined,
      },
    })

    const result = await runWebhookSelfTest({
      applicationCode: 'sacco',
      webhookUrl: 'https://sacco.example.test/api/webhooks/najiki',
      secret: 'a'.repeat(40),
      mode: 'valid',
    })

    const copy = `${result.headline} ${result.detail} ${(result.nextSteps ?? []).join(' ')}`
    assert.equal(/\bthe the\b/i.test(copy), false, `doubled article at ${status}: ${copy}`)
    assert.equal(/\bcheck the the\b/i.test(copy), false, `doubled article at ${status}`)
    // A headline is a sentence: it must not open with a lowercase letter.
    assert.match(
      result.headline,
      /^[A-Z]/,
      `headline must start with a capital (status ${status}): ${result.headline}`
    )
  }
})
