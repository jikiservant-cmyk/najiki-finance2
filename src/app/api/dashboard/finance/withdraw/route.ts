// Platform withdrawal — pay money OUT of the platform's own LivePay account.
//
// This is deliberately a different operation from `POST /api/payouts`, not a
// flag on it:
//
//   • `/api/payouts` is a PARTNER route. It pays a tenant's money out of the
//     TENANT's provider account and is authenticated with a partner API key.
//   • this route is a PLATFORM route. It pays the platform's money out of the
//     PLATFORM account, is authenticated by a super-admin session, and is the
//     only place in the system where a payout is allowed to run on platform
//     credentials.
//
// They share the dangerous parts (`processPayout`, the debit/reversal, the
// partner notification) so the safety properties are identical: debit before
// the provider call, idempotency, and never a blind retry after an ambiguous
// answer. What differs is whose money it is and who is allowed to move it.
//
// The platform has no tenant wallet, so the "wallet" here is the platform float
// as the provider reports it. The check before sending is therefore the LIVE
// provider balance (not a ledger), because a ledger cannot know about fees or
// a top-up made in the LivePay dashboard.

import { NextResponse } from 'next/server'
import { randomBytes } from 'crypto'
import { readJsonWithLimit } from '@/lib/request-body'
import { checkRateLimit } from '@/lib/rate-limit'
import { db } from '@/lib/db'
import { requireSuperAdmin } from '@/lib/auth'
import {
  getPaymentProvider,
  getPayoutProviders,
  isPayoutCapable,
  providerDisplayName,
} from '@/lib/providers'
import { cleanApiKeyValue, cleanCredentialValue } from '@/lib/tenant-credentials'
import { checkPayoutPhone } from '@/lib/payout-security'
import { resolvePayoutMaxMinor, resolvePayoutMinMinor } from '@/lib/payout-policy'
import { processPayout } from '@/lib/payouts'
import { minorUnitsToDecimalString, toMinorUnits } from '@/lib/money'

export const maxDuration = 60
export const dynamic = 'force-dynamic'

/**
 * Platform reference. Distinct prefix (`PLT-OUT-`) from both collections and
 * tenant withdrawals so that:
 *   • the inbound webhook resolves it without ambiguity,
 *   • an operator reading a bank statement can tell immediately whose money it
 *     was, and
 *   • a tenant reference can never collide with it.
 * Whole thing stays inside LivePay's 30-character reference limit.
 */
/**
 * Ceiling on a withdrawal request body. The whole document is three fields; 32 KB
 * is generous by two orders of magnitude and still bounds what the function must
 * buffer before it can validate anything.
 */
const MAX_WITHDRAW_BODY_BYTES = 32 * 1024

function generatePlatformReference(): string {
  const stamp = Date.now().toString(16).slice(-8)
  const noise = randomBytes(5).toString('hex')
  return `PLT-OUT-${stamp}-${noise}`
}

