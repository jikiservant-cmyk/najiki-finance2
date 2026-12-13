/**
 * Per-tenant OUTBOUND webhook signing secrets.
 *
 * WHY THIS EXISTS
 * ---------------
 * `Application.webhookSecretEncrypted` is one secret per application, and an
 * application holds many tenants — 24 under `school`, 11 under `church`, 2 under
 * `sacco` in production. One key signed every tenant's notifications, so the
 * secret given to one SACCO's deployment also signed notifications the other
 * SACCO's deployment verified.
 *
 * There is no payload field that can fix this: a signature is only as scoped as
 * the key behind it. The fix is a per-tenant key, and the properties worth
 * proving are the ones a mistake would hide:
 *
 *   • a tenant secret is used INSTEAD of the application secret, never as an
 *     extra candidate (offering both would leave the shared key valid);
 *   • a tenant with no secret keeps working on the application secret, and says
 *     so, because every existing tenant is in that state today;
 *   • a tenant secret that will not decrypt refuses rather than falling back —
 *     falling back would silently re-share the key the operator was scoping;
 *   • two tenants with their own secrets produce signatures neither can verify
 *     with the other's key.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { loadTsModule, srcPath } from './helpers/ts-load.ts'
import { buildNotificationHeaders } from '../src/lib/notification-signature.ts'

const APP_SECRET = 'app-shared-webhook-secret-0001'
const KUN_SECRET = 'kun-secret-webhook-000000000001'
const LUN_SECRET = 'lun-secret-webhook-000000000002'

/** Fresh instances so `encrypt`/`decrypt` share one dev key. */
function loadSigning() {
  const encryption = loadTsModule<any>(srcPath('lib/encryption.ts'), {})
  const mod = loadTsModule<any>('src/lib/outbound-signing.ts', {
    [srcPath('lib/encryption.ts')]: encryption,
  })
  return { mod, encryption }
}

/** Verify a signature the way a partner does, with a chosen key. */
function verifies(payload: string, headers: Record<string, string>, secret: string): boolean {
  const sig = headers['X-Najiki-Signature'] ?? headers['x-najiki-signature']
  const ts = headers['X-Najiki-Timestamp'] ?? headers['x-najiki-timestamp']
  if (!sig || !ts) return false
  const expected = crypto.createHmac('sha256', secret).update(`${ts}.${payload}`).digest('hex')
  return sig === `t=${ts},v=${expected}`
}

test('a tenant with its own secret signs with it, and the application secret does NOT verify', () => {
  const { mod, encryption } = loadSigning()
  const resolution = mod.resolveOutboundSigningSecrets({
    tenant: { id: 't_kun', code: 'kun-sac', webhookSecretEncrypted: encryption.encrypt(KUN_SECRET) },
    application: { code: 'sacco', webhookSecretEncrypted: encryption.encrypt(APP_SECRET), apiKey: null },
  })

  assert.equal(resolution.source, 'tenant')
  assert.equal(resolution.primary, KUN_SECRET)
  assert.deepEqual(
    resolution.fallbacks,
    [],
    'no fallback may be offered: another valid key would leave the shared secret usable'
  )

  const payload = JSON.stringify({ reference: 'SACCO-DEP-1', status: 'success' })
  const headers = buildNotificationHeaders(resolution.primary, payload, 1_700_000_000_000)
  assert.equal(verifies(payload, headers, KUN_SECRET), true, 'the tenant key verifies its own notification')
  assert.equal(
    verifies(payload, headers, APP_SECRET),
    false,
    'the application-wide secret must NOT verify a tenant-scoped notification'
  )
})

test('two tenants with their own secrets cannot verify each other\'s signatures', () => {
  const { mod, encryption } = loadSigning()
  const application = { code: 'sacco', webhookSecretEncrypted: encryption.encrypt(APP_SECRET), apiKey: null }
  const kun = mod.resolveOutboundSigningSecrets({
    tenant: { id: 't_kun', code: 'kun-sac', webhookSecretEncrypted: encryption.encrypt(KUN_SECRET) },
    application,
  })
  const lun = mod.resolveOutboundSigningSecrets({
    tenant: { id: 't_lun', code: 'lun-sac', webhookSecretEncrypted: encryption.encrypt(LUN_SECRET) },
    application,
  })

  const payload = JSON.stringify({ reference: 'SACCO-OUT-1', status: 'success' })
  const kunHeaders = buildNotificationHeaders(kun.primary, payload, 1_700_000_000_000)

  assert.equal(verifies(payload, kunHeaders, KUN_SECRET), true)
  assert.equal(verifies(payload, kunHeaders, LUN_SECRET), false, 'sibling tenant must not verify')
  assert.equal(verifies(payload, kunHeaders, APP_SECRET), false, 'nor the shared application secret')
})

