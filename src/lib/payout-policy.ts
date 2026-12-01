/**
 * Payout policy: the decisions that decide whether money may leave, and how a
 * provider's answer is read.
 *
 * Pure — no database, no network, no imports — so `npm test` can drive every
 * branch without Prisma (same contract as `ledger-core.ts` and
 * `provider-amount.ts`).
 *
 * Two rules are encoded here and nowhere else:
 *
 *   1. **A payout can only be paid out of money the ledger says is there.**
 *      `decidePayoutBalance` answers that question; `src/lib/payouts.ts` writes
 *      the debit that makes the answer true at the moment it was asked.
 *   2. **A provider's "pending" is never permission to send again.**
 *      `classifyPayoutProviderStatus` is the single mapping from LivePay's
 *      status strings to ours, used by the initiate call, the status poller and
 *      the webhook — so those three cannot disagree about what "Success" means.
 */

export type PayoutLedgerMode = 'enforce' | 'shadow'

/**
 * Which mode the withdrawal path runs in.
 *
 * `enforce` and `shadow` move exactly the same money through the same code; the
 * difference is what a wallet with no recorded collections is allowed to do.
 *
 *   • `enforce` — the ledger is the authority. A tenant wallet with UGX 0 is
 *     refused a withdrawal. This is the correct production setting and the
 *     default.
 *   • `shadow`  — an explicit migration window for tenancies that genuinely
 *     received some of their money outside this gateway (bank deposits, cash).
 *     A wallet with **no ledger history at all** is allowed to go negative so
 *     the operator can pay out; a wallet that *has* collected through the
 *     gateway is still checked strictly, so this can never be used to overdraw
 *     a recorded balance. Every such payout is flagged in its metadata and
 *     raises an alert.
 *
 * Anything unparseable resolves to `enforce`: a typo in an env var must not
 * silently turn overdraft protection off.
 */
export function resolvePayoutLedgerMode(raw: string | undefined | null = process.env.PAYOUT_LEDGER_MODE): PayoutLedgerMode {
  return String(raw ?? '').trim().toLowerCase() === 'shadow' ? 'shadow' : 'enforce'
}

/**
 * Smallest withdrawal the gateway will initiate, in minor units.
 *
 * Mobile-money B2C rails reject tiny transfers at the provider (and a UGX 1
 * transfer is a support ticket, not a withdrawal). Defaults to UGX 500, which is
 * below every real operational payout and above every accidental one.
 */
export const DEFAULT_PAYOUT_MIN_MINOR = 500n

/**
 * Largest single withdrawal, in minor units. Defaults to UGX 5,000,000.
 *
 * This is not a security boundary — the balance check is. It is a blast-radius
 * limit: one mistyped amount (or one compromised partner key) should not be
 * able to empty a wallet in a single call. Operators who need larger payouts set
 * `PAYOUT_MAX_AMOUNT_MINOR` deliberately.
 */
export const DEFAULT_PAYOUT_MAX_MINOR = 5_000_000n

function parsePositiveBigInt(raw: string | undefined | null): bigint | null {
  const text = String(raw ?? '').trim()
  if (!/^\d+$/.test(text)) return null
  const value = BigInt(text)
  return value > 0n ? value : null
}

export function resolvePayoutMinMinor(raw: string | undefined | null = process.env.PAYOUT_MIN_AMOUNT_MINOR): bigint {
  return parsePositiveBigInt(raw) ?? DEFAULT_PAYOUT_MIN_MINOR
}

export function resolvePayoutMaxMinor(raw: string | undefined | null = process.env.PAYOUT_MAX_AMOUNT_MINOR): bigint {
  const parsed = parsePositiveBigInt(raw)
  if (!parsed) return DEFAULT_PAYOUT_MAX_MINOR
  // A ceiling below the floor would reject every payout with a message about
  // the wrong bound, so it is treated as unset rather than honoured.
  return parsed < resolvePayoutMinMinor() ? DEFAULT_PAYOUT_MAX_MINOR : parsed
}

export type PayoutBalanceReason =
  /** Enough recorded balance for this withdrawal. */
  | 'OK'
  /** The wallet has (or would have) less than the requested amount. */
  | 'INSUFFICIENT_FUNDS'
  /** Under the configured floor for a single withdrawal. */
  | 'BELOW_MINIMUM'
  /** Over the configured single-withdrawal ceiling. */
  | 'ABOVE_MAXIMUM'
  /** Not a positive amount. */
  | 'INVALID_AMOUNT'

export interface PayoutBalanceDecision {
  ok: boolean
  reason: PayoutBalanceReason
  /** What the wallet can send right now (after the payout, in enforce mode). */
  availableMinor: bigint
  requestedMinor: bigint
  /** Shortfall, when `reason === 'INSUFFICIENT_FUNDS'`. Zero otherwise. */
  shortfallMinor: bigint
  /** One line, safe to log and to return to the caller. */
  detail: string
}

