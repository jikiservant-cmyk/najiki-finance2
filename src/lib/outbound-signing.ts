/**
 * Which secret signs a given tenant's outbound webhook.
 *
 * WHY THIS EXISTS
 * ---------------
 * `Application.webhookSecretEncrypted` is one secret per application, and an
 * application holds many tenants — 24 under `school`, 11 under `church`, 2 under
 * `sacco` in production. Every outbound notification from every one of those
 * tenants was signed with the same key, so the secret handed to one SACCO's
 * deployment was also sufficient to forge a notification the other SACCO's
 * deployment would verify.
 *
 * The inbound direction already closed this: a tenant key authenticates exactly
 * one tenant. Outbound cannot be closed the same way, because there is no
 * caller to authenticate — the signature *is* the claim. It can only be closed
 * by making the signing key itself tenant-scoped, which is what
 * `Tenant.webhookSecretEncrypted` is for.
 *
 * THE RULE
 * --------
 *   1. If the tenant has its own secret, sign with it. Nothing else is offered
 *      as an alternative: offering the application secret here would let a
 *      tenant's notifications be verified by a key it does not control.
 *   2. If the tenant has none, sign with the application secret and record that
 *      we did, exactly as the plaintext provider-credential guard reads a
 *      legacy row but says so out loud. Every existing tenant is in this state
 *      today, so this must keep working — silently changing what is on the wire
 *      would break partner verifiers that are working.
 *   3. If neither exists, return nothing and let the caller refuse. An unsigned
 *      notification is not a delivery; `deliverQueuedNotification` and
 *      `deliverQueuedPayoutNotification` already fail closed on a null secret.
 *
 * A secret that is stored but cannot be decrypted is NOT a fallback trigger:
 * it is reported, and resolution stops. Falling back to the application secret
 * there would quietly re-share a key the operator was trying to scope.
 *
 * Only Node's `crypto` and this codebase's own modules are imported, so the
 * type-stripped test runner can reach it.
 */

import { randomBytes } from 'crypto'
import { decrypt } from './encryption'
import { webhookSecretFromRow } from './application-auth'

/** Where a resolved signing secret came from. */
export type OutboundSigningSource = 'tenant' | 'application' | 'none'

export type OutboundSigningResolution = {
  /** The secret to sign with, or null when nothing usable exists. */
  primary: string | null
  /** Secondary candidates a partner verifier might accept (see below). */
  fallbacks: string[]
  source: OutboundSigningSource
  /** Non-fatal problems the operator should see in the log. */
  warnings: string[]
}

/**
 * Tenants already warned about, so the shared-key notice is emitted once per
 * tenant rather than once per notification.
 *
 * A delivery is not a rare event: the live table holds thousands of rows, and
 * the retry worker re-resolves on every attempt. Warning on each one turned a
 * useful "this tenant is still on the shared key" into log volume that buries
 * every other warning in production — the opposite of what the notice is for.
 * The *risk* itself is unchanged by repeating the message, so the first
 * occurrence carries the information and the rest is noise.
 *
 * Keyed by tenant code/id and bounded: an unbounded Set keyed on attacker-
 * influenceable strings would be a slow memory leak, so it is capped and simply
 * stops tracking (and resumes warning) past the cap.
 */
const WARNED_TENANTS = new Set<string>()
const MAX_WARNED_TENANTS = 1000

/** Exposed for tests: forget which tenants have been warned about. */
export function resetOutboundSigningWarnings(): void {
  WARNED_TENANTS.clear()
}

type TenantRow = {
  id?: string | null
  code?: string | null
  webhookSecretEncrypted?: string | null
}

type ApplicationRow = {
  code?: string | null
  webhookSecretEncrypted?: string | null
  apiKey?: string | null
  internalSecretRef?: string | null
}

/**
 * Resolve the signing secrets for one notification.
 *
 * `tenant` and `application` are the rows the caller already holds — usually
 * `payout.tenant` / `payment.tenant` plus the application — so this costs no
 * extra query. Pass `tenant: null` for an application-level (tenant-less) send.
 */