test('a tenant with NO secret still signs with the application secret, and says so', () => {
  const { mod, encryption } = loadSigning()
  const resolution = mod.resolveOutboundSigningSecrets({
    tenant: { id: 't_kun', code: 'kun-sac', webhookSecretEncrypted: null },
    application: { code: 'sacco', webhookSecretEncrypted: encryption.encrypt(APP_SECRET), apiKey: null },
  })

  assert.equal(resolution.source, 'application', 'every existing tenant is in this state; it must keep working')
  assert.equal(resolution.primary, APP_SECRET)
  assert.ok(
    resolution.warnings.some((w) => /has no signing secret of its own/.test(w) && /shares/.test(w)),
    `the shared-key use must be logged, got: ${JSON.stringify(resolution.warnings)}`
  )
})

/**
 * Seal `text` under a key this process provably does not hold.
 *
 * Why not just load the encryption module a second time: it derives its key
 * from `process.env.APP_ENCRYPTION_KEY`, so with a valid key exported (as CI
 * does) both instances use the SAME key and the ciphertext decrypts fine. That
 * made this test pass locally only because the shell had no key at all and each
 * module instance fell back to its own random dev key — a test that depended on
 * an environment variable being *absent*. Deriving the key here makes the
 * ciphertext foreign in every environment.
 */
function sealWithForeignKey(text: string): string {
  const key = crypto.createHash('sha256').update('a-key-this-process-does-not-hold').digest()
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const enc = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
  return `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${enc.toString('hex')}`
}

test('a tenant secret that will not decrypt refuses instead of falling back', () => {
  const { mod } = loadSigning()
  // Sealed with a key this process does not hold — the shape of a rotated
  // APP_ENCRYPTION_KEY. Falling back would silently re-share a key the operator
  // deliberately scoped, so resolution must stop.
  const resolution = mod.resolveOutboundSigningSecrets({
    tenant: {
      id: 't_kun',
      code: 'kun-sac',
      webhookSecretEncrypted: sealWithForeignKey(KUN_SECRET),
    },
    application: { code: 'sacco', webhookSecretEncrypted: null, apiKey: 'app_api_key_should_not_be_used' },
  })

  assert.equal(resolution.source, 'none')
  assert.equal(resolution.primary, null, 'a broken tenant secret must not degrade to the shared secret')
  assert.deepEqual(resolution.fallbacks, [])
  assert.ok(
    resolution.warnings.some((w) => /cannot be decrypted/.test(w)),
    `the refusal must be logged, got: ${JSON.stringify(resolution.warnings)}`
  )
})

test('no secret anywhere resolves to nothing, so the sender refuses', () => {
  const { mod } = loadSigning()
  const resolution = mod.resolveOutboundSigningSecrets({
    tenant: { id: 't_kun', code: 'kun-sac', webhookSecretEncrypted: null },
    application: { code: 'sacco', webhookSecretEncrypted: null, apiKey: null },
  })
  assert.equal(resolution.source, 'none')
  assert.equal(resolution.primary, null)
  assert.ok(resolution.warnings.some((w) => /must refuse to send/.test(w)))
})

test('generateTenantWebhookSecret produces a distinct, prefixed secret every time', () => {
  const { mod } = loadSigning()
  const a = mod.generateTenantWebhookSecret()
  const b = mod.generateTenantWebhookSecret()
  assert.match(a, /^njk_whsec_[A-Za-z0-9_-]{40,}$/)
  assert.notEqual(a, b)
})

test('a retried notification re-signs with the tenant key, not the shared application key', async () => {
  // The retry worker re-resolves the secret from the row it just loaded. If the
  // tenant does not travel with that row, the second attempt silently downgrades
  // to the application-wide secret — so the first attempt and the retry of the
  // same notification would be verifiable by different keys, and the sharing
  // this feature exists to stop comes back on retry.
  const { mod, encryption } = loadSigning()
  const payload = JSON.stringify({ reference: 'SACCO-DEP-RETRY', status: 'success' })

  const withTenant = mod.resolveOutboundSigningSecrets({
    tenant: { id: 't_kun', code: 'kun-sac', webhookSecretEncrypted: encryption.encrypt(KUN_SECRET) },
    application: { code: 'sacco', webhookSecretEncrypted: encryption.encrypt(APP_SECRET), apiKey: null },
  })
  const withoutTenant = mod.resolveOutboundSigningSecrets({
    tenant: null,
    application: { code: 'sacco', webhookSecretEncrypted: encryption.encrypt(APP_SECRET), apiKey: null },
  })

  const retryHeaders = buildNotificationHeaders(withTenant.primary, payload, 1_700_000_000_000)
  assert.equal(verifies(payload, retryHeaders, KUN_SECRET), true)
  assert.equal(
    verifies(payload, retryHeaders, String(withoutTenant.primary)),
    false,
    'the degraded (tenant-less) resolution must not verify a tenant-signed retry'
  )
})

