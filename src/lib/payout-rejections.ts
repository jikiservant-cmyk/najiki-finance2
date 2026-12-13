/**
 * Recording a payout attempt that was refused before any money was committed.
 *
 * The problem this solves
 * -----------------------
 * `handleCreatePayout` refuses a withdrawal in several places, and every one of
 * them returns BEFORE `payout_intents.create`:
 *
 *   * the caller named a tenantCode that does not exist   → 404
 *   * the tenant has no provider credentials configured   → 503
 *   * the credentials resolve to the platform account     → 409
 *   * the amount is below the floor / above the ceiling   → 400
 *   * the tenant wallet cannot cover it                   → 409
 *
 * Refusing before the insert is the right design: `payout_intents` is the money
 * table, and a row in it must mean the wallet was debited. But it meant the
 * ATTEMPT was invisible. A partner could call `/api/payouts` for days and the
 * database would contain no evidence the request had ever happened — which is
 * exactly how a real SACCO integration spent two days being diagnosed by
 * reading source code.
 *
 * `recordPayoutRejection` writes that missing record.
 *
 * Design rules
 * ------------
 * 1. **Never throws.** An audit row must not be able to turn a correct refusal
 *    into a 500. Every failure is logged and swallowed.
 * 2. **Never blocks.** Nothing is awaited by the caller's response path in a way
 *    that can fail; callers `await` it for ordering but it always resolves.
 * 3. **Never decides anything.** This module cannot influence the HTTP status,
 *    the body, or whether a payout proceeds. It only observes.
 * 4. **No secrets.** Only identifiers and amounts the caller already sent. The
 *    API key, the phone number's body, and provider credentials never land here.
 */

import { db } from './db'

/** Stable, machine-readable causes. Add new ones at the end; never rename. */
export type PayoutRejectionReason =
  | 'UNKNOWN_TENANT'
  | 'TENANT_CODE_REQUIRED'
  | 'CREDENTIALS_UNAVAILABLE'
  | 'PLATFORM_CREDENTIALS_REFUSED'
  | 'BELOW_MINIMUM'
  | 'ABOVE_MAXIMUM'
  | 'INSUFFICIENT_FUNDS'
  | 'POLICY_REFUSED'
  | 'TENANT_KEY_SCOPE_MISMATCH'

export interface PayoutRejectionInput {
  applicationId: string
  /** Set only when the tenant row actually resolved. */
  tenantId?: string | null
  /** The code the caller asked for, verbatim — including an invalid one. */
  tenantCode?: string | null
  httpStatus: number
  /** Error code returned in the body, e.g. `PAYOUT_TENANT_CREDENTIALS_REQUIRED`. */
  code: string
  reason: PayoutRejectionReason
  /** The same human-readable text the caller received. */
  detail: string
  amount?: number | null
  currency?: string | null
  phoneNumber?: string | null
  idempotencyKey?: string | null
  /** Which account would have funded it: tenant | platform | platform-env. */
  credentialSource?: string | null
  /** Where it stopped, e.g. `payout-handler:312`. */
  stage?: string | null
}

/**
 * Redact a phone number down to a diagnostic fragment.
 *
 * A refused payout's destination number is still a member's personal data, and
 * this table is one an operator will paste into a chat while debugging. Keeping
 * the country code and last two digits is enough to tell two attempts apart and
 * far too little to dial.
 */
export function redactRejectionPhone(raw: string | null | undefined): string | null {
  const text = String(raw ?? '').trim()
  if (!text) return null
  if (text.length <= 5) return '***'
  return `${text.slice(0, 3)}***${text.slice(-2)}`
}

/**
 * Persist a refused payout attempt.
 *
 * Resolves to `true` when the row was written. Never rejects — a caller on the
 * money path must not be able to fail because an audit write failed.
 */
export async function recordPayoutRejection(input: PayoutRejectionInput): Promise<boolean> {
  try {
    await db.payoutRejection.create({
      data: {
        applicationId: input.applicationId,
        tenantId: input.tenantId ?? null,
        tenantCode: input.tenantCode ? String(input.tenantCode).slice(0, 191) : null,
        httpStatus: input.httpStatus,
        code: input.code,
        reason: input.reason,
        detail: String(input.detail).slice(0, 2000),
        amount: typeof input.amount === 'number' && Number.isFinite(input.amount) ? input.amount : null,
        currency: input.currency ? String(input.currency).slice(0, 8) : null,
        phoneNumber: redactRejectionPhone(input.phoneNumber),
        idempotencyKey: input.idempotencyKey ? String(input.idempotencyKey).slice(0, 191) : null,
        credentialSource: input.credentialSource ? String(input.credentialSource).slice(0, 32) : null,
        stage: input.stage ? String(input.stage).slice(0, 64) : null,
      },
    })
    return true
  } catch (err) {
    // Deliberately swallowed: see design rule 1. The log line is the fallback
    // audit trail when the table itself is unavailable.
    console.error(
      `[payout-rejections] could not record ${input.reason} for application=${input.applicationId} ` +
        `tenant=${input.tenantCode ?? '(none)'} http=${input.httpStatus}:`,
      err instanceof Error ? err.message : err
    )
    return false
  }
}