export function resolveOutboundSigningSecrets(input: {
  tenant?: TenantRow | null
  application?: ApplicationRow | null
}): OutboundSigningResolution {
  const warnings: string[] = []
  const tenant = input.tenant ?? null
  const application = input.application ?? null
  const tenantLabel = tenant?.code || tenant?.id || 'unknown'

  // ── 1. The tenant's own secret wins outright ───────────────────────────────
  if (tenant?.webhookSecretEncrypted) {
    try {
      const primary = unwrapStoredSecret(decrypt(tenant.webhookSecretEncrypted))
      if (primary) {
        return { primary, fallbacks: [], source: 'tenant', warnings }
      }
      warnings.push(
        `[outbound-signing] tenant=${tenantLabel} has a stored signing secret that decrypts to nothing; ` +
          `falling back to the application secret.`
      )
    } catch (error) {
      // Deliberately NOT a fallback: the operator stored a tenant secret, so
      // silently signing with the shared application secret would hide the
      // misconfiguration and keep the boundary open. Refuse instead.
      warnings.push(
        `[outbound-signing] tenant=${tenantLabel} has a signing secret that cannot be decrypted ` +
          `(${error instanceof Error ? error.message : 'decrypt failed'}). Refusing to sign rather than ` +
          `falling back to the application secret — the tenant secret must be re-saved.`
      )
      return { primary: null, fallbacks: [], source: 'none', warnings }
    }
  }

  // ── 2. No tenant secret: the application secret, said out loud ─────────────
  const applicationSecret = application ? applicationSecretFromRow(application) : null
  if (applicationSecret) {
    // Once per tenant, not once per notification — see WARNED_TENANTS.
    if (tenant) {
      const warnKey = `${application?.code ?? '?'}:${tenant.id ?? tenantLabel}`
      if (!WARNED_TENANTS.has(warnKey)) {
        warnings.push(
          `[outbound-signing] tenant=${tenantLabel} has no signing secret of its own — signing with the ` +
            `application secret, which every tenant in "${application?.code ?? 'this application'}" shares. ` +
            `Set a tenant secret in Setup to scope it.`
        )
        if (WARNED_TENANTS.size >= MAX_WARNED_TENANTS) WARNED_TENANTS.clear()
        WARNED_TENANTS.add(warnKey)
      }
    }
    return {
      primary: applicationSecret,
      fallbacks: applicationFallbacks(application, applicationSecret),
      source: 'application',
      warnings,
    }
  }

  // ── 3. Nothing ─────────────────────────────────────────────────────────────
  warnings.push(
    `[outbound-signing] no usable signing secret for tenant=${tenantLabel}: neither the tenant nor ` +
      `application "${application?.code ?? 'unknown'}" has one. The caller must refuse to send.`
  )
  return { primary: null, fallbacks: [], source: 'none', warnings }
}

/**
 * Read a decrypted blob as a signing secret.
 *
 * `application-auth` wraps a secret as `{"__najiki_v2":1,"primary":...}` so the
 * partner API key can ride along for legacy verifiers. A tenant secret written
 * by `generateTenantWebhookSecret` is a bare string, but tolerating both shapes
 * here means a tenant row seeded from an application envelope still resolves
 * instead of being silently read as JSON.
 */
function unwrapStoredSecret(plaintext: string): string | null {
  const trimmed = String(plaintext ?? '').trim()
  if (!trimmed) return null
  if (trimmed.startsWith('{"__najiki_v2":1,')) {
    try {
      const parsed = JSON.parse(trimmed) as { primary?: unknown }
      return typeof parsed.primary === 'string' && parsed.primary ? parsed.primary : null
    } catch {
      return null
    }
  }
  return trimmed
}

/** The application secret itself: encrypted blob first, then the legacy API key. */
function applicationSecretFromRow(row: ApplicationRow): string | null {
  if (row.webhookSecretEncrypted) {
    try {
      // `webhookSecretFromRow` already implements "decrypt, unwrap the v2
      // envelope, fall back to the API key", so it is reused rather than
      // re-derived — one place decides what a stored secret means.
      const primary = webhookSecretFromRow(row)
      if (primary) return primary
    } catch (error) {
      console.error(
        `[outbound-signing] application "${row.code ?? 'unknown'}" signing secret will not decrypt:`,
        error
      )
      return null
    }
  }
  return row.apiKey ?? null
}

/**
 * Candidate secrets a partner deployment might be verifying with instead of the
 * secret we think we share: its own `NAJIKI_API_KEY` (the legacy arrangement) or
 * an `internalSecretRef` looked up in our environment.
 *
 * These are only tried after a 401/403 (see the senders), and they are never
 * used for a tenant that has its own secret — trying the application key there
 * would re-open the sharing hole this module exists to close.
 */
function applicationFallbacks(row: ApplicationRow | null, primary: string | null): string[] {
  if (!row) return []
  const candidates: string[] = []

  if (row.apiKey && row.apiKey.trim() && row.apiKey.trim() !== primary) {
    candidates.push(row.apiKey.trim())
  }

  const ref = row.internalSecretRef?.trim()
  if (ref) {
    const envValue = process.env[ref]?.trim()
    if (envValue && envValue !== primary) candidates.push(envValue)
  }

  return Array.from(new Set(candidates))
}

/** A fresh tenant signing secret, in the same shape as the application's. */
export function generateTenantWebhookSecret(): string {
  return `njk_whsec_${randomBytes(32).toString('base64url')}`
}
