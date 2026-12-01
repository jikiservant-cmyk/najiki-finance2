/**
 * Which settled payments may be written into a tenant's wallet ledger?
 *
 * This is the one decision a ledger backfill cannot afford to get wrong, so it
 * lives in a pure function with no database attached and is tested directly.
 *
 * The rule is not invented here — it mirrors `completePayment` in
 * `src/lib/payments.ts`, which credits a wallet only when the payment is tenant
 * money. Platform revenue (SMS bundles, account activation) resolves with
 * platform credentials, is stamped `credentialSource: "platform-fee"`, and is
 * deliberately NOT credited. A backfill that ignored that distinction would
 * turn platform income into tenant withdrawals.
 */

import { PLATFORM_FEE_TYPES } from './constants'

export type BackfillDecision =
  | { action: 'write'; reason: 'tenant-collection' }
  | { action: 'skip'; reason: 'already-credited' | 'platform-fee-type' | 'platform-fee-metadata' | 'no-tenant' | 'not-success' }

export interface BackfillCandidate {
  status: string
  tenantId: string | null
  paymentTypeCode: string | null
  metadata: unknown
  /** Idempotency key a live settlement would already have written. */
  alreadyCredited: boolean
}

/** True when metadata marks the payment as platform revenue. */
export function metadataSaysPlatformFee(metadata: unknown): boolean {
  if (!metadata) return false

  let parsed: unknown = metadata
  if (typeof metadata === 'string') {
    try {
      parsed = JSON.parse(metadata)
    } catch {
      return false
    }
  }

  if (typeof parsed !== 'object' || parsed === null) return false
  const source = (parsed as Record<string, unknown>).credentialSource
  return typeof source === 'string' && source.trim().toLowerCase() === 'platform-fee'
}

export function decideBackfill(candidate: BackfillCandidate): BackfillDecision {
  if (candidate.alreadyCredited) return { action: 'skip', reason: 'already-credited' }
  if (String(candidate.status).toLowerCase() !== 'success') return { action: 'skip', reason: 'not-success' }
  if (!candidate.tenantId) return { action: 'skip', reason: 'no-tenant' }

  const typeCode = String(candidate.paymentTypeCode ?? '').trim().toUpperCase()
  if (PLATFORM_FEE_TYPES.includes(typeCode)) return { action: 'skip', reason: 'platform-fee-type' }
  if (metadataSaysPlatformFee(candidate.metadata)) return { action: 'skip', reason: 'platform-fee-metadata' }

  return { action: 'write', reason: 'tenant-collection' }
}
