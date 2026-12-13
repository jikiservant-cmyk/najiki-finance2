/**
 * Send money / withdrawals — the disbursement half of the money path.
 *
 * Collections (`payments.ts`) credit a wallet *after* the provider confirms the
 * money arrived. Payouts have to work the other way round, and that asymmetry is
 * the whole design:
 *
 *   1. **Debit first, atomically.** The wallet balance is decremented inside a
 *      conditional SQL statement (`UPDATE … WHERE balance_minor >= amount`), and
 *      a `payout` ledger entry is written in the same transaction. Two
 *      concurrent withdrawals for the full balance therefore cannot both
 *      succeed — the second one finds the balance gone. Reading the balance,
 *      checking it in JavaScript and then decrementing is the classic overdraft
 *      race, and it is exactly how a gateway pays out money it does not have.
 *
 *   2. **Call the provider after the money is committed to be sent.** If the
 *      provider rejects, the settlement transaction writes a `reversal` credit
 *      for the same amount (with its own idempotency key) and the wallet is
 *      whole again. If the provider's answer is ambiguous — timeout, connection
 *      reset, 5xx — the debit **stays**, the payout is marked `ambiguous`, and
 *      it is reconciled against the provider before anything is retried. The
 *      money may well have left; releasing it on a guess is how a wallet gets
 *      paid twice.
 *
 *   3. **The ledger entry is the authority on whether money moved.** A payout
 *      can be settled twice (webhook, then poller, then a partner GET), and the
 *      unique `idempotency_key` on `ledger_entries` — not the intent's status
 *      column — is what makes the second settlement a no-op.
 *
 * Everything here mirrors the structure of `payments.ts` deliberately: same
 * transaction shape, same notification pipeline, same webhook signature, so a
 * partner implements one verifier and an operator debugs one pattern.
 */

import { db } from './db'
import { getPaymentProvider } from './providers'
import type { PaymentProvider } from './providers/types'
import { resolveTenantOrPlatformCredentials } from './tenant-credentials'
import { resolvePartnerWebhookUrl } from './constants'
import { toMinorUnits, minorUnitsToDecimalString, fromMinorUnits } from './money'
import { fallbackSigningSecretsFromRow, webhookSecretFromRow } from './application-auth'
import { safeJsonObject, safeJsonStringify } from './json'
import { buildNotificationHeaders } from './notification-signature'
import { resolveOutboundSigningSecrets } from './outbound-signing'
import { safeFetch, validateSafeUrl } from './safe-fetch'
import { computeNextRetryAt, isExhausted, isPermanentHttpFailure } from './backoff'
import {
  classifyPayoutProviderStatus,
  decidePayoutBalance,
  fundingStatusFromMetadata,
  isTerminalPayoutStatus,
  resolvePayoutLedgerMode,
  resolvePayoutMaxMinor,
  resolvePayoutMinMinor,
  type PayoutBalanceDecision,
} from './payout-policy'

// ─────────────────────────────────────────────────────────────────────────────
// Ledger primitives
// ─────────────────────────────────────────────────────────────────────────────

export interface PayoutDebitPlan {
  ok: boolean
  /** Set when `ok` is true and the debit was committed. */
  walletId?: string
  /** Balance after the debit (may be negative in shadow mode). */
  balanceAfterMinor?: bigint
  /** True when shadow mode allowed a wallet with no history to go negative. */
  unbacked?: boolean
  decision: PayoutBalanceDecision
}

/**
 * Commit the debit for a payout: check, decrement and record in one transaction.
 *
 * The balance check happens twice on purpose. `decidePayoutBalance` produces the
 * operator-facing reason (below minimum, above maximum, insufficient funds), and
 * the conditional `UPDATE` produces the guarantee. Only the second one protects
 * the money; the first one exists so a caller gets a useful 422 instead of a
 * generic conflict.
 *
 * Returns `ok: false` with the decision when nothing was written.
 */
export async function debitWalletForPayout(input: {
  payoutIntentId: string
  tenantId: string
  appCode: string
  currency: string
  amountMinor: bigint
  mode?: 'enforce' | 'shadow'
  now?: Date
}): Promise<PayoutDebitPlan> {
  const mode = input.mode ?? resolvePayoutLedgerMode()
  const now = input.now ?? new Date()
  const amountMinor = input.amountMinor
  const idempotencyKey = `${input.payoutIntentId}:payout_out`

  // A retry of the same payout must not debit twice. This is checked outside the
  // transaction for speed; the unique index inside it is what actually decides.
  const existingEntry = await db.ledgerEntry.findUnique({
    where: { idempotencyKey },
    select: { id: true, walletId: true, balanceAfterMinor: true },
  })
  if (existingEntry) {
    return {
      ok: true,
      walletId: existingEntry.walletId,
      balanceAfterMinor: existingEntry.balanceAfterMinor,
      decision: decidePayoutBalance({ availableMinor: amountMinor, requestedMinor: amountMinor, mode }),
    }
  }

  const wallet = await db.walletAccount.findUnique({
    where: {
      tenantId_appCode_currency: {
        tenantId: input.tenantId,
        appCode: input.appCode,
        currency: input.currency,
      },
    },
  })

  const historyCount = wallet
    ? await db.ledgerEntry.count({ where: { walletId: wallet.id } })
    : 0

  const decision = decidePayoutBalance({
    availableMinor: wallet?.balanceMinor ?? 0n,
    requestedMinor: amountMinor,
    floorMinor: resolvePayoutMinMinor(),
    ceilingMinor: resolvePayoutMaxMinor(),
    mode,
    hasLedgerHistory: historyCount > 0,
  })

  if (!decision.ok) {
    return { ok: false, decision }
  }

  const unbacked = mode === 'shadow' && (wallet?.balanceMinor ?? 0n) < amountMinor

  try {
    return await db.$transaction(async (tx) => {
      // Conditional decrement. `>= amount` is the guard that makes concurrent
      // withdrawals safe; `updateMany` returning 0 rows means somebody else got
      // the balance first. In shadow mode an unbacked first payout is allowed
      // to cross zero, and only then without the guard.
      const guard = unbacked ? undefined : { gte: amountMinor }

      if (!wallet) {
        // No wallet row yet: create it already debited. A concurrent create
        // loses on the unique `(tenantId, appCode, currency)` key and falls
        // through to the update path on retry, which re-reads and re-checks.
        const created = await tx.walletAccount.create({
          data: {
            tenantId: input.tenantId,
            appCode: input.appCode,
            currency: input.currency,
            balanceMinor: -amountMinor,
            version: 1,
          },
        })
        await tx.ledgerEntry.create({
          data: {
            walletId: created.id,
            payoutIntentId: input.payoutIntentId,
            direction: 'debit',
            amountMinor,
            currency: input.currency,
            entryType: 'payout',
            idempotencyKey,
            balanceAfterMinor: created.balanceMinor,
          },
        })
        return {
          ok: true,
          walletId: created.id,
          balanceAfterMinor: created.balanceMinor,
          unbacked,
          decision,
        }
      }

      const updated = await tx.walletAccount.updateMany({
        where: {
          id: wallet.id,
          ...(guard ? { balanceMinor: guard } : {}),
        },
        data: {
          balanceMinor: { decrement: amountMinor },
          version: { increment: 1 },
        },
      })

      if (updated.count === 0) {
        return { ok: false, decision: { ...decision, ok: false, reason: 'INSUFFICIENT_FUNDS' as const } }
      }

      const walletAfter = await tx.walletAccount.findUnique({ where: { id: wallet.id } })
      const balanceAfterMinor = walletAfter?.balanceMinor ?? wallet.balanceMinor - amountMinor

      await tx.ledgerEntry.create({
        data: {
          walletId: wallet.id,
          payoutIntentId: input.payoutIntentId,
          direction: 'debit',
          amountMinor,
          currency: input.currency,
          entryType: 'payout',
          idempotencyKey,
          balanceAfterMinor,
        },
      })

      return { ok: true, walletId: wallet.id, balanceAfterMinor, unbacked, decision }
    })
  } catch (error: any) {
    // Two concurrent debits for the same payout: the unique key rejected the
    // loser, which must be a no-op rather than a second debit.
    if (error?.code === 'P2002') {
      const entry = await db.ledgerEntry.findUnique({ where: { idempotencyKey } })
      if (entry) {
        return {
          ok: true,
          walletId: entry.walletId,
          balanceAfterMinor: entry.balanceAfterMinor,
          decision,
        }
      }
    }
    if (error?.code === 'P2002' || error?.code === 'P2003') {
      throw error
    }
    throw error
  }
}

