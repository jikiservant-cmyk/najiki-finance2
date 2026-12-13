/**
 * Unencrypted tenant credentials must never be used silently.
 *
 * WHY THIS EXISTS
 * ---------------
 * `tenant_provider_configs.config_json` accepts two shapes: an AES-256-GCM blob
 * under `_encrypted`, and — for rows written before encryption existed — the
 * plaintext object itself. `decodeStoredConfig` returns the plaintext shape
 * as-is, so a row saved before encryption keeps serving live credentials out of
 * a cleartext column indefinitely.
 *
 * lun-sac is exactly that: a September test row whose values are 8/9/22-char
 * placeholders rather than real credentials. The two failure modes are
 * different and both matter:
 *
 *   • a placeholder is accepted as real configuration, so a dead test row looks
 *     like production and can be selected;
 *   • a genuine pre-encryption row keeps working from plaintext, so nobody ever
 *     migrates it.
 *
 * The rule: plaintext is still READ (breaking every legacy row at once would be
 * worse), but it is refused when the value is obviously not a credential, and it
 * warns loudly whenever it is used so the row gets migrated.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createFakeDb, type Row } from './helpers/fake-db.ts'
import { loadTsModule, srcPath } from './helpers/ts-load.ts'

const TENANT_ID = 'tenant_lun'
const PROVIDER_ID = 'prov_livepay'

function plaintextConfig(values: Record<string, unknown>) {
  // The legacy shape verbatim: the credential object with no `_encrypted` key.
  return { ...values }
}

function loadCreds(
  configJson: any,
  options: { providerEnv?: boolean; encryption?: any } = {}
) {
  const db = createFakeDb({
    tenantProviderConfig: [
      {
        id: 'cfg_1',
        tenantId: TENANT_ID,
        providerId: PROVIDER_ID,
        configJson,
        credentialsRef: null,
        isActive: true,
      },
    ],
  })
  const saved = { apiKey: process.env.LIVEPAY_API_KEY, acct: process.env.LIVEPAY_ACCOUNT_NO }
  if (options.providerEnv) {
    process.env.LIVEPAY_API_KEY = 'platform-key'
    process.env.LIVEPAY_ACCOUNT_NO = 'platform-account'
  } else {
    delete process.env.LIVEPAY_API_KEY
    delete process.env.LIVEPAY_ACCOUNT_NO
  }

  const mod = loadTsModule<any>('src/lib/tenant-credentials.ts', {
    [srcPath('lib/db.ts')]: { db },
    '@/lib/db': { db },
    // The dev key is per-instance, so a test that seals a row must inject the
    // very same encryption module the code under test will decrypt with.
    ...(options.encryption ? { [srcPath('lib/encryption.ts')]: options.encryption } : {}),
  })

  const restore = () => {
    if (saved.apiKey === undefined) delete process.env.LIVEPAY_API_KEY
    else process.env.LIVEPAY_API_KEY = saved.apiKey
    if (saved.acct === undefined) delete process.env.LIVEPAY_ACCOUNT_NO
    else process.env.LIVEPAY_ACCOUNT_NO = saved.acct
  }
  return { mod, db, restore }
}

test('a placeholder-shaped plaintext row is refused, not used as configuration', async () => {
  const warnings: string[] = []
  const origWarn = console.warn
  console.warn = (...a: any[]) => warnings.push(a.map(String).join(' '))

  const { mod, restore } = loadCreds(
    // Exactly the lun-sac shape: 8 / 9 / 22 characters.
    plaintextConfig({ apiKey: 'test-key', accountNo: '123456789', baseUrl: 'https://livepay.me', webhookSecret: 'test-webhook-secret-xx' }),
    { providerEnv: false }
  )
  try {
    const found = await mod.loadTenantProviderCredentials(TENANT_ID, PROVIDER_ID)
    assert.equal(found, null, 'a placeholder must not resolve as usable credentials')
  } finally {
    console.warn = origWarn
    restore()
  }
  assert.ok(
    warnings.some((w) => /plaintext|unencrypted/i.test(w)),
    `expected a plaintext warning, got: ${JSON.stringify(warnings)}`
  )
  assert.ok(
    warnings.some((w) => /REFUSED/i.test(w)),
    `expected the refusal to be logged, got: ${JSON.stringify(warnings)}`
  )
})

test('a placeholder row does not shadow the platform fallback (lun-sac today)', async () => {
  const origWarn = console.warn
  console.warn = () => {}

  const { mod, restore } = loadCreds(
    plaintextConfig({ apiKey: 'test-key', accountNo: '123456789', baseUrl: 'https://livepay.me' }),
    { providerEnv: true }
  )
  try {
    const resolved = await mod.resolveTenantOrPlatformCredentials(TENANT_ID, PROVIDER_ID, 'lun-sac')
    assert.ok(resolved, 'resolution should still succeed via the platform fallback')
    // Either platform variant is correct — `platform` when the env secret is long
    // enough to hand over in memory, `platform-env` when the adapter should read
    // env itself. What must NOT happen is `tenant`.
    assert.notEqual(
      resolved.source,
      'tenant',
      `a junk tenant row must not masquerade as tenant credentials (got ${resolved.source})`
    )
  } finally {
    console.warn = origWarn
    restore()
  }
})

test('a well-formed plaintext row is still USED, but warns that it needs migrating', async () => {
  // Breaking every pre-encryption row at once would be worse than the warning.
  const warnings: string[] = []
  const origWarn = console.warn
  console.warn = (...a: any[]) => warnings.push(a.map(String).join(' '))

  const { mod, restore } = loadCreds(
    plaintextConfig({
      apiKey: 'lp_live_a_realistic_looking_key_value_0123456789',
      accountNo: '1002345678',
      baseUrl: 'https://livepay.me',
    }),
    { providerEnv: false }
  )
  try {
    const found = await mod.loadTenantProviderCredentials(TENANT_ID, PROVIDER_ID)
    assert.ok(found, 'a legacy row with plausible values must keep working')
    assert.ok(
      warnings.some((w) => /plaintext|unencrypted/i.test(w)),
      `expected a migration warning, got: ${JSON.stringify(warnings)}`
    )
  } finally {
    console.warn = origWarn
    restore()
  }
})

test('an encrypted row produces no plaintext warning', async () => {
  const warnings: string[] = []
  const origWarn = console.warn
  console.warn = (...a: any[]) => warnings.push(a.map(String).join(' '))

  const { mod, restore } = loadCreds(
    // A row that claims to be encrypted but will not decrypt.
    { _encrypted: 'not-a-valid-ciphertext' },
    { providerEnv: false }
  )
  try {
    // Undecryptable ciphertext must not throw; it simply yields nothing.
    const found = await mod.loadTenantProviderCredentials(TENANT_ID, PROVIDER_ID)
    assert.equal(found, null)
  } finally {
    console.warn = origWarn
    restore()
  }
})

test('an ENCRYPTED row resolves normally — the guard must not touch kun-sac\'s shape', async () => {
  // kun-sac is the real, encrypted configuration. The placeholder guard must be
  // invisible to it: encrypt() then decrypt() round-trips, no refusal, no
  // plaintext warning. This is the regression that would be catastrophic —
  // refusing kun-sac would break every deposit and payout for the live SACCO.
  const warnings: string[] = []
  const origWarn = console.warn
  console.warn = (...a: any[]) => warnings.push(a.map(String).join(' '))

  // The dev encryption key is generated per module instance, so the module that
  // SEALS the row must be the same instance the code UNDER TEST decrypts with.
  const encryption = loadTsModule<any>(srcPath('lib/encryption.ts'), {})
  const sealed = encryption.encrypt(
    JSON.stringify({
      apiKey: 'lp_live_a_realistic_key_value_0123456789abcdef',
      accountNo: '1002345678',
      baseUrl: 'https://livepay.me',
      webhookSecret: 'a-real-webhook-secret-value-123456',
    })
  )

  const { mod, restore } = loadCreds({ _encrypted: sealed }, { providerEnv: false, encryption })
  try {
    const found = await mod.loadTenantProviderCredentials(TENANT_ID, PROVIDER_ID)
    assert.ok(found, 'the encrypted row must resolve')
    assert.equal(found.apiKey, 'lp_live_a_realistic_key_value_0123456789abcdef')
    assert.equal(found.accountNo, '1002345678')
  } finally {
    console.warn = origWarn
    restore()
  }
  assert.ok(
    !warnings.some((w) => /unencrypted|REFUSED/i.test(w)),
    `the encrypted path must be silent, got: ${JSON.stringify(warnings)}`
  )
})

test('a good apiKey with a placeholder accountNo is still refused', async () => {
  // The realistic half-migrated row: someone pasted a real key but left the
  // account number as filler. Checking only apiKey would accept this and send
  // money to account "111" — the accountNo half of the guard must stand alone.
  const warnings: string[] = []
  const origWarn = console.warn
  console.warn = (...a: any[]) => warnings.push(a.map(String).join(' '))

  const { mod, restore } = loadCreds(
    plaintextConfig({
      apiKey: 'lp_live_a_realistic_key_value_0123456789abcdef',
      accountNo: '111',
      baseUrl: 'https://livepay.me',
      webhookSecret: 'a-real-webhook-secret-value-123456',
    }),
    { providerEnv: false }
  )
  try {
    const found = await mod.loadTenantProviderCredentials(TENANT_ID, PROVIDER_ID)
    assert.equal(found, null, 'a placeholder accountNo must not resolve as usable credentials')
  } finally {
    console.warn = origWarn
    restore()
  }
  assert.ok(
    warnings.some((w) => /REFUSED/i.test(w)),
    `expected the refusal to be logged, got: ${JSON.stringify(warnings)}`
  )
})

test('PENTEST: filler longer than 10 characters is still refused', async () => {
  // The guard refuses anything under 10 characters, and that threshold is what
  // a careless implementation leans on. Real filler is longer than that:
  // "todo-todo-todo", "your-api-key", "no-account-yet", "0000000000".
  const FILLERS = [
    'todo-todo-todo',
    'your-api-key',
    'no-account-yet',
    '0000000000',
    '0000000000000',
    'xxxxxxxxxxxx',
    'testtesttest',
    'test-key-12345678',
    'REPLACE_ME_PLEASE',
    'insert-key-here',
  ]

  const mod = loadTsModule<any>('src/lib/tenant-credentials.ts', {})
  const missed: string[] = []
  for (const filler of FILLERS) {
    // An attacker's goal is to have filler accepted as a real credential.
    if (!mod.looksLikePlaceholderCredential(filler)) missed.push(filler)
  }

  assert.deepEqual(missed, [], `filler accepted as a real credential: ${JSON.stringify(missed)}`)
})

test('PENTEST: plausible REAL credentials are never refused (false-positive check)', async () => {
  // The dangerous direction for a filter on the money path. A false positive
  // means a working tenant silently stops transacting, so every shape a real
  // LivePay key or Ugandan account number can plausibly take is checked here.
  const REAL_VALUES = [
    'lp_live_9f4a2c7e1b8d3f6a0c5e',
    'LPK-2024-a83f19bc',
    'sk_live_51H8xQ2eZvKYlo2C',
    '1002345678',
    '0772419384',
    '256772419384',
    'ACCT-2291847',
    'njk_live_partner_api_key_fallback',
    'a83f19bc66e04d5f9b2c7a1e8d3f6b0c',
    'KUNITY-SACCO-2024',
    'api-key-prod-8842',
    'TELLER-0042',
    'test-webhook-secret-xx',
  ]

  const mod = loadTsModule<any>('src/lib/tenant-credentials.ts', {})
  const wronglyRefused: string[] = []
  for (const value of REAL_VALUES) {
    if (mod.looksLikePlaceholderCredential(value)) wronglyRefused.push(value)
  }

  assert.deepEqual(
    wronglyRefused,
    [],
    `real credential refused (would stop a working tenant): ${JSON.stringify(wronglyRefused)}`
  )
})