export interface PayoutBalanceInput {
  /** Wallet balance from the ledger, in minor units. Absent wallet => 0n. */
  availableMinor: bigint
  requestedMinor: bigint
  floorMinor?: bigint
  ceilingMinor?: bigint
  /** `shadow` permits a first payout on a wallet with no history. See above. */
  mode?: PayoutLedgerMode
  /** True when the wallet has at least one prior ledger entry. */
  hasLedgerHistory?: boolean
}

/**
 * Decide whether a withdrawal may be initiated.
 *
 * Never throws: every input produces a decision with a reason, because a
 * malformed amount must be refused with a 400, not crash the money path.
 */
export function decidePayoutBalance(input: PayoutBalanceInput): PayoutBalanceDecision {
  const floor = input.floorMinor ?? DEFAULT_PAYOUT_MIN_MINOR
  const ceiling = input.ceilingMinor ?? DEFAULT_PAYOUT_MAX_MINOR
  const mode = input.mode ?? 'enforce'
  const requested = input.requestedMinor
  const available = input.availableMinor

  const build = (
    ok: boolean,
    reason: PayoutBalanceReason,
    detail: string,
    shortfall: bigint = 0n
  ): PayoutBalanceDecision => ({
    ok,
    reason,
    availableMinor: available,
    requestedMinor: requested,
    shortfallMinor: shortfall,
    detail,
  })

  if (requested <= 0n) {
    return build(false, 'INVALID_AMOUNT', `PAYOUT_AMOUNT_INVALID requested_minor=${requested}`)
  }
  if (requested < floor) {
    return build(
      false,
      'BELOW_MINIMUM',
      `PAYOUT_AMOUNT_BELOW_MINIMUM requested_minor=${requested} minimum_minor=${floor}`
    )
  }
  if (requested > ceiling) {
    return build(
      false,
      'ABOVE_MAXIMUM',
      `PAYOUT_AMOUNT_ABOVE_MAXIMUM requested_minor=${requested} maximum_minor=${ceiling}`
    )
  }

  const remaining = available - requested
  if (remaining >= 0n) {
    return build(true, 'OK', `PAYOUT_BALANCE_OK available_minor=${available} requested_minor=${requested}`)
  }

  // Shadow mode's one concession: a wallet that has never recorded a collection
  // is treated as funded elsewhere (bank/cash), so the first payout may take it
  // negative and record why. A wallet with history is still checked strictly.
  if (mode === 'shadow' && input.hasLedgerHistory !== true) {
    return build(
      true,
      'OK',
      `PAYOUT_BALANCE_SHADOW_FIRST_PAYOUT available_minor=${available} requested_minor=${requested} ` +
        '(wallet has no ledger history; PAYOUT_LEDGER_MODE=shadow allows it — recorded as unbacked)'
    )
  }

  return build(
    false,
    'INSUFFICIENT_FUNDS',
    `PAYOUT_INSUFFICIENT_FUNDS available_minor=${available} requested_minor=${requested} ` +
      `shortfall_minor=${-remaining} mode=${mode}`,
    -remaining
  )
}

export type PayoutProviderStatus = 'processing' | 'success' | 'failed'

const SUCCESS_STATUSES = ['success', 'successful', 'completed', 'complete', 'paid', 'approved', 'disbursed']
const FAILED_STATUSES = [
  'failed',
  'failure',
  'declined',
  'cancelled',
  'canceled',
  'expired',
  'rejected',
  'reversed',
  'refunded',
]

/**
 * Map a provider status string to ours.
 *
 * Anything unrecognised is `processing`, never `success`: a payout marked
 * successful on a guess is money we stopped watching. Anything unrecognised is
 * also never `failed`, because a `failed` payout is re-creditable and a
 * provider that answers "ongoing" must not release the debit.
 */
export function classifyPayoutProviderStatus(raw: unknown): PayoutProviderStatus {
  const status = String(raw ?? '').trim().toLowerCase()
  if (SUCCESS_STATUSES.includes(status)) return 'success'
  if (FAILED_STATUSES.includes(status)) return 'failed'
  return 'processing'
}

/** True when the status ends the payout's life (no further polling). */
export function isTerminalPayoutStatus(status: string | null | undefined): boolean {
  const normalized = String(status ?? '').trim().toLowerCase()
  return normalized === 'success' || normalized === 'failed'
}

/**
 * Which ledger guarantee a wallet has.
 *
 * `backed`   — every entry was written by this gateway and the balance is exact.
 * `unbacked` — at least one payout debited a wallet with no matching collection
 *              history (shadow mode only). The balance is a bookkeeping figure.
 */
export type PayoutFundingStatus = 'backed' | 'unbacked'

/** Read the funding marker a debit plan stored in the payout metadata. */
export function fundingStatusFromMetadata(metadata: Record<string, unknown> | null | undefined): PayoutFundingStatus {
  return metadata?.fundingStatus === 'unbacked' ? 'unbacked' : 'backed'
}