/**
 * Credit a payout's debit back (a reversal), idempotently.
 *
 * Used when the provider definitively rejects a payout after the debit was
 * committed, or when an operator cancels one. The entry type is `reversal`, not
 * `payment_in`: the money did not come in from a customer, it came back because
 * nothing was sent.
 */
export async function reversePayoutDebit(input: {
  payoutIntentId: string
  currency: string
  amountMinor: bigint
  reason: string
}): Promise<{ credited: boolean; walletId: string | null }> {
  // A reversal moves money IN. A zero or negative amount would either be a
  // no-op or - worse - a negative increment, which the database happily accepts
  // and which silently DEBITS the wallet a second time. Refuse it here rather
  // than trusting every caller to have validated; `payout.amount` is a Decimal
  // read back from the row and is the only thing this value is built from.
  if (input.amountMinor <= 0n) {
    console.error(
      `[payouts] REFUSED reversal of ${input.payoutIntentId}: amountMinor=${input.amountMinor.toString()} ` +
        `(reason="${input.reason}") — a reversal must be strictly positive`
    )
    return { credited: false, walletId: null }
  }

  const outKey = `${input.payoutIntentId}:payout_out`
  const debit = await db.ledgerEntry.findUnique({ where: { idempotencyKey: outKey } })
  if (!debit) return { credited: false, walletId: null }

  // The debited amount is the authority, not the caller's. If a caller ever
  // passes a different figure (a partial reversal, a currency mix-up) this
  // catches it before the wallet is touched.
  if (debit.amountMinor !== input.amountMinor) {
    console.error(
      `[payouts] REFUSED reversal of ${input.payoutIntentId}: caller asked for ` +
        `${input.amountMinor.toString()} but the debit was ${debit.amountMinor.toString()} minor units`
    )
    return { credited: false, walletId: debit.walletId }
  }

  const reversalKey = `${input.payoutIntentId}:payout_reversal`
  const already = await db.ledgerEntry.findUnique({ where: { idempotencyKey: reversalKey } })
  if (already) return { credited: false, walletId: debit.walletId }

  try {
    return await db.$transaction(async (tx) => {
      const walletAfter = await tx.walletAccount.update({
        where: { id: debit.walletId },
        data: {
          balanceMinor: { increment: input.amountMinor },
          version: { increment: 1 },
        },
      })

      await tx.ledgerEntry.create({
        data: {
          walletId: debit.walletId,
          payoutIntentId: input.payoutIntentId,
          direction: 'credit',
          amountMinor: input.amountMinor,
          currency: input.currency,
          entryType: 'reversal',
          idempotencyKey: reversalKey,
          balanceAfterMinor: walletAfter.balanceMinor,
        },
      })

      return { credited: true, walletId: debit.walletId }
    })
  } catch (error: any) {
    // The unique key on the reversal is the authority: a concurrent settlement
    // already gave the money back.
    if (error?.code === 'P2002') return { credited: false, walletId: debit.walletId }
    throw error
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Initiation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Record that the hand-off to the provider has STARTED, before it is attempted.
 *
 * `pending` with no provider id used to mean two different things: "nothing was
 * ever sent" and "a send is in flight right now". No part of the system could
 * tell them apart, and one part *depended* on the distinction:
 * `handleCancelPayout` treats `status='pending' AND provider_payout_id IS NULL`
 * as proof that the provider was never called, and refunds the debit on it.
 *
 * That proof was false. `processPayout` did not touch the row until the
 * provider had already answered, so for the whole duration of the call — up to
 * the 20s timeout, longer under retries — a payout whose money was already on
 * its way still looked exactly like one that had never been sent. A partner
 * cancelling in that window was refunded, and when the provider confirmed the
 * transfer the row was written `success` over a `failed` row whose debit was
 * already reversed: the member was paid and the tenant was paid back.
 *
 * Writing this marker BEFORE `sendPayout` makes the state honest. From here the
 * row is `processing`, the cancel claim can no longer match it, and the refusal
 * it gets is the truth — the money may already be moving.
 *
 * Only a `pending` row is touched, so a webhook that settled the payout while
 * credentials were being resolved is never overwritten (`count === 0`).
 */
export async function markPayoutInFlight(input: { payoutIntentId: string }): Promise<boolean> {
  const claimed = await db.payoutIntent.updateMany({
    where: { id: input.payoutIntentId, status: 'pending' },
    // `ambiguous` is set HERE, not only after the provider answers. From the
    // moment the request goes out the outcome genuinely is unknown, and if the
    // process dies inside `sendPayout` no code ever gets the chance to say so.
    // Declaring it now means an abandoned claim is found by the machinery that
    // already exists: the `stuck-ambiguous` critical alert, the dashboard's
    // ambiguous count, and the idempotency guard that refuses a re-send.
    data: { status: 'processing', ambiguous: true },
  })
  return claimed.count > 0
}

export interface PayoutProcessResult {
  status: string
  failureReason: string | null
  providerPayoutId: string | null
  ambiguous: boolean
}

/**
 * Hand a committed payout to the provider.
 *
 * Called only after `debitWalletForPayout` succeeded. Every outcome writes an
 * audit row, because the question a year from now will be "what exactly did
 * LivePay say, and what did we tell them?" — and only this row answers it.
 */
export async function processPayout(data: {
  payoutIntentId: string
  amount: number
  currency: string
  phoneNumber: string
  reference: string
  providerCode: string
  description: string
  idempotencyKey: string
}): Promise<PayoutProcessResult> {
  const { payoutIntentId, amount, currency, phoneNumber, reference, providerCode, description } = data

  const payout = await db.payoutIntent.findUnique({
    where: { id: payoutIntentId },
    include: { application: true, tenant: true, provider: true },
  })

  if (!payout) throw new Error(`Payout ${payoutIntentId} not found`)
  if (isTerminalPayoutStatus(payout.status)) {
    return {
      status: payout.status,
      failureReason: payout.failureReason,
      providerPayoutId: payout.providerPayoutId,
      ambiguous: payout.ambiguous,
    }
  }

  let customCredentials: any = undefined
  if (payout.tenantId && payout.providerId) {
    const resolved = await resolveTenantOrPlatformCredentials(
      payout.tenantId,
      payout.providerId,
      payout.tenant?.code
    )
    if (!resolved) {
      throw new Error(`TENANT_CREDENTIALS_UNAVAILABLE: ${payout.tenant?.code ?? payout.tenantId}`)
    }
    // Same rule as the create handler, enforced here as the last line of
    // defence so no caller (a future route, a script, a retry path) can send a
    // tenant's money out of the platform account. `credentials === undefined`
    // means "use the platform env account", which for a tenant payout is
    // exactly what must never happen.
    const tenantOwned = resolved.source === 'tenant'
    if (!tenantOwned) {
      throw new Error(
        `TENANT_CREDENTIALS_NOT_OWNED: tenant="${payout.tenant?.code ?? payout.tenantId}" ` +
          `source=${resolved.source} — refusing to pay out of the platform account`
      )
    }
    customCredentials = resolved.credentials
  }

  const providerClient = getPaymentProvider(providerCode, customCredentials)
  if (typeof providerClient.sendPayout !== 'function') {
    throw new Error(`Provider ${providerCode} cannot send money — no payout adapter.`)
  }

  // Everything above only reads. From this call on money may move, so the row
  // must stop claiming "nothing was ever sent" — see `markPayoutInFlight`.
  //
  // The claim is a GATE, not a flag. Between the read at the top of this
  // function and here, something else may have settled the payout: a partner
  // cancelled it (refund paid), a provider "failed" webhook landed (refund
  // paid), or the poller confirmed it. Sending on a stale read in that case
  // pays the member for a payout whose debit was already returned — the tenant
  // then holds money it spent. `markPayoutInFlight` only matches a row that is
  // still `pending`, so a `false` here means the row moved and the send must
  // not happen. The caller's own state is the answer, not this attempt's.
  const claimed = await markPayoutInFlight({ payoutIntentId })
  if (!claimed) {
    const settled = await db.payoutIntent.findUnique({
      where: { id: payoutIntentId },
      select: { status: true, failureReason: true, providerPayoutId: true, ambiguous: true },
    })
    console.warn(
      `[payouts] NOT SENDING ${payout.reference}: its state changed while this attempt was ` +
        `preparing (now "${settled?.status ?? 'missing'}") — refusing to hand a stale read to the provider`
    )
    return {
      status: settled?.status ?? payout.status,
      failureReason: settled?.failureReason ?? payout.failureReason ?? null,
      providerPayoutId: settled?.providerPayoutId ?? payout.providerPayoutId ?? null,
      ambiguous: settled?.ambiguous ?? payout.ambiguous ?? false,
    }
  }

  let response
  try {
    response = await providerClient.sendPayout({
      amount,
      currency,
      phoneNumber,
      reference,
      description,
      idempotencyKey: data.idempotencyKey,
    })
  } catch (err: any) {
    const isNetworkAmbiguous =
      err?.name === 'AbortError' ||
      err?.name === 'TimeoutError' ||
      err?.code === 'ECONNRESET' ||
      err?.code === 'ETIMEDOUT' ||
      String(err?.message || '').includes('fetch failed') ||
      String(err?.message || '').startsWith('TENANT_CREDENTIALS_UNAVAILABLE:')

    const status = isNetworkAmbiguous ? 'processing' : 'failed'
    await db.$transaction([
      db.payoutIntent.updateMany({
        where: { id: payoutIntentId, status: { notIn: ['success', 'failed'] } },
        data: {
          status,
          ambiguous: isNetworkAmbiguous,
          failureReason: isNetworkAmbiguous
            ? `INITIATE_AMBIGUOUS: ${err?.message}`
            : String(err?.message || 'Payout initiation failed'),
        },
      }),
      db.payoutTransaction.create({
        data: {
          payoutIntentId,
          status: isNetworkAmbiguous ? 'initiate_ambiguous' : 'initiate_failed',
          rawProviderResponse: safeJsonStringify({ error: err?.message, name: err?.name, code: err?.code }),
          note: 'PAYOUT_INITIATE_ERROR',
        },
      }),
    ])

    if (!isNetworkAmbiguous) {
      // Definitely nothing moved — release the debit now, in the same flow, so
      // the wallet is not short while an operator investigates.
      await settlePayoutFailure({ payoutIntentId, reason: String(err?.message || 'Payout initiation failed') })
    }

    return {
      status,
      failureReason: String(err?.message || 'Payout initiation failed'),
      providerPayoutId: null,
      ambiguous: isNetworkAmbiguous,
    }
  }

  const isTerminal = response.status === 'success' || response.status === 'failed'
  const ambiguous = Boolean(response.ambiguous) || (response.success && !response.providerPayoutId)

  // ── Write the answer ONLY if this call still owns the row ─────────────────
  //
  // The update below is skipped for a row that is already `success` or
  // `failed`. It used to be the first half of a `$transaction` whose second
  // half recorded this response, and the recorded row was written regardless of
  // whether the first half matched anything. So a payout that failed and was
  // refunded *while this send was in flight* — a provider "failed" webhook
  // landing in the window — ended up `failed` in the row with the refund paid,
  // and simultaneously carrying a `PAYOUT_INITIATED … success` transaction row
  // from the send that lost the race. The audit trail then contradicted itself
  // about whether the money left, which is the one question it exists to answer.
  const updated = await db.payoutIntent.updateMany({
    where: { id: payoutIntentId, status: { notIn: ['success', 'failed'] } },
    data: {
      status: response.status,
      providerPayoutId: response.providerPayoutId ?? payout.providerPayoutId,
      failureReason: response.failureReason ?? null,
      ambiguous,
      ...(response.status === 'success' ? { completedAt: new Date() } : {}),
    },
  })

  if (updated.count === 0) {
    // Somebody settled this payout while the provider was answering (a webhook
    // or the poller got there first). `settlePayoutSuccess` and
    // `settlePayoutFailure` already refuse contradictory transitions and record
    // a `disputed` row for the operator, so the answer is not lost: record what
    // the provider said as a reconcilable fact rather than overwriting the row.
    // Did our answer CONTRADICT the settlement that beat us? That is the case
    // worth a human: the provider says the money moved while the row records a
    // refund (or the reverse), so it may be in two places at once. Record it as
    // `disputed`, the status the operator alert counts. An agreeing duplicate —
    // a redelivered success on a row already `success` — is benign and keeps
    // its own status.
    const settledRow = await db.payoutIntent.findUnique({
      where: { id: payoutIntentId },
      select: { status: true },
    })
    const contradicts = Boolean(settledRow?.status) && settledRow!.status !== response.status

    await db.payoutTransaction.create({
      data: {
        payoutIntentId,
        status: contradicts ? 'disputed' : response.status,
        rawProviderResponse: safeJsonStringify(response),
        note: contradicts
          ? `PAYOUT_INITIATED_RACED_SETTLEMENT | provider=${providerCode} answered "${response.status}" but the ` +
            `payout had already been settled "${settledRow!.status}" — row NOT overwritten, money may have ` +
            'moved twice, reconcile by reference'
          : `PAYOUT_INITIATED_RACED_SETTLEMENT | provider=${providerCode} answered "${response.status}" and the ` +
            'payout was settled the same way elsewhere — row NOT overwritten',
      },
    })
    return {
      status: response.status,
      failureReason: response.failureReason ?? null,
      providerPayoutId: response.providerPayoutId ?? null,
      ambiguous,
    }
  }

  await db.payoutTransaction.create({
    data: {
      payoutIntentId,
      status: response.status,
      rawProviderResponse: safeJsonStringify(response),
      note: `PAYOUT_INITIATED | provider=${providerCode} ambiguous=${ambiguous}`,
    },
  })

  if (response.status === 'failed' && !ambiguous) {
    await settlePayoutFailure({ payoutIntentId, reason: response.failureReason || 'Provider rejected the payout' })
  }

  if (isTerminal) {
    await enqueuePayoutNotification({
      payoutIntentId,
      status: response.status,
      failureReason: response.failureReason ?? null,
      providerPayoutId: response.providerPayoutId ?? null,
      rawMetadata: response.metadata,
    })
  }

  return {
    status: response.status,
    failureReason: response.failureReason ?? null,
    providerPayoutId: response.providerPayoutId ?? null,
    ambiguous,
  }
}

/**
 * Settle a payout that will never move money: mark it failed and give the
 * debited amount back.
 *
 * Idempotent: `reversePayoutDebit` is keyed on the payout, so calling this from
 * both the initiate path and the poller cannot double-credit.
 */
export async function settlePayoutFailure(input: {
  payoutIntentId: string
  reason: string
  providerStatus?: string
}): Promise<{ reversed: boolean; intentStatus: string }> {
  const payout = await db.payoutIntent.findUnique({
    where: { id: input.payoutIntentId },
    include: { application: true, tenant: true },
  })
  if (!payout) return { reversed: false, intentStatus: 'unknown' }

  const amountMinor = toMinorUnits(Number(payout.amount), payout.currency)

  // ── A settled payout can never be failed (and therefore never refunded) ────
  //
  // This check is what stands between a late/garbled "failed" callback and a
  // double payout. The sequence it prevents:
  //
  //   1. provider pays the member, success settles, wallet keeps the debit;
  //   2. a *failure* for the same reference arrives (provider retry with a
  //      stale status, a mis-routed callback, a reconciliation race);
  //   3. this function credits the debit back.
  //
  // The tenant would then hold the money AND the member would have received it.
  // `settlePayoutSuccess` already refuses the mirror case (success after
  // failed) and records it as `disputed`; this is the same rule in this
  // direction, and it must run BEFORE `reversePayoutDebit`, whose only guard
  // today is its own idempotency key (`:payout_reversal`) — which does not stop
  // a first-time reversal on a payout that actually succeeded.
  if (payout.status === 'success') {
    const alreadyDisputed = await db.payoutTransaction.findFirst({
      where: { payoutIntentId: payout.id, status: 'disputed' },
      select: { id: true },
    })
    if (!alreadyDisputed) {
      await db.payoutTransaction.create({
        data: {
          payoutIntentId: payout.id,
          status: 'disputed',
          rawProviderResponse: safeJsonStringify({
            reason: input.reason,
            providerStatus: input.providerStatus,
          }),
          note:
            'FAILURE_AFTER_SUCCESS | provider reported failure for a payout already settled as ' +
            'successful — debit NOT reversed, manual reconciliation required',
        },
      })
    }
    console.error(
      `[payouts] REFUSED to reverse a settled payout ${payout.reference}: ` +
        `provider later reported "${input.providerStatus ?? input.reason}"`
    )
    return { reversed: false, intentStatus: 'success' }
  }

  const updated = await db.payoutIntent.updateMany({
    where: { id: payout.id, status: { notIn: ['success'] } },
    data: {
      status: 'failed',
      failureReason: input.reason,
      ambiguous: false,
      completedAt: new Date(),
    },
  })

  // ── Refund ONLY if this call is the one that moved the row ────────────────
  //
  // The check at the top of this function reads `payout.status`, and a read is
  // not a lock. If a success commits between that read and here, the updateMany
  // above correctly does nothing (`notIn: ['success']`) — but the refund used
  // to run anyway, because reversal was never gated on it. The tenant was then
  // credited for a payout the provider had actually made: they held the money
  // and the member received it.
  //
  // `updated.count === 0` means the row was not in a state this call may fail
  // (it is already `success`, or another process settled it first). In that
  // case there is nothing to reverse, and reversing on a guess is precisely the
  // double-payout this function exists to prevent.
  //
  // `reversePayoutDebit` keeps its own idempotency key, so a genuine retry that
  // does win the transition still cannot double-credit.
  const reversal =
    updated.count > 0
      ? await reversePayoutDebit({
          payoutIntentId: payout.id,
          currency: payout.currency,
          amountMinor,
          reason: input.reason,
        })
      : { credited: false, walletId: null as string | null }

  if (updated.count > 0) {
    // If this payout was `ambiguous`, the provider had already been called and
    // may or may not have sent the money. The update above clears that flag, so
    // without recording it here the fact that this refund was a GUESS is
    // deleted by the very write that acts on the guess — leaving a row that
    // reads as a certain failure. If the provider later confirms it paid, the
    // late success finds nothing to warn anyone about.
    const wasAmbiguous = payout.ambiguous === true
    await db.payoutTransaction.create({
      data: {
        payoutIntentId: payout.id,
        status: wasAmbiguous ? 'disputed' : 'failed',
        rawProviderResponse: safeJsonStringify({ reason: input.reason, providerStatus: input.providerStatus }),
        note: reversal.credited
          ? wasAmbiguous
            ? `PAYOUT_FAILED_AMBIGUOUS | refunded ${minorUnitsToDecimalString(amountMinor, payout.currency)} ${payout.currency} back to the wallet on an UNKNOWN provider outcome — the provider may also have paid. Reconcile before trusting this balance.`
            : `PAYOUT_FAILED | debit reversed (${minorUnitsToDecimalString(amountMinor, payout.currency)} ${payout.currency} returned to wallet)`
          : 'PAYOUT_FAILED | no debit to reverse',
      },
    })

    await enqueuePayoutNotification({
      payoutIntentId: payout.id,
      status: 'failed',
      failureReason: input.reason,
      providerPayoutId: payout.providerPayoutId,
    })
  }

  return { reversed: reversal.credited, intentStatus: 'failed' }
}

/**
 * Record the outcome of a re-delivery against ONE payout notification row.
 *
 * Same reason as `recordNotificationRowOutcome` on the payment side: the
 * intent-wide recorders only move `pending` / `failed_retrying`, so a sweep that
 * re-sends a `dispatched` row would deliver the webhook and then leave the row
 * exactly as it was — re-sent on every tick, forever.
 */
export async function recordPayoutNotificationRowOutcome(
  notificationId: string,
  outcome: { delivered: true; statusCode: number; responseBody?: string | null }
  | { delivered: false; reason: string; statusCode?: number; permanent?: boolean }
): Promise<void> {
  const row = await db.payoutNotification.findUnique({
    where: { id: notificationId },
    select: { id: true, attemptCount: true, maxAttempts: true },
  })
  if (!row) return

  if (outcome.delivered) {
    await db.payoutNotification.update({
      where: { id: notificationId },
      data: {
        status: 'delivered',
        lastAttemptAt: new Date(),
        lastResponseStatus: outcome.statusCode,
        lastResponseBody: outcome.responseBody ? outcome.responseBody.slice(0, 2000) : null,
        nextRetryAt: null,
      },
    })
    return
  }

  const nextAttempt = (row.attemptCount ?? 0) + 1
  const maxAttempts = row.maxAttempts ?? 5
  const exhausted = isExhausted(nextAttempt, maxAttempts, outcome.permanent === true)

  await db.payoutNotification.update({
    where: { id: notificationId },
    data: {
      attemptCount: nextAttempt,
      status: exhausted ? 'failed_exhausted' : 'failed_retrying',
      lastAttemptAt: new Date(),
      lastResponseBody: outcome.reason.slice(0, 2000),
      ...(outcome.statusCode !== undefined ? { lastResponseStatus: outcome.statusCode } : {}),
      nextRetryAt: exhausted ? null : computeNextRetryAt(nextAttempt),
    },
  })
}

/**
 * Settle a payout the provider confirmed as successful.
 *
 * Nothing moves in the wallet — the debit was committed at initiation — so this
 * only records the terminal state, stamps `completedAt` and notifies the
 * partner. Idempotent through the status guard in `updateMany`.
 */
export async function settlePayoutSuccess(input: {
  payoutIntentId: string
  providerPayoutId?: string | null
  rawProviderResponse?: string
  note?: string
}): Promise<{ transitioned: boolean; intentStatus: string }> {
  const payout = await db.payoutIntent.findUnique({
    where: { id: input.payoutIntentId },
    include: { application: true, tenant: true },
  })
  if (!payout) return { transitioned: false, intentStatus: 'unknown' }

  if (payout.status === 'success') return { transitioned: false, intentStatus: 'success' }
  if (payout.status === 'failed') {
    // A provider that says "success" after we already failed and reversed would
    // mean money left the account and we credited it back. Do not silently flip
    // the wallet: record the conflict for an operator, exactly as a collection
    // refuses a late success after a failure.
    await db.payoutTransaction.create({
      data: {
        payoutIntentId: payout.id,
        status: 'disputed',
        rawProviderResponse: input.rawProviderResponse ?? null,
        note: `LATE_SUCCESS_AFTER_FAILED | provider reports success after the debit was reversed — manual reconciliation required`,
      },
    })
    return { transitioned: false, intentStatus: 'failed' }
  }

  const updated = await db.payoutIntent.updateMany({
    where: { id: payout.id, status: { notIn: ['success', 'failed'] } },
    data: {
      status: 'success',
      providerPayoutId: input.providerPayoutId || payout.providerPayoutId,
      failureReason: null,
      ambiguous: false,
      completedAt: new Date(),
    },
  })

  if (updated.count === 0) return { transitioned: false, intentStatus: payout.status }

  await db.payoutTransaction.create({
    data: {
      payoutIntentId: payout.id,
      status: 'success',
      rawProviderResponse: input.rawProviderResponse ?? null,
      note: input.note || 'PAYOUT_SETTLED_SUCCESS',
    },
  })

  await enqueuePayoutNotification({
    payoutIntentId: payout.id,
    status: 'success',
    failureReason: null,
    providerPayoutId: input.providerPayoutId ?? payout.providerPayoutId,
  })

  return { transitioned: true, intentStatus: 'success' }
}

// ─────────────────────────────────────────────────────────────────────────────
// Outbound partner notifications
// ─────────────────────────────────────────────────────────────────────────────

export async function recordPayoutNotificationDelivered(
  payoutIntentId: string,
  statusCode: number,
  responseBody?: string | null
): Promise<void> {
  await db.payoutNotification.updateMany({
    where: { payoutIntentId, status: { in: ['pending', 'failed_retrying'] } },
    data: {
      status: 'delivered',
      lastAttemptAt: new Date(),
      lastResponseStatus: statusCode,
      lastResponseBody: responseBody ? responseBody.slice(0, 2000) : null,
    },
  })
}

export async function recordPayoutNotificationFailure(
  payoutIntentId: string,
  reason: string,
  opts: { permanent?: boolean; statusCode?: number } = {}
): Promise<void> {
  const rows = await db.payoutNotification.findMany({
    where: { payoutIntentId, status: { in: ['pending', 'failed_retrying'] } },
    select: { id: true, attemptCount: true, maxAttempts: true },
  })

  for (const row of rows) {
    const nextAttempt = (row.attemptCount ?? 0) + 1
    const maxAttempts = row.maxAttempts ?? 5
    const exhausted = isExhausted(nextAttempt, maxAttempts, opts.permanent === true)

    await db.payoutNotification.update({
      where: { id: row.id },
      data: {
        attemptCount: nextAttempt,
        status: exhausted ? 'failed_exhausted' : 'failed_retrying',
        lastAttemptAt: new Date(),
        lastResponseBody: reason.slice(0, 2000),
        ...(opts.statusCode !== undefined ? { lastResponseStatus: opts.statusCode } : {}),
        nextRetryAt: exhausted ? null : computeNextRetryAt(nextAttempt),
      },
    })
  }
}

/**
 * Deliver a due `PayoutNotification` row. Mirrors `deliverQueuedNotification`
 * for collections — same headers, same secret resolution, same retry policy.
 */
export async function deliverQueuedPayoutNotification(row: {
  id: string
  url: string
  payload: string
  applicationId: string
}, opts: {
  fallbackSecret?: string | null
  fallbackSecrets?: string[]
  /** The payout's tenant, so its own signing secret is used when it has one. */
  tenant?: { id?: string; code?: string; webhookSecretEncrypted?: string | null } | null
} = {}): Promise<{
  success: boolean
  error?: string
  statusCode?: number
  responseBody?: string
}> {
  const application = await db.application.findUnique({
    where: { id: row.applicationId },
    select: {
      code: true,
      baseUrl: true,
      webhookPath: true,
      internalSecretRef: true,
      apiKey: true,
      webhookSecretEncrypted: true,
    },
  })

  const effectiveUrl = application ? resolvePartnerWebhookUrl(application) : row.url

  try {
    await validateSafeUrl(effectiveUrl)
  } catch (urlErr: any) {
    return { success: false, error: `Unsafe webhook URL: ${urlErr?.message}`, statusCode: 0 }
  }

  // Tenant-scoped signing first. `opts.tenant` is the payout's tenant when the
  // caller already holds it; a tenant with its own secret signs with that key
  // and nothing else, so the application-wide secret cannot verify it. Falls
  // back (loudly, via the returned warnings) to the application secret for the
  // tenants that have not been given one yet.
  const signing = resolveOutboundSigningSecrets({
    tenant: (opts as { tenant?: { id?: string; code?: string; webhookSecretEncrypted?: string | null } | null }).tenant ?? null,
    application: application ?? null,
  })
  for (const warning of signing.warnings) console.warn(warning)

  const primarySecret = signing.primary
  const extraFallbacks =
    signing.source === 'tenant'
      ? [...(opts.fallbackSecrets ?? [])]
      : [
          ...(opts.fallbackSecrets ?? []),
          ...signing.fallbacks,
          ...fallbackSigningSecretsFromRow(application),
        ]

  const sendOnce = async (secret: string | null | undefined) => {
    // Same rule as the collection path in `payments.ts`: a null secret makes
    // `buildNotificationHeaders` omit the signature headers, and the request
    // would reach the partner as an unsigned body that they can only answer
    // with 401 — which we then record as a permanent rejection caused by us.
    // Refuse locally instead, with a status of 0 ("nothing was attempted").
    if (!secret || !String(secret).trim()) {
      return {
        ok: false,
        status: 0,
        bodyText:
          'Refusing to send an unsigned payout notification: no usable signing secret for this application. ' +
          'Rotate the webhook secret in Setup, or check APP_ENCRYPTION_KEY if a secret is stored but cannot be decrypted.',
      }
    }

    const headers = buildNotificationHeaders(secret, row.payload)
    const res = await safeFetch(effectiveUrl, {
      method: 'POST',
      headers,
      body: row.payload,
      signal: AbortSignal.timeout(10_000),
    })
    const bodyText = await res.text().catch(() => '')
    return { ok: res.ok, status: res.status, bodyText }
  }

  try {
    let attempt = await sendOnce(primarySecret)

    if (!attempt.ok && (attempt.status === 401 || attempt.status === 403)) {
      const tried = new Set<string>(primarySecret ? [primarySecret] : [])
      // A tenant that has its own secret gets exactly one candidate: itself.
      // `opts.fallbackSecret` is the application API key — shared by every
      // tenant — so accepting it here would let a payout the tenant key could
      // not satisfy be satisfied by the credential all its siblings hold.
      const sharedCandidates = signing.source === 'tenant' ? [] : [opts.fallbackSecret]
      const candidates = [...sharedCandidates, ...extraFallbacks].filter(
        (s): s is string => typeof s === 'string' && s.trim().length > 0 && !tried.has(s)
      )
      for (const candidate of candidates) {
        tried.add(candidate)
        attempt = await sendOnce(candidate)
        if (attempt.ok || (attempt.status !== 401 && attempt.status !== 403)) break
      }
    }

    if (attempt.ok) {
      return { success: true, statusCode: attempt.status, responseBody: attempt.bodyText }
    }

    const permanent = isPermanentHttpFailure(attempt.status)
    return {
      success: false,
      statusCode: attempt.status,
      responseBody: attempt.bodyText,
      error: `HTTP ${attempt.status}${attempt.bodyText ? `: ${attempt.bodyText.slice(0, 500)}` : ''}${permanent ? ' (permanent)' : ''}`,
    }
  } catch (err: any) {
    return { success: false, error: err instanceof Error ? err.message : 'Unknown delivery error' }
  }
}

/**
 * Create and deliver the partner webhook for a payout.
 *
 * Signed with the same scheme as a collection (see `notification-signature.ts`),
 * so a partner's existing verifier works unchanged. The payload carries
 * `direction: 'payout'` so the partner can route it without sniffing fields.
 */
export async function enqueuePayoutNotification(data: {
  payoutIntentId: string
  status: string
  failureReason?: string | null
  providerPayoutId?: string | null
  rawMetadata?: unknown
}): Promise<void> {
  // Notifying a partner is best-effort and must never be able to fail the money
  // path: a payout whose debit was already reversed has still been correctly
  // settled even if the partner cannot be told right now (the retry worker and
  // the audit trail pick it up). This is the same contract
  // `enqueueWebhookNotification` has for collections.
  try {
    await enqueuePayoutNotificationUnsafe(data)
  } catch (err) {
    console.error(`[payouts] Could not enqueue partner notification for ${data.payoutIntentId}:`, err)
  }
}

async function enqueuePayoutNotificationUnsafe(data: {
  payoutIntentId: string
  status: string
  failureReason?: string | null
  providerPayoutId?: string | null
  rawMetadata?: unknown
}): Promise<void> {
  const payout = await db.payoutIntent.findUnique({
    where: { id: data.payoutIntentId },
    include: { application: true, tenant: true },
  })
  if (!payout) return
  if (!payout.application) {
    console.error(`[payouts] Payout ${payout.id} has no application row; cannot resolve a webhook URL`)
    return
  }

  const url = resolvePartnerWebhookUrl(payout.application)
  const metadata = safeJsonObject(payout.metadata)

  const payloadObject = {
    direction: 'payout',
    payoutIntentId: payout.id,
    reference: payout.reference,
    status: data.status,
    amount: Number(payout.amount),
    currency: payout.currency,
    providerPayoutId: data.providerPayoutId ?? payout.providerPayoutId ?? null,
    failureReason: data.failureReason ?? null,
    externalEntityId: payout.externalEntityId,
    tenantId: payout.tenantId,
    tenantCode: payout.tenant?.code ?? null,
    fundingStatus: fundingStatusFromMetadata(metadata),
    metadata,
  }
  const payloadString = safeJsonStringify(payloadObject)

  try {
    await validateSafeUrl(url)
  } catch (urlErr: any) {
    await recordPayoutNotificationFailure(payout.id, `Unsafe webhook URL: ${urlErr?.message}`, { permanent: true })
    return
  }

  // Always record the row first: the partner-facing audit trail must exist even
  // if the synchronous delivery below dies with the request.
  const notification = await db.payoutNotification.create({
    data: {
      payoutIntentId: payout.id,
      applicationId: payout.applicationId,
      url,
      payload: payloadString,
      status: 'pending',
      attemptCount: 0,
      maxAttempts: 5,
      nextRetryAt: new Date(),
    },
  })

  const fallbackSecret = payout.application.apiKey ?? null
  const fallbackSecrets = fallbackSigningSecretsFromRow(payout.application)

  try {
    const outcome = await deliverQueuedPayoutNotification(
      {
        id: notification.id,
        url,
        payload: payloadString,
        applicationId: payout.applicationId,
      },
      // The payout's tenant travels with the delivery so its own signing
      // secret is the one that signs. This is the call site that knows it;
      // the cron retry path re-resolves from the notification row.
      { fallbackSecret, fallbackSecrets, tenant: payout.tenant ?? null }
    )

    if (outcome.success) {
      await recordPayoutNotificationDelivered(payout.id, outcome.statusCode ?? 200, outcome.responseBody)
    } else {
      const permanent = Boolean(outcome.error?.includes('(permanent)'))
      await recordPayoutNotificationFailure(payout.id, outcome.error || 'Delivery failed', {
        permanent,
        statusCode: outcome.statusCode,
      })
    }
  } catch (err) {
    await recordPayoutNotificationFailure(
      payout.id,
      err instanceof Error ? err.message : 'Unknown delivery error'
    )
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Reconciliation
// ─────────────────────────────────────────────────────────────────────────────

export interface PayoutReconcileResult {
  payoutIntentId?: string
  reference?: string
  status: string
  failureReason: string | null
  transitioned: boolean
  providerHttpStatus?: number
  providerFailureReason?: string
}

/**
 * Poll the provider for one payout and settle it when it is terminal.
 *
 * The amount check is deliberately strict and identical in spirit to the
 * collection gate: a provider that reports a *different* amount for a withdrawal
 * is either talking about another transaction or has moved the wrong money, and
 * neither may be settled silently.
 */
export async function reconcileSinglePayoutById(
  payoutIntentId: string,
  opts: { note?: string } = {}
): Promise<PayoutReconcileResult | null> {
  const payout = await db.payoutIntent.findUnique({
    where: { id: payoutIntentId },
    include: { provider: true, application: true, tenant: true },
  })

  if (!payout) return null
  if (isTerminalPayoutStatus(payout.status)) {
    return {
      payoutIntentId: payout.id,
      reference: payout.reference,
      status: payout.status,
      failureReason: payout.failureReason,
      transitioned: false,
    }
  }
  if (!payout.provider?.code) {
    return {
      payoutIntentId: payout.id,
      reference: payout.reference,
      status: payout.status,
      failureReason: payout.failureReason,
      transitioned: false,
    }
  }

  let customCredentials: any = undefined
  if (payout.tenantId && payout.providerId) {
    const resolved = await resolveTenantOrPlatformCredentials(
      payout.tenantId,
      payout.providerId,
      payout.tenant?.code
    )
    // No credentials means we cannot verify anything. Do NOT fall back to
    // platform credentials for a tenant's money, and do not touch the status.
    if (!resolved) {
      return {
        payoutIntentId: payout.id,
        reference: payout.reference,
        status: payout.status,
        failureReason: payout.failureReason,
        transitioned: false,
      }
    }
    // `processPayout` refuses a tenant payout whose credentials are not the
    // tenant's own; this poll must hold the same line. Without it, a tenant
    // payout with no credentials in Setup would be looked up on the PLATFORM
    // account, and a same-reference collision there would confirm a tenant
    // payout the platform never sent — settling an unbacked payout against
    // the platform's money. Returning without touching the status leaves the
    // row for a human instead, which is the safe answer for unknown money.
    if (resolved.source !== 'tenant') {
      console.warn(
        `[payouts] Refusing to reconcile ${payout.reference} against platform credentials: ` +
          `tenant="${payout.tenant?.code ?? payout.tenantId}" source=${resolved.source}`
      )
      return {
        payoutIntentId: payout.id,
        reference: payout.reference,
        status: payout.status,
        failureReason: payout.failureReason,
        transitioned: false,
        providerFailureReason: `RECONCILE_CREDENTIALS_NOT_OWNED: source=${resolved.source}`,
      }
    }
    customCredentials = resolved.credentials
  }

  const providerClient = getPaymentProvider(payout.provider.code, customCredentials)
  if (typeof providerClient.checkPayoutStatus !== 'function') {
    return {
      payoutIntentId: payout.id,
      reference: payout.reference,
      status: payout.status,
      failureReason: payout.failureReason,
      transitioned: false,
    }
  }

  // A provider that throws (network, DNS, a malformed body) must not abort the
  // caller's whole sweep: `reconcileProcessingPayouts` polls these in a loop and
  // reports `strandedBeyondWindow` for anything it never reaches. An exception
  // here used to propagate out of the sweep entirely, so one bad row could stop
  // every other in-flight payout from being reconciled — including the
  // `ambiguous` ones whose money state is unknown. Treat it as "not confirmed".
  let statusResult: Awaited<ReturnType<NonNullable<PaymentProvider['checkPayoutStatus']>>>
  try {
    statusResult = await providerClient.checkPayoutStatus(
      payout.reference,
      payout.currency,
      payout.providerPayoutId || undefined
    )
  } catch (pollErr: any) {
    console.warn(
      `[payouts] Status poll threw for ${payout.reference} — leaving it in "${payout.status}":`,
      pollErr?.message || pollErr
    )
    await db.payoutIntent
      .update({ where: { id: payout.id }, data: { lastPolledAt: new Date() } })
      .catch(() => {})
    return {
      payoutIntentId: payout.id,
      reference: payout.reference,
      status: payout.status,
      failureReason: payout.failureReason,
      transitioned: false,
      providerFailureReason: `POLL_THREW: ${pollErr?.message || 'unknown error'}`,
    }
  }

  await db.payoutIntent
    .update({ where: { id: payout.id }, data: { lastPolledAt: new Date() } })
    .catch(() => {})
  // `update` on a missing row throws; the guard above makes that impossible,
  // but the catch keeps a dead poll from breaking the sweep.

  const mapped = classifyPayoutProviderStatus(statusResult.status)
  const confirmed =
    statusResult.success === true &&
    (mapped === 'success' || mapped === 'failed') &&
    payoutAmountMatches(payout.amount, payout.currency, statusResult.amount) &&
    (!statusResult.currency ||
      String(statusResult.currency).toUpperCase() === String(payout.currency).toUpperCase()) &&
    providerIdMatches(payout.reference, payout.providerPayoutId, statusResult.providerPaymentId)

  const raw = safeJsonStringify(statusResult)

  if (!confirmed) {
    if (statusResult.success && statusResult.amount !== undefined && !payoutAmountMatches(payout.amount, payout.currency, statusResult.amount)) {
      await db.payoutTransaction.create({
        data: {
          payoutIntentId: payout.id,
          status: 'disputed',
          rawProviderResponse: raw,
          note: `AMOUNT_MISMATCH expected ${Number(payout.amount)} ${payout.currency}, provider reported ${statusResult.amount} ${statusResult.currency ?? ''}`,
        },
      })
    }
    return {
      payoutIntentId: payout.id,
      reference: payout.reference,
      status: payout.status,
      failureReason: payout.failureReason,
      transitioned: false,
      providerHttpStatus: statusResult.httpStatus,
      providerFailureReason: statusResult.failureReason,
    }
  }

  if (mapped === 'success') {
    const settled = await settlePayoutSuccess({
      payoutIntentId: payout.id,
      providerPayoutId: statusResult.providerPaymentId || payout.providerPayoutId,
      rawProviderResponse: raw,
      note: opts.note || 'PAYOUT_LIVE_STATUS_RECONCILIATION',
    })
    const refreshed = await db.payoutIntent.findUnique({ where: { id: payout.id } })
    return {
      payoutIntentId: payout.id,
      reference: payout.reference,
      status: refreshed?.status ?? settled.intentStatus,
      failureReason: refreshed?.failureReason ?? null,
      transitioned: settled.transitioned,
      providerHttpStatus: statusResult.httpStatus,
    }
  }

  const settled = await settlePayoutFailure({
    payoutIntentId: payout.id,
    reason: statusResult.failureReason || 'Provider reported the withdrawal failed',
    providerStatus: statusResult.status,
  })
  return {
    payoutIntentId: payout.id,
    reference: payout.reference,
    status: settled.intentStatus,
    failureReason: statusResult.failureReason || null,
    transitioned: settled.intentStatus === 'failed',
    providerHttpStatus: statusResult.httpStatus,
    providerFailureReason: statusResult.failureReason,
  }
}

/** Currency-aware exact comparison of a provider-reported payout amount. */
export function payoutAmountMatches(expected: unknown, currency: string, reported: unknown): boolean {
  if (reported === undefined || reported === null || reported === '') return true
  try {
    return toMinorUnits(Number(expected), currency) === toMinorUnits(Number(reported), currency)
  } catch {
    return false
  }
}

/**
 * A provider that answers with a *different* transaction id is answering about a
 * different transaction. Ignore our own placeholder (when LivePay stored the
 * customer reference as the id) but never ignore a real mismatch.
 */
export function providerIdMatches(
  reference: string,
  storedId: string | null | undefined,
  reportedId: string | null | undefined
): boolean {
  if (!storedId || !reportedId) return true
  if (storedId === reference) return true
  return storedId === reportedId
}

export interface PayoutSweepResult {
  polled: number
  transitioned: number
  strandedBeyondWindow: number
  details: PayoutReconcileResult[]
}

/**
 * Bounded sweep over non-terminal payouts, mirroring `reconcileProcessingPayments`.
 *
 * `ambiguous` payouts are polled first: those are the ones where money may have
 * moved and we do not know. A payout older than the window is counted, never
 * silently dropped.
 */
export async function reconcileProcessingPayouts(
  opts: {
    limit?: number
    minAgeMs?: number
    minPollIntervalMs?: number
    budgetMs?: number
    maxAgeDays?: number
    now?: number
  } = {}
): Promise<PayoutSweepResult> {
  const limit = opts.limit ?? 12
  const minAgeMs = opts.minAgeMs ?? 5_000
  const minPollIntervalMs = opts.minPollIntervalMs ?? 10_000
  const budgetMs = opts.budgetMs ?? 8_000
  const maxAgeDays = opts.maxAgeDays ?? 30
  const now = opts.now ?? Date.now()
  const startedAt = Date.now()

  const oldestEligible = new Date(now - maxAgeDays * 24 * 60 * 60 * 1000)
  const createdCutoff = new Date(now - minAgeMs)
  const pollCutoff = new Date(now - minPollIntervalMs)

  let polled = 0
  let transitioned = 0
  let strandedBeyondWindow = 0
  const details: PayoutReconcileResult[] = []

  try {
    const candidates = await db.payoutIntent.findMany({
      where: {
        status: { in: ['pending', 'processing'] },
        createdAt: { lte: createdCutoff, gte: oldestEligible },
        ...(minPollIntervalMs > 0
          ? { OR: [{ lastPolledAt: null }, { lastPolledAt: { lte: pollCutoff } }] }
          : {}),
      },
      select: { id: true },
      orderBy: [{ ambiguous: 'desc' }, { lastPolledAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }],
      take: limit,
    })

    try {
      strandedBeyondWindow = await db.payoutIntent.count({
        where: {
          status: { in: ['pending', 'processing'] },
          createdAt: { lt: oldestEligible },
        },
      })
    } catch (countErr) {
      console.warn('[payouts] Could not count payouts outside the sweep window:', countErr)
    }

    for (const item of candidates) {
      if (Date.now() - startedAt >= budgetMs) break
      polled++
      try {
        const res = await reconcileSinglePayoutById(item.id, { note: 'PAYOUT_AUTO_RECONCILE_SWEEP' })
        if (res) {
          details.push(res)
          if (res.transitioned) transitioned++
        }
      } catch (itemErr) {
        console.warn(`[payouts] Error polling payout ${item.id}:`, itemErr)
      }
    }
  } catch (err) {
    console.warn('[payouts] Payout sweep warning:', err)
  }

  return { polled, transitioned, strandedBeyondWindow, details }
}

// ─────────────────────────────────────────────────────────────────────────────
// Read helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Major-unit balance for a tenant wallet, for API responses and checks. */
export async function getWalletBalance(tenantId: string, appCode: string, currency: string) {
  const wallet = await db.walletAccount.findUnique({
    where: { tenantId_appCode_currency: { tenantId, appCode, currency } },
  })

  return {
    walletId: wallet?.id ?? null,
    currency,
    balanceMinor: wallet?.balanceMinor ?? 0n,
    balance: fromMinorUnits(wallet?.balanceMinor ?? 0n, currency),
    // BigInt does not survive JSON.stringify, so it is exposed as a decimal
    // string too. This was a documented landmine before the first endpoint that
    // returned a wallet balance — this is that endpoint.
    balanceMinorString: (wallet?.balanceMinor ?? 0n).toString(),
  }
}