test('PENTEST: a tenant with no secret cannot borrow a sibling\'s', () => {
  // The core boundary, stated as an attack: kun has no secret, lun has one. The
  // resolution for kun must contain nothing lun's key can verify — no primary,
  // no fallback, no "try the sibling".
  const { mod, encryption } = loadSigning()
  const resolution = mod.resolveOutboundSigningSecrets({
    tenant: { id: 't_kun', code: 'kun-sac', webhookSecretEncrypted: null },
    application: { code: 'sacco', webhookSecretEncrypted: null, apiKey: null },
  })

  assert.equal(resolution.primary, null, 'a tenant with no secret must not borrow one')
  assert.deepEqual(resolution.fallbacks, [], 'no candidate may be offered')

  // Sign lun's secret over the same payload: kun's (empty) resolution must not
  // verify it, and lun's signature must not verify under kun's material.
  const payload = JSON.stringify({ reference: 'SACCO-DEP-SHARED' })
  const lunHeaders = buildNotificationHeaders(LUN_SECRET, payload, 1_700_000_000_000)
  assert.equal(verifies(payload, lunHeaders, KUN_SECRET), false)
  assert.equal(verifies(payload, lunHeaders, LUN_SECRET), true)
})

test('PENTEST: an empty or whitespace tenant secret is not treated as a valid key', () => {
  const { mod, encryption } = loadSigning()
  for (const junk of ['', '   ', '\n\t']) {
    const resolution = mod.resolveOutboundSigningSecrets({
      tenant: { id: 't_kun', code: 'kun-sac', webhookSecretEncrypted: encryption.encrypt(junk) },
      application: { code: 'sacco', webhookSecretEncrypted: encryption.encrypt(APP_SECRET), apiKey: null },
    })
    assert.notEqual(resolution.source, 'tenant', 'an empty decrypted value is not a secret')
    // It warns and degrades to the application secret — acceptable, documented,
    // and logged; what must not happen is signing with an empty key, which
    // `buildNotificationHeaders` would treat as "no secret" and send unsigned.
    assert.ok(String(resolution.primary ?? '').trim().length > 0)
  }
})

test('PENTEST: a tenant secret is never offered as another tenant\'s fallback', () => {
  const { mod, encryption } = loadSigning()
  // lun has no secret; kun does. Resolving for lun must not surface kun's key.
  const lun = mod.resolveOutboundSigningSecrets({
    tenant: { id: 't_lun', code: 'lun-sac', webhookSecretEncrypted: null },
    application: { code: 'sacco', webhookSecretEncrypted: encryption.encrypt(APP_SECRET), apiKey: null },
  })
  assert.equal(lun.primary, APP_SECRET)
  assert.ok(
    !lun.fallbacks.includes(KUN_SECRET),
    `a sibling's secret leaked into the fallback list: ${JSON.stringify(lun.fallbacks)}`
  )
  assert.equal(lun.source, 'application')
})

test('PENTEST: the shared-key notice fires once per tenant, not once per notification', () => {
  // Operational, not cryptographic — but a warning that fires on every delivery
  // is worse than no warning: at production volume it drowns the log it exists
  // to appear in. The risk does not change by repeating the message.
  const { mod, encryption } = loadSigning()
  mod.resetOutboundSigningWarnings?.()

  const application = { code: 'sacco', webhookSecretEncrypted: encryption.encrypt(APP_SECRET), apiKey: null }
  const tenant = { id: 't_kun', code: 'kun-sac', webhookSecretEncrypted: null }

  let first = 0
  for (let i = 0; i < 25; i++) {
    first += mod.resolveOutboundSigningSecrets({ tenant, application }).warnings.length
  }
  assert.equal(first, 1, `expected one notice for 25 deliveries, got ${first}`)

  // A different tenant is a different fact and must still be reported.
  const sibling = mod.resolveOutboundSigningSecrets({
    tenant: { id: 't_lun', code: 'lun-sac', webhookSecretEncrypted: null },
    application,
  })
  assert.equal(sibling.warnings.length, 1, 'each tenant gets its own notice')

  // And the signing behaviour is unchanged by the memo.
  assert.equal(sibling.source, 'application')
  assert.equal(sibling.primary, APP_SECRET)
})

test('PENTEST: the once-per-tenant memo cannot be exhausted by attacker-supplied names', () => {
  // The memo is keyed by tenant id/code. An unbounded Set keyed on
  // attacker-influenceable strings is a slow memory leak, so it is capped.
  const { mod, encryption } = loadSigning()
  mod.resetOutboundSigningWarnings?.()
  const application = { code: 'sacco', webhookSecretEncrypted: encryption.encrypt(APP_SECRET), apiKey: null }

  for (let i = 0; i < 3000; i++) {
    mod.resolveOutboundSigningSecrets({
      tenant: { id: `t_${i}`, code: `tenant-${i}`, webhookSecretEncrypted: null },
      application,
    })
  }
  // No assertion on private state; the point is that this completes without
  // unbounded growth and the resolver still behaves correctly afterwards.
  const after = mod.resolveOutboundSigningSecrets({
    tenant: { id: 't_final', code: 'final', webhookSecretEncrypted: null },
    application,
  })
  assert.equal(after.source, 'application')
  assert.equal(after.primary, APP_SECRET)
})