export async function POST(request: Request) {
  try {
    await requireSuperAdmin()

    const parsedBody = await readJsonWithLimit(request, MAX_WITHDRAW_BODY_BYTES)
    if (!parsedBody.ok) {
      if (parsedBody.reason === 'too-large') {
        return NextResponse.json({ error: 'Payload too large' }, { status: 413 })
      }
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }
    const body: any = parsedBody.data

    // ── Validate the destination before touching anything ───────────────────
    const phoneCheck = checkPayoutPhone(body.phoneNumber)
    if (!phoneCheck.ok) {
      return NextResponse.json(
        { error: phoneCheck.detail ?? phoneCheck.reason ?? 'Invalid phone number', code: phoneCheck.reason },
        { status: 400 }
      )
    }

    const currency = String(body.currency || 'UGX').trim().toUpperCase()
    const amount = Number(body.amount)
    if (!Number.isFinite(amount) || amount <= 0) {
      return NextResponse.json({ error: 'amount must be a positive number' }, { status: 400 })
    }

    // Same bounds as a tenant withdrawal, expressed in minor units so the two
    // paths can never disagree about what an acceptable amount is.
    const amountMinor = toMinorUnits(amount, currency)
    const minMinor = resolvePayoutMinMinor()
    const maxMinor = resolvePayoutMaxMinor()
    if (amountMinor < minMinor || amountMinor > maxMinor) {
      return NextResponse.json(
        {
          error:
            amountMinor < minMinor
              ? `Platform withdrawal is below the minimum of ${minorUnitsToDecimalString(minMinor, currency)} ${currency}.`
              : `Platform withdrawal is above the single-payment maximum of ${minorUnitsToDecimalString(maxMinor, currency)} ${currency}.`,
          code: 'PAYOUT_AMOUNT_OUT_OF_BOUNDS',
          minimum: Number(minorUnitsToDecimalString(minMinor, currency)),
          maximum: Number(minorUnitsToDecimalString(maxMinor, currency)),
        },
        { status: 400 }
      )
    }

    // ── Platform provider + credentials ─────────────────────────────────────
    const payoutProviders = getPayoutProviders()
    const providerCode = String(body.providerCode || payoutProviders[0] || 'livepay')
    if (!isPayoutCapable(providerCode)) {
      return NextResponse.json(
        {
          error: `Provider "${providerCode}" cannot send money.`,
          availableProviders: payoutProviders,
        },
        { status: 400 }
      )
    }

    const platformApiKey = cleanApiKeyValue(process.env.LIVEPAY_API_KEY)
    const platformAccountNo = cleanCredentialValue(
      process.env.LIVEPAY_ACCOUNT_NO || process.env.LIVEPAY_ACCOUNT_NUMBER
    )
    if (!platformApiKey || !platformAccountNo) {
      return NextResponse.json(
        {
          error:
            'The platform LivePay account is not configured (LIVEPAY_API_KEY / LIVEPAY_ACCOUNT_NO). ' +
            'A platform withdrawal always pays from the platform account.',
          code: 'PLATFORM_CREDENTIALS_MISSING',
        },
        { status: 503 }
      )
    }

    const provider = await db.provider.findFirst({ where: { code: providerCode } })
    if (!provider) {
      return NextResponse.json({ error: `Provider "${providerCode}" is not configured.` }, { status: 503 })
    }

    // ── Does the provider actually hold the money? ──────────────────────────
    // Checked against LivePay, not a ledger. If the balance cannot be read the
    // withdrawal is refused rather than sent blind: paying out of an unknown
    // float is how an account goes overdrawn and a partner's settlement stops.
    const client = getPaymentProvider(providerCode)
    if (typeof client.checkBalance === 'function') {
      const balance = await client.checkBalance(currency)
      if (!balance.success || balance.balance === null) {
        return NextResponse.json(
          {
            error:
              balance.failureReason ||
              'Could not read the platform LivePay balance, so the withdrawal was not sent.',
            code: 'PLATFORM_BALANCE_UNAVAILABLE',
          },
          { status: 503 }
        )
      }
      if (balance.balance < amount) {
        return NextResponse.json(
          {
            error: `The platform ${providerDisplayName(providerCode)} account holds ${balance.balance} ${currency}, which is less than ${amount} ${currency}.`,
            code: 'PLATFORM_INSUFFICIENT_BALANCE',
            available: balance.balance,
            currency,
          },
          { status: 409 }
        )
      }
    }

    // ── Create the payout row ───────────────────────────────────────────────
    // A platform payout belongs to the platform application when one exists, so
    // it appears in the same tables and the same webhook resolution as every
    // other payout. `tenantId` is null: no tenant's balance sheet is involved.
    const platformApplication =
      (await db.application.findFirst({ where: { code: 'platform' } })) ??
      (await db.application.findFirst({ orderBy: { createdAt: 'asc' } }))

    if (!platformApplication) {
      return NextResponse.json(
        { error: 'No application row exists to attribute a platform payout to.' },
        { status: 503 }
      )
    }

    const reference = generatePlatformReference()
    const metadata = {
      scope: 'platform',
      initiatedBy: 'super-admin-dashboard',
      credentialSource: 'platform',
      requestedCurrency: currency,
      note: typeof body.description === 'string' ? body.description.slice(0, 200) : undefined,
    }

    // ── Serialise the check-then-send window ────────────────────────────────
    //
    // Placed here, not earlier, on purpose. Everything above this line is
    // validation, credential lookup or a read-only balance check — none of it can
    // move money, and charging a token for it would let a malformed request lock
    // out a real withdrawal for a minute. This is the last instruction before the
    // first durable write, so exactly the requests that are about to commit are
    // the ones that consume the budget.
    //
    // Why a limit of ONE per minute: the balance was read a few lines up, and the
    // reference is minted per request, so LivePay's idempotency key cannot
    // deduplicate two in-flight withdrawals. Two concurrent requests both read
    // the same balance and both pass the check, paying out twice against money the
    // account may not hold. With a single slot, the second request is refused at
    // the gate before it can create a row or call the provider — the race stops
    // existing rather than merely becoming rare.
    //
    // Honest about the guarantee: with Redis configured (the supported production
    // configuration) the limiter is atomic across instances and this is a hard
    // barrier. On the in-memory fallback the bucket is per-instance, so two
    // requests landing on different serverless instances could still both pass —
    // there it is a strong mitigation, not a proof. Set ENFORCE_REDIS_RATELIMIT=true
    // in production if platform withdrawals must be strictly serialised.
    //
    // The UI already disables the button while submitting (finance/page.tsx), so
    // reaching this race at all needs two tabs, two operators, or a direct call.
    const withdrawDecision = await checkRateLimit('platform-withdraw', 'dashboard', { tokens: 1, window: '1 m' })
    if (!withdrawDecision.ok) {
      const headers: Record<string, string> = {}
      if (withdrawDecision.retryAfter) headers['Retry-After'] = withdrawDecision.retryAfter
      return NextResponse.json({ error: withdrawDecision.message }, { status: withdrawDecision.status, headers })
    }

    const payoutIntent = await db.payoutIntent.create({
      data: {
        applicationId: platformApplication.id,
        tenantId: null,
        providerId: provider.id,
        externalEntityId: null,
        reference,
        // Platform withdrawals are created by a human on a dashboard, one at a
        // time; there is no partner retry loop to protect against, so the
        // reference is a sufficient idempotency key.
        idempotencyKey: reference,
        amount,
        currency,
        phoneNumber: phoneCheck.normalized,
        status: 'pending',
        metadata: JSON.stringify(metadata),
      },
    })

    // ── Send it ─────────────────────────────────────────────────────────────
    const result = await processPayout({
      payoutIntentId: payoutIntent.id,
      amount,
      currency,
      phoneNumber: phoneCheck.normalized,
      reference,
      providerCode,
      description: typeof body.description === 'string' ? body.description : 'Platform withdrawal',
      // A human-triggered platform payout has no caller retry loop, and the
      // reference is already unique per attempt.
      idempotencyKey: reference,
    })

    const refreshed = await db.payoutIntent.findUnique({ where: { id: payoutIntent.id } })
    const ambiguous = refreshed?.ambiguous === true && refreshed.status === 'processing'

    console.log(
      `[finance] platform withdrawal ${reference} status=${refreshed?.status} ` +
        `amount=${amount} ${currency} ambiguous=${ambiguous} phone=${phoneCheck.normalized.slice(0, 4)}****`
    )

    return NextResponse.json(
      {
        payoutId: payoutIntent.id,
        reference,
        status: refreshed?.status ?? result.status,
        amount,
        currency,
        providerCode,
        providerPayoutId: refreshed?.providerPayoutId ?? null,
        // True is the one answer that must never be retried by hand: the money
        // may already have left. Poll the reference until it clears.
        ambiguous,
        failureReason: refreshed?.failureReason ?? null,
        scope: 'platform',
      },
      { status: 200 }
    )
  } catch (error: any) {
    console.error('[finance] platform withdrawal error:', error)
    if (error?.message === 'Unauthorized') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    if (error?.message?.includes('Forbidden') || error?.message?.includes('Super Admin')) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }
    return NextResponse.json({ error: error?.message || 'Internal server error' }, { status: 500 })
  }
}
