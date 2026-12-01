/**
 * Payout-specific safety rules that must hold *before* any row is written or
 * any money is debited.
 *
 * Pure — no imports — so the test runner can drive it, in the same spirit as
 * `provider-amount.ts` and `payout-policy.ts`.
 *
 * Why these exist separately from the general payment rules: a withdrawal is the
 * only operation in this codebase that *decreases* a tenant's money. Every
 * guard here is the difference between "a partner sent a bad request" and "a
 * partner drained a wallet". They are applied by the payout route in this order:
 *
 *   1. authenticate + validate (schema)
 *   2. resolve tenant + provider (below)
 *   3. debit (conditional SQL — see `payouts.ts`)
 *   4. call provider
 *
 * Failures at 1–2 return 4xx and touch nothing. Failure at 3 is a 409/422 and
 * touches nothing. Only a payout that passed all three reaches step 4.
 */

/** Minimum digits for a Ugandan MSISDN; the provider rejects anything shorter. */
export const MIN_PAYOUT_PHONE_DIGITS = 9
/** Maximum digits for an E.164 number, country code included. */
export const MAX_PAYOUT_PHONE_DIGITS = 15

export interface PayoutPhoneCheck {
  ok: boolean
  /** Normalised, digits only, country code prefixed. */
  normalized: string
  reason?: 'EMPTY' | 'TOO_SHORT' | 'TOO_LONG' | 'NOT_DIGITS' | 'NOT_UGANDAN'
  detail?: string
}

/**
 * Normalise and validate the destination wallet number.
 *
 * Payouts are far less forgiving than collections about the number: a
 * collection sent to a typo'd number simply fails to prompt anyone for a PIN,
 * while a payout sent to a typo'd number **sends money to a stranger**, and
 * mobile-money sends are irreversible. So the normalisation is strict:
 *
 *   "0772 123 456"   → 256772123456
 *   "+256772123456"  → 256772123456
 *   "00256772123456" → 256772123456
 *   "772123456"      → 256772123456
 *
 * and a number that does not resolve to a Ugandan MSISDN is refused outright
 * rather than passed through for the provider to guess at.
 */
export function checkPayoutPhone(raw: string, countryCode = '256'): PayoutPhoneCheck {
  const text = String(raw ?? '').trim()
  if (!text) return { ok: false, normalized: '', reason: 'EMPTY', detail: 'phone number is required' }

  let digits = text.replace(/[\s\-()]/g, '')
  if (digits.startsWith('+')) digits = digits.slice(1)
  else if (digits.startsWith('00')) digits = digits.slice(2)

  if (!/^\d+$/.test(digits)) {
    return {
      ok: false,
      normalized: digits,
      reason: 'NOT_DIGITS',
      detail: 'destination number must contain digits only (spaces, dashes and brackets are allowed)',
    }
  }

  // Local format: 07XXXXXXXX (or 7XXXXXXXX) is Ugandan international 2567XXXXXXXX.
  if (countryCode === '256') {
    if (digits.startsWith('0') && digits.length === 10) digits = `256${digits.slice(1)}`
    else if (digits.length === 9 && digits.startsWith('7')) digits = `256${digits}`
  }
  if (digits.length < MIN_PAYOUT_PHONE_DIGITS) {
    return { ok: false, normalized: digits, reason: 'TOO_SHORT', detail: `number has ${digits.length} digits` }
  }
  if (digits.length > MAX_PAYOUT_PHONE_DIGITS) {
    return { ok: false, normalized: digits, reason: 'TOO_LONG', detail: `number has ${digits.length} digits` }
  }
  if (countryCode === '256' && !digits.startsWith('2567')) {
    return {
      ok: false,
      normalized: digits,
      reason: 'NOT_UGANDAN',
      detail: 'destination number is not a Ugandan mobile number (expected 2567XXXXXXXX)',
    }
  }

  return { ok: true, normalized: digits }
}

/**
 * A withdrawal must name its tenant.
 *
 * Collections can be auto-resolved to the single tenant of a single-tenant
 * application (a deposit with the wrong tenant is recoverable: someone calls
 * the payer). A withdrawal with the wrong tenant is *money leaving the wrong
 * balance sheet*, and there is no undo. So this one is never auto-resolved
 * silently for a multi-tenant application — the caller must say which tenant's
 * wallet it is spending from.
 *
 * Returns the resolved tenant code, or a reason the request must be refused.
 */
export function resolvePayoutTenant(input: {
  requestedTenantCode?: string | null
  /** Tenant codes active for the authenticated application. */
  availableTenantCodes: string[]
  /** True for applications that must always transact per tenant (e.g. `sacco`). */
  requiresTenant: boolean
}): { ok: true; tenantCode: string } | { ok: false; reason: string; detail: string } {
  const requested = String(input.requestedTenantCode ?? '').trim()
  const available = input.availableTenantCodes

  if (requested) {
    const match =
      available.find((code) => code === requested) ??
      available.find((code) => code.toLowerCase() === requested.toLowerCase())
    if (!match) {
      return {
        ok: false,
        reason: 'UNKNOWN_TENANT',
        detail: `tenantCode "${requested}" is not an active tenant of this application`,
      }
    }
    return { ok: true, tenantCode: match }
  }

  if (available.length === 1) return { ok: true, tenantCode: available[0] }

  if (!input.requiresTenant) {
    return {
      ok: false,
      reason: 'TENANT_REQUIRED',
      detail: 'tenantCode is required for withdrawals: money leaves a specific tenant wallet',
    }
  }

  return {
    ok: false,
    reason: 'TENANT_REQUIRED',
    detail:
      'tenantCode is required for withdrawals on this application. A withdrawal spends a specific ' +
      "tenant's balance, so it is never resolved by guessing.",
  }
}

/** Places a payout reference can collide with a collection reference. */
export function payoutReferenceIsDistinct(payoutReference: string, paymentReference: string | null | undefined): boolean {
  if (!paymentReference) return true
  return String(payoutReference).trim().toUpperCase() !== String(paymentReference).trim().toUpperCase()
}
