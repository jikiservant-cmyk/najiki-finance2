import crypto from 'crypto'
import { db } from './db'
import { decrypt } from './encryption'
import { parseTenantProviderCredentials } from './payment-security'
import type { ProviderCredentials } from './providers/types'

export function cleanCredentialValue(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.trim().replace(/^["']+|["']+$/g, '').trim()
}

export function cleanApiKeyValue(raw: unknown): string {
  return cleanCredentialValue(cleanCredentialValue(raw).replace(/^bearer\s+/i, ''))
}

export function cleanBaseUrlValue(raw: unknown): string {
  const cleaned = cleanCredentialValue(raw).replace(/\/+$/, '')
  return cleaned || 'https://livepay.me'
}

/**
 * Derive a deterministic >=16-char HMAC secret for tenants saved in `/setup`
 * where `Webhook Secret (Optional)` was left blank. Inbound webhooks that use a
 * different provider-assigned secret fail closed until the real secret is pasted,
 * while status polling + cron reconcile every payment securely via `apiKey`.
 */
export function deriveTenantWebhookSecret(
  apiKey: string,
  tenantId: string,
  accountNo: string
): string {
  const digest = crypto
    .createHmac('sha256', apiKey)
    .update(`najiki-tenant:${tenantId}:${accountNo}`)
    .digest('hex')
  return `lpwhsec_${digest}`
}

export function isLegacyAutoProvisionedRef(credentialsRef: unknown): boolean {
  return typeof credentialsRef === 'string' && credentialsRef.startsWith('LIVEPAY_AUTO_')
}

function decodeStoredConfig(stored: unknown): Record<string, unknown> | null {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return null
  const record = stored as Record<string, unknown>
  if (typeof record._encrypted === 'string') {
    const decoded = JSON.parse(decrypt(record._encrypted))
    return decoded && typeof decoded === 'object' && !Array.isArray(decoded)
      ? (decoded as Record<string, unknown>)
      : null
  }
  return record
}

/**
 * Is this value plausibly a real LivePay credential, or obvious filler?
 *
 * `.env` files are full of `test-key`, `changeme`, `xxx` and `123456789`, and a
 * row saved with those looks exactly like a configured tenant. That matters
 * because this resolver decides whether a SACCO transacts on its own provider
 * account or falls back to the platform's — so filler that passes for real
 * credentials routes money to the wrong account without anything failing.
 *
 * The check is deliberately shape-based and conservative: a short or obviously
 * non-credential value is refused, anything plausible is allowed through.
 * Refusing a real credential here would be a worse failure than accepting a
 * junk one, so the bar is "could this be a credential" rather than "is it a good
 * one". Real LivePay keys are ~50 characters and account numbers are digits.
 */
const PLACEHOLDER_VALUES = new Set([
  'test', 'testkey', 'test-key', 'test_key', 'testing', 'dummy', 'fake',
  'placeholder', 'changeme', 'change-me', 'example', 'sample', 'todo', 'none',
  'null', 'undefined', 'secret', 'password', 'xxx', 'aaaa', '1234',
])

export function looksLikePlaceholderCredential(value: string): boolean {
  const raw = String(value ?? '').trim()
  if (!raw) return true
  const lower = raw.toLowerCase()
  if (PLACEHOLDER_VALUES.has(lower)) return true
  // Anything under 10 characters cannot be a LivePay key or an account number.
  if (raw.length < 10) return true
  // One character repeated to reach the length floor: `xxxxxxxxxxxx`,
  // `0000000000000`, `----------`.
  if (/^(.)\1{2,}$/.test(raw)) return true

  const tokens = lower.split(/[^a-z0-9]+/).filter(Boolean)
  if (tokens.length === 0) return true

  /**
   * The words people type when a field is optional and they want to move on.
   * Deliberately broad, because the decision below only fires when the value is
   * made of NOTHING ELSE — one real token anywhere is enough to accept it.
   */
  const fillerWords = new Set([
    'todo', 'tbd', 'fixme', 'placeholder', 'example', 'sample', 'dummy', 'fake',
    'test', 'testing', 'temp', 'temporary', 'changeme', 'change', 'your', 'yours',
    'insert', 'replace', 'here', 'no', 'not', 'yet', 'none', 'null', 'undefined',
    'na', 'pending', 'available', 'later', 'default', 'secret', 'password',
    'key', 'apikey', 'api', 'token', 'account', 'number', 'value', 'xxx', 'aaa', 'abc',
    'foo', 'bar', 'me', 'please', 'put', 'enter', 'set',
  ])

  /**
   * A numeric token that could not be a real account number: one digit
   * repeated, or a counting sequence. `1002345678` and `0772419384` are
   * plausible and must be accepted — refusing a real account number would
   * stop a working tenant, which is the one failure this guard must not have.
   */
  const numericFiller = (t: string) =>
    /^\d+$/.test(t) &&
    (new Set(t).size <= 1 || ['12345678', '123456789', '1234567890', '0123456789', '1111111111'].includes(t))

  // `testtesttest`, `dummydummy`: one filler word repeated to reach the floor.
  if (tokens.length === 1) {
    const stripped = tokens[0].replace(/\d+$/, '')
    if (stripped.length >= 6 && /^(.{2,8})\1+$/.test(stripped) && fillerWords.has(RegExp.$1)) return true
  }

  // THE RULE: filler is a value with nothing real in it. Every token is either
  // a filler word or an implausible number. One genuine token — `live`,
  // `prod`, `webhook`, a random hex segment — means this is a credential and
  // it is accepted, even if it also contains "test" or "key".
  if (tokens.every((t) => fillerWords.has(t) || numericFiller(t))) return true

  // Markers that identify a form template regardless of the rest:
  // `REPLACE_ME_PLEASE`, `YOUR_API_KEY_HERE`.
  if (/replace_?me|insert_?here|your_?api|change_?me|put_?your|enter_?your/i.test(raw)) return true
  return false
}

/**
 * Return a complete active tenant credential set for `(tenantId, providerId)`.
 *
 * - Never throws on corrupt or un-decryptable rows.
 * - Ignores legacy `LIVEPAY_AUTO_*` rows that older versions auto-copied from env.
 * - Supports SACCO credentials saved in `/setup` with `Webhook Secret (Optional)` left empty.
 * - Falls back to another active non-auto config on the same `tenantId` if `providers` has
 *   multiple rows or `providerId` changed after setup.
 */
export async function loadTenantProviderCredentials(
  tenantId: string,
  providerId: string
): Promise<ProviderCredentials | null> {
  try {
    const candidateRows: Array<{ id?: string; configJson: unknown; credentialsRef?: string | null }> = []

    const exactRow = await db.tenantProviderConfig.findFirst({
      where: { tenantId, providerId, isActive: true },
      select: { id: true, configJson: true, credentialsRef: true },
    })
    if (exactRow) candidateRows.push(exactRow)

    if (typeof (db.tenantProviderConfig as any).findMany === 'function') {
      const otherRows = await db.tenantProviderConfig.findMany({
        where: { tenantId, isActive: true },
        select: { id: true, configJson: true, credentialsRef: true },
        orderBy: { updatedAt: 'desc' },
      })
      for (const r of otherRows) {
        if (!candidateRows.some((c) => c.id && c.id === r.id)) {
          candidateRows.push(r)
        }
      }
    }

    for (const row of candidateRows) {
      if (isLegacyAutoProvisionedRef(row.credentialsRef)) {
        if (row.id && typeof (db.tenantProviderConfig as any).delete === 'function') {
          db.tenantProviderConfig.delete({ where: { id: row.id } }).catch(() => {})
        }
        continue
      }

      // A non-encrypted blob is read (a wholesale refusal would break every
      // pre-encryption row at once) but never silently: it is cleartext
      // credentials in a database column, and the operator is the only one who
      // can migrate it.
      const storedConfig = row.configJson as Record<string, unknown> | null | undefined
      const isPlaintextConfig =
        !!storedConfig &&
        typeof storedConfig === 'object' &&
        !Array.isArray(storedConfig) &&
        typeof (storedConfig as Record<string, unknown>)._encrypted !== 'string'

      let raw: Record<string, unknown> | null = null
      try {
        raw = decodeStoredConfig(row.configJson)
      } catch (decryptErr) {
        console.warn(
          `[tenant-credentials] Could not decrypt credentials for tenant=${tenantId} provider=${providerId}:`,
          decryptErr instanceof Error ? decryptErr.message : decryptErr
        )
        continue
      }
      if (!raw) continue

      const apiKey = cleanApiKeyValue(raw.apiKey ?? raw.api_key)
      const accountNo = cleanCredentialValue(raw.accountNo ?? raw.account_number ?? raw.accountNumber)
      const explicitSecret = cleanCredentialValue(raw.webhookSecret ?? raw.webhook_secret)
      const baseUrl = cleanBaseUrlValue(raw.baseUrl ?? raw.base_url)

      if (!apiKey || !accountNo) continue

      if (isPlaintextConfig) {
        if (
          looksLikePlaceholderCredential(apiKey) ||
          looksLikePlaceholderCredential(accountNo)
        ) {
          // Refused rather than used: this row would otherwise shadow the
          // platform fallback and route the tenant's money through a
          // credential that does not exist.
          console.warn(
            `[tenant-credentials] REFUSED placeholder-shaped credentials for ` +
              `tenant=${tenantId} provider=${providerId} (config row ${row.id ?? 'unknown'}). ` +
              `The row is stored unencrypted and its values are too short to be real ` +
              `LivePay credentials. Re-enter them in Setup — saving encrypts the row ` +
              `and clears this warning.`
          )
          continue
        }
        console.warn(
          `[tenant-credentials] Using UNENCRYPTED credentials for ` +
            `tenant=${tenantId} provider=${providerId} (config row ${row.id ?? 'unknown'}). ` +
            `These are stored in cleartext. Re-save the provider configuration in ` +
            `Setup to encrypt them; delete the row if this tenant is retired.`
        )
      }

      const platformApiKey = cleanApiKeyValue(process.env.LIVEPAY_API_KEY)
      const platformAccountNo = cleanCredentialValue(
        process.env.LIVEPAY_ACCOUNT_NO || process.env.LIVEPAY_ACCOUNT_NUMBER
      )
      const platformWebhookSecret = cleanCredentialValue(
        process.env.LIVEPAY_WEBHOOK_SECRET || process.env.LIVEPAY_SECRET_KEY
      )
      const matchesPlatformAccount =
        (Boolean(platformApiKey) && apiKey === platformApiKey) ||
        (Boolean(platformAccountNo) && accountNo === platformAccountNo)

      const webhookSecret =
        explicitSecret.length >= 16
          ? explicitSecret
          : matchesPlatformAccount && platformWebhookSecret.length >= 16
            ? platformWebhookSecret
            : deriveTenantWebhookSecret(apiKey, tenantId, accountNo)

      const parsed = parseTenantProviderCredentials({
        apiKey,
        accountNo,
        webhookSecret,
        baseUrl,
      })
      if (parsed) return parsed
    }

    return null
  } catch (err) {
    console.warn(
      `[tenant-credentials] Could not load tenant credentials for tenant=${tenantId} provider=${providerId}:`,
      err instanceof Error ? err.message : err
    )
    return null
  }
}

export type ResolvedTenantCredentials = {
  source: 'tenant' | 'platform' | 'platform-env'
  /** Explicit credentials for getPaymentProvider(code, credentials), or undefined to use platform env directly. */
  credentials: ProviderCredentials | undefined
}

/**
 * Resolve usable provider credentials for a tenant payment/poll/webhook:
 *   1. Prefer explicit per-tenant SACCO credentials from `tenant_provider_configs`.
 *   2. Fall back in memory ONLY to platform LivePay env vars when a SACCO has not
 *      yet configured custom keys (never writing platform keys into `tenant_provider_configs`).
 *   3. Return `null` when neither tenant config nor platform LivePay keys exist.
 */
export async function resolveTenantOrPlatformCredentials(
  tenantId: string,
  providerId: string,
  tenantCode?: string | null
): Promise<ResolvedTenantCredentials | null> {
  const existing = await loadTenantProviderCredentials(tenantId, providerId)
  if (existing) {
    return { source: 'tenant', credentials: existing }
  }

  const platformApiKey = cleanApiKeyValue(process.env.LIVEPAY_API_KEY)
  const platformAccountNo = cleanCredentialValue(
    process.env.LIVEPAY_ACCOUNT_NO || process.env.LIVEPAY_ACCOUNT_NUMBER
  )
  const platformWebhookSecret = cleanCredentialValue(
    process.env.LIVEPAY_WEBHOOK_SECRET || process.env.LIVEPAY_SECRET_KEY
  )
  const platformBaseUrl = cleanBaseUrlValue(process.env.LIVEPAY_BASE_URL)

  if (!platformApiKey || !platformAccountNo) {
    return null
  }

  if (platformWebhookSecret.length >= 16) {
    console.warn(
      `[tenant-credentials] Tenant "${tenantCode || tenantId}" has no custom credentials in Setup — using platform LivePay fallback in memory.`
    )
    return {
      source: 'platform',
      credentials: {
        apiKey: platformApiKey,
        accountNo: platformAccountNo,
        webhookSecret: platformWebhookSecret,
        baseUrl: platformBaseUrl,
      },
    }
  }

  console.warn(
    `[tenant-credentials] Tenant "${tenantCode || tenantId}" has no custom credentials in Setup — using platform env LivePay credentials.`
  )
  return { source: 'platform-env', credentials: undefined }
}
