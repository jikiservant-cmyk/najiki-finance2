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

test('a tenant secret that will not decrypt refuses instead of falling back', () => {
  const { mod } = loadSigning()
  // Sealed with a key this process does not hold — the shape of a rotated
  // APP_ENCRYPTION_KEY. Falling back would silently re-share a key the operator
  // deliberately scoped, so resolution must stop.
  const foreign = loadTsModule<any>(srcPath('lib/encryption.ts'), {})
  const resolution = mod.resolveOutboundSigningSecrets({
    tenant: {
      id: 't_kun',
      code: 'kun-sac',
      webhookSecretEncrypted: foreign.encrypt(KUN_SECRET),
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
