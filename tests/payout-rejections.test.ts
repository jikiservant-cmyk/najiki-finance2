/**
 * `recordPayoutRejection` — the audit write for a refused payout attempt.
 *
 * The contract that matters here is not "it inserts a row". It is that the
 * recorder is incapable of harming the money path:
 *
 *   • a database failure produces `false`, never a throw;
 *   • the phone number is redacted before it is stored;
 *   • oversized and malformed input is truncated rather than rejected;
 *   • a caller gets the same boolean regardless of what it passed.
 *
 * The route-level behaviour (which refusal records what) is covered in
 * `payout-route.test.ts`.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createFakeDb, type Row } from './helpers/fake-db.ts'
import { loadTsModule, srcPath } from './helpers/ts-load.ts'

function loadRecorder(seed: Record<string, Row[]> = {}) {
  const db = createFakeDb({ payoutRejection: [], ...seed })

  const mod = loadTsModule<any>('src/lib/payout-rejections.ts', {
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
  })

  return { mod, db }
}

const baseInput = {
  applicationId: 'app_sacco',
  tenantId: 'tenant_kla',
  tenantCode: 'kun-sac',
  httpStatus: 409,
  code: 'PAYOUT_TENANT_CREDENTIALS_REQUIRED',
  reason: 'PLATFORM_CREDENTIALS_REFUSED',
  detail: 'Tenant "kun-sac" has no disbursement credentials of its own.',
  amount: 5000,
  currency: 'UGX',
  phoneNumber: '256772123456',
  idempotencyKey: 'kunity-payout-abc123',
  credentialSource: 'platform',
  stage: 'payout-handler:credentials-ownership',
}

// ── It writes what it was given ─────────────────────────────────────────────

test('recorder: writes one row with the reason, code and stage intact', async () => {
  const { mod, db } = loadRecorder()

  const ok = await mod.recordPayoutRejection(baseInput)

  assert.equal(ok, true)
  assert.equal(db.rows.payoutRejection.length, 1)

  const row = db.rows.payoutRejection[0]
  assert.equal(row.applicationId, 'app_sacco')
  assert.equal(row.tenantId, 'tenant_kla')
  assert.equal(row.tenantCode, 'kun-sac')
  assert.equal(row.httpStatus, 409)
  assert.equal(row.code, 'PAYOUT_TENANT_CREDENTIALS_REQUIRED')
  assert.equal(row.reason, 'PLATFORM_CREDENTIALS_REFUSED')
  assert.equal(row.credentialSource, 'platform')
  assert.equal(row.stage, 'payout-handler:credentials-ownership')
  assert.equal(Number(row.amount), 5000)
  assert.equal(row.currency, 'UGX')
  assert.equal(row.idempotencyKey, 'kunity-payout-abc123')
})

// ── The phone number must not be stored recognisable ────────────────────────

test('recorder: the destination phone is redacted before storage', async () => {
  const { mod, db } = loadRecorder()

  await mod.recordPayoutRejection(baseInput)

  const stored = db.rows.payoutRejection[0].phoneNumber
  assert.equal(stored, '256***56')
  assert.ok(!String(stored).includes('772123'), 'the subscriber digits must not survive')
})

test('recorder: redactRejectionPhone keeps a diagnostic shape and nothing more', () => {
  const { mod } = loadRecorder()

  assert.equal(mod.redactRejectionPhone('256772123456'), '256***56')
  // A formatted number keeps its own first three characters — the rule is
  // positional, not a claim about which digits those are.
  assert.equal(mod.redactRejectionPhone('+256 772 123 456'), '+25***56')
  assert.equal(mod.redactRejectionPhone(''), null)
  assert.equal(mod.redactRejectionPhone(null), null)
  assert.equal(mod.redactRejectionPhone('123'), '***', 'too short to reveal a fragment')
})

// ── A failure must never propagate ──────────────────────────────────────────

test('recorder: a database failure returns false and does not throw', async () => {
  const failingDb = {
    payoutRejection: {
      create: async () => {
        throw new Error('relation "payout_rejections" does not exist')
      },
    },
  }

  const mod = loadTsModule<any>('src/lib/payout-rejections.ts', {
    [srcPath('lib/db.ts')]: { db: failingDb },
    '@/lib/db': { db: failingDb },
  })

  // The whole point: a caller on the money path awaits this and continues.
  const ok = await mod.recordPayoutRejection(baseInput)
  assert.equal(ok, false)
})

// ── Malformed input is truncated, never rejected ────────────────────────────

test('recorder: oversized and absent fields are normalised, not refused', async () => {
  const { mod, db } = loadRecorder()

  const ok = await mod.recordPayoutRejection({
    ...baseInput,
    tenantCode: 'x'.repeat(500),
    detail: 'y'.repeat(5000),
    idempotencyKey: 'z'.repeat(500),
    amount: Number.NaN,
    currency: 'UGXXXXX',
    stage: 's'.repeat(200),
    tenantId: null,
  })

  assert.equal(ok, true)
  const row = db.rows.payoutRejection[0]
  assert.equal(String(row.tenantCode).length, 191)
  assert.equal(String(row.detail).length, 2000)
  assert.equal(String(row.idempotencyKey).length, 191)
  assert.equal(String(row.stage).length, 64)
  assert.equal(row.currency, 'UGXXXXX'.slice(0, 8))
  assert.equal(row.amount ?? null, null, 'NaN must not reach a numeric column')
  assert.equal(row.tenantId ?? null, null)
})

test('recorder: a refusal with no tenant still records', async () => {
  const { mod, db } = loadRecorder()

  const ok = await mod.recordPayoutRejection({
    applicationId: 'app_sacco',
    tenantCode: 'not-a-real-tenant',
    httpStatus: 404,
    code: 'PAYOUT_UNKNOWN_TENANT',
    reason: 'UNKNOWN_TENANT',
    detail: 'Unknown tenant "not-a-real-tenant".',
  })

  assert.equal(ok, true)
  const row = db.rows.payoutRejection[0]
  assert.equal(row.tenantId ?? null, null)
  assert.equal(row.tenantCode, 'not-a-real-tenant')
  assert.equal(row.reason, 'UNKNOWN_TENANT')
  assert.equal(row.amount ?? null, null)
  assert.equal(row.phoneNumber ?? null, null)
})
