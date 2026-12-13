// Shared handler for POST /api/payouts (and its /api/payouts/intent alias).
//
// This is the disbursement mirror of `payment-intent-handler.ts`, and the
// ordering is the same, for the same reasons:
//
//   1. rate limit (cheap, before touching the DB)
//   2. authenticate the API key     ← before anything that reveals data
//   3. validate + normalise the body
//   4. idempotency lookup, scoped to the authenticated application
//   5. resolve tenant + provider
//   6. DEBIT the wallet (conditional, atomic — see payouts.ts)
//   7. create the payout row, then call the provider
//
// Step 6 before step 7 is deliberate. If the provider is called first and the
// debit second, a crash between them sends money that was never deducted from
// any wallet. If the debit is first and the process dies before the provider is
// called, the worst case is a `pending` payout whose debit is reversed by the
// reconciliation sweep — a recoverable state, and the only direction in which
// an interruption is safe.

import { NextResponse } from 'next/server'
import { randomBytes } from 'crypto'
import { db } from '@/lib/db'
import { getPaymentProvider, getPayoutProviders, isPayoutCapable, providerDisplayName } from '@/lib/providers'
import { CreatePayoutRequestSchema } from '@/lib/schemas'
import { checkRateLimit, clientIdentifier, tenantScopedKey } from '@/lib/rate-limit'
import { findApplicationByApiKey } from '@/lib/application-auth'
import { resolveTenantOrPlatformCredentials } from '@/lib/tenant-credentials'
import { appRequiresTenantCredentials } from '@/lib/constants'
import { toMinorUnits, minorUnitsToDecimalString } from '@/lib/money'
import { safeJsonObject } from '@/lib/json'
import { checkPayoutPhone, resolvePayoutTenant } from '@/lib/payout-security'
import { recordPayoutRejection } from '@/lib/payout-rejections'
import { readJsonWithLimit } from '@/lib/request-body'
import {
  decidePayoutBalance,
  isTerminalPayoutStatus,
  resolvePayoutLedgerMode,
  resolvePayoutMaxMinor,
  resolvePayoutMinMinor,
} from '@/lib/payout-policy'
import {
  debitWalletForPayout,
  processPayout,
  reversePayoutDebit,
} from '@/lib/payouts'
import { paymentCorsHeaders } from '@/lib/payment-intent-handler'

/**
 * `SACCO-OUT-<time>-<rand>` — the `OUT` segment is fixed, not the caller's
 * reason code.
 *
 * It is the only thing that tells a withdrawal reference from a collection one
 * at a glance in a provider dashboard, and the inbound webhook resolves a
 * reference against `payment_intents` first. A reason-derived segment ("SAV")
 * would produce references indistinguishable from deposits.
 */
function generatePayoutReference(appCode: string): string {
  const time = Date.now().toString(16).slice(-8).toUpperCase()
  const rand = randomBytes(5).toString('hex').toUpperCase()
  // LivePay caps a reference at 30 characters. The parts below add up to at most
  // 30 — appCode is capped at 6, then "-OUT-" (5) + 8-hex time + "-" (1) + 10-hex
  // random — so there is deliberately no trailing slice: a truncation here would
  // silently clip the random suffix and collide references. If any part below
  // grows, this sum must be re-checked, not patched with a slice.
  return `${appCode.slice(0, 6).toUpperCase()}-OUT-${time}-${rand}`
}

/**
 * Ceiling on a payout request body. Applied while reading, before parsing, so a
 * chunked request with no Content-Length is bounded too. Shared with the
 * deposit handler by intent: both create money, so both deserve the same limit.
 */
const MAX_PAYOUT_BODY_BYTES = 32 * 1024

function rateLimitResponse(decision: { status: number; message: string; retryAfter?: string }) {  const headers: Record<string, string> = {}
  if (decision.retryAfter) headers['Retry-After'] = decision.retryAfter
  return NextResponse.json({ error: decision.message }, { status: decision.status, headers })
}

/** snake_case aliases, exactly as the deposit handler accepts them. */
function normaliseBody(raw: any): any {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const out: any = { ...raw }
  if (out.application_code && !out.applicationCode) out.applicationCode = out.application_code
  if (out.tenant_code && !out.tenantCode) out.tenantCode = out.tenant_code
  if (out.external_entity_id && !out.externalEntityId) out.externalEntityId = out.external_entity_id
  if (out.phone_number && !out.phoneNumber) out.phoneNumber = out.phone_number
  if (out.idempotency_key && !out.idempotencyKey) out.idempotencyKey = out.idempotency_key
  if (out.provider_code && !out.providerCode) out.providerCode = out.provider_code
  if (out.reason_code && !out.reasonCode) out.reasonCode = out.reason_code
  if (typeof out.amount === 'string') {
    const n = Number(out.amount)
    if (Number.isFinite(n)) out.amount = n
  }
  return out
}

export function payoutCorsHeaders(request: Request) {
  return paymentCorsHeaders(request)
}

export async function handleCreatePayout(request: Request) {
  try {
    // ── 1. Coarse per-IP guard ────────────────────────────────────────────────
    // Tighter than deposits (30/min vs 60): a burst of withdrawals is either a
    // bug in a partner or someone trying to drain a wallet.
    const ipDecision = await checkRateLimit('payouts-ip', clientIdentifier(request), {
      tokens: 30,
      window: '1 m',
      timeoutMs: 3000,
    })
    if (!ipDecision.ok) return rateLimitResponse(ipDecision)

    // ── 2. Authenticate ───────────────────────────────────────────────────────
    let apiKey: string | null = null
    const authHeader = request.headers.get('Authorization')
    if (authHeader) {
      const trimmed = authHeader.trim()
      if (trimmed.toLowerCase().startsWith('bearer ')) apiKey = trimmed.slice(7).trim()
      else if (trimmed.toLowerCase().startsWith('apikey ')) apiKey = trimmed.slice(7).trim()
      else if (trimmed.toLowerCase().startsWith('token ')) apiKey = trimmed.slice(6).trim()
      else if (trimmed) apiKey = trimmed
    }
    if (!apiKey) apiKey = request.headers.get('x-api-key')?.trim() || request.headers.get('X-API-KEY')?.trim() || null
    if (!apiKey) {
      return NextResponse.json({ error: 'Missing or invalid authorization header' }, { status: 401 })
    }

    // A partner that can create deposits but is compromised must not be able to
    // drain wallets at deposit speed. 10/min per key is generous for payouts.
    //
    // The identifier is a hash, never the credential: `checkRateLimit` builds
    // `name:identifier` and hands it to Upstash as the Redis key, so passing the
    // raw key wrote a live API key into the Redis keyspace.
    //
    // Tenancy is not applied here because the body has not been read yet — the
    // limiter deliberately runs before the parse so a bad key cannot force an
    // allocation. A per-tenant bucket therefore comes from the authenticated
    // identity, added below once `findApplicationByApiKey` has resolved it.
    const keyDecision = await checkRateLimit(
      'payouts-key',
      tenantScopedKey(apiKey, null),
      { tokens: 10, window: '1 m', timeoutMs: 3000 }
    )
    if (!keyDecision.ok) return rateLimitResponse(keyDecision)

    // ── Body read with a cap applied DURING the read ─────────────────────────
    //
    // `request.json()` buffers the whole payload before any validation runs, so
    // a caller holding a valid key could force an arbitrarily large allocation on
    // the one endpoint class that must not fall over. `metadata` has no size
    // bound of its own, so schema validation cannot catch this either — the cap
    // has to come before the parse. 32 KB is far above any real payout (the
    // largest legitimate body is a phone number, a reference and a small
    // metadata object) and far below anything that threatens the function.
    const parsedBody = await readJsonWithLimit(request, MAX_PAYOUT_BODY_BYTES)
    if (!parsedBody.ok) {
      if (parsedBody.reason === 'too-large') {
        return NextResponse.json({ error: 'Payload too large' }, { status: 413 })
      }
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }
    const rawBody: any = parsedBody.data

    const normalised = normaliseBody(rawBody)
    const validatedBody = CreatePayoutRequestSchema.parse(normalised)

    const auth = await findApplicationByApiKey(apiKey, { code: validatedBody.applicationCode })
    const application = auth?.application ?? null

    if (!application) {
      return NextResponse.json(
        { error: 'Invalid or inactive application, or invalid API key' },
        { status: 401 }
      )
    }

    // A tenant key gets its own quota on top of the application-wide one, so one
    // SACCO cannot exhaust a sibling's allowance now that both may share a key.
    // Checked here because only now is the tenant known; a caller over its
    // tenant bucket has already passed the application check above, so the
    // tighter of the two applies.
    const keyTenant = auth?.tenant ?? null
    if (keyTenant) {
      const tenantDecision = await checkRateLimit(
        'payouts-tenant-key',
        tenantScopedKey(apiKey, keyTenant.code),
        { tokens: 10, window: '1 m', timeoutMs: 3000 }
      )
      if (!tenantDecision.ok) return rateLimitResponse(tenantDecision)
    }

    // ── Destination number ───────────────────────────────────────────────────
    const phoneCheck = checkPayoutPhone(validatedBody.phoneNumber)
    if (!phoneCheck.ok) {
      return NextResponse.json(
        {
          error: `Invalid destination number: ${phoneCheck.detail}`,
          code: `PAYOUT_PHONE_${phoneCheck.reason}`,
          phoneNumber: phoneCheck.normalized ? undefined : validatedBody.phoneNumber,
        },
        { status: 400 }
      )
    }

    // ── Provider selection ───────────────────────────────────────────────────
    const requestedProviderCode = validatedBody.providerCode?.trim().toLowerCase()
    if (requestedProviderCode && !isPayoutCapable(requestedProviderCode)) {
      return NextResponse.json(
        {
          error: `Provider "${requestedProviderCode}" is not available for withdrawals.`,
          availableProviders: getPayoutProviders(),
        },
        { status: 400 }
      )
    }

    const usableProviderWhere = {
      isActive: true,
      code: { in: getPayoutProviders() },
    } as const

    const configuredDefaultCode = (process.env.DEFAULT_PROVIDER_CODE || '').trim().toLowerCase()

    const [requestedProvider, configuredDefaultProvider] = await Promise.all([
      requestedProviderCode
        ? db.provider.findFirst({ where: { ...usableProviderWhere, code: requestedProviderCode } })
        : Promise.resolve(null),
      configuredDefaultCode && isPayoutCapable(configuredDefaultCode)
        ? db.provider.findFirst({ where: { ...usableProviderWhere, code: configuredDefaultCode } })
        : Promise.resolve(null),
    ])

    let provider =
      requestedProvider ??
      configuredDefaultProvider ??
      (await db.provider.findFirst({
        where: usableProviderWhere,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }))

    if (!provider) {
      return NextResponse.json(
        { error: 'No payout-capable provider is active.', availableProviders: getPayoutProviders() },
        { status: 503 }
      )
    }

    // ── Tenant resolution ────────────────────────────────────────────────────
    const tenants = await db.tenant.findMany({
      where: { applicationId: application.id, isActive: true },
    })
    const tenantResolution = resolvePayoutTenant({
      requestedTenantCode: validatedBody.tenantCode,
      availableTenantCodes: tenants.map((t) => t.code),
      requiresTenant: appRequiresTenantCredentials(application.code),
    })
    if (!tenantResolution.ok) {
      const httpStatus = tenantResolution.reason === 'UNKNOWN_TENANT' ? 404 : 400
      // Record the attempt before answering. Without this a partner that sends
      // the wrong tenantCode gets a 404 and the database retains no evidence
      // the request ever arrived.
      await recordPayoutRejection({
        applicationId: application.id,
        tenantCode: validatedBody.tenantCode ?? null,
        httpStatus,
        code: `PAYOUT_${tenantResolution.reason}`,
        reason: tenantResolution.reason === 'UNKNOWN_TENANT' ? 'UNKNOWN_TENANT' : 'TENANT_CODE_REQUIRED',
        detail: tenantResolution.detail,
        amount: validatedBody.amount,
        currency: validatedBody.currency,
        phoneNumber: validatedBody.phoneNumber,
        idempotencyKey: validatedBody.idempotencyKey,
        stage: 'payout-handler:tenant-resolution',
      })
      return NextResponse.json(
        {
          error: tenantResolution.detail,
          code: `PAYOUT_${tenantResolution.reason}`,
          availableTenants: tenants.map((t) => t.code),
        },
        { status: httpStatus }
      )
    }

    const tenant =
      tenants.find((t) => t.code === tenantResolution.tenantCode) ??
      tenants.find((t) => t.code.toLowerCase() === tenantResolution.tenantCode.toLowerCase())!

    // ── A tenant key spends only its own tenant ─────────────────────────────
    //
    // `resolvePayoutTenant` accepts any tenantCode belonging to the application,
    // because an application-level key legitimately acts for all of them. A
    // per-tenant key does not: it is authority over exactly one SACCO's money,
    // and honouring a `tenantCode` outside that scope would let kun-sac drain
    // lun-sac simply by naming it. This is the whole point of issuing the key,
    // so the mismatch is refused before the debit — same position, same
    // evidence, as the platform-credentials refusal above.
    //
    // `auth` is captured in a local because `application` being non-null does
    // not narrow the original binding for the compiler.
    const tenantKey = auth?.tenant ?? null
    if (tenantKey && tenantKey.id !== tenant.id) {
      console.error(
        `[payouts] REFUSED cross-tenant payout keyScope=tenant ` +
          `keyTenant="${tenantKey.code}" requestedTenant="${tenant.code}" ` +
          `app="${application.code}"`
      )
      const detail =
        `This API key belongs to tenant "${tenantKey.code}" and cannot ` +
        `withdraw from "${tenant.code}". A per-tenant key acts for its own ` +
        'tenant only.'
      await recordPayoutRejection({
        applicationId: application.id,
        tenantId: tenant.id,
        tenantCode: tenant.code,
        httpStatus: 409,
        code: 'PAYOUT_TENANT_KEY_SCOPE_MISMATCH',
        reason: 'TENANT_KEY_SCOPE_MISMATCH',
        detail,
        amount: validatedBody.amount,
        currency: validatedBody.currency,
        phoneNumber: validatedBody.phoneNumber,
        idempotencyKey: validatedBody.idempotencyKey,
        credentialSource: 'tenant',
        stage: 'payout-handler:tenant-key-scope',
      })
      return NextResponse.json(
        {
          error: detail,
          code: 'TENANT_KEY_SCOPE_MISMATCH',
          keyTenant: tenantKey.code,
          requestedTenant: tenant.code,
        },
        { status: 409 }
      )
    }

    // ── 4. Idempotency, scoped to the TENANT within the application ──────────
    //
    // The key is caller-supplied. Scoping only by application made one tenant's
    // key visible to its siblings: a payout submitted with a key another tenant
    // had used returned that tenant's existing payout instead of creating this
    // one, so this tenant's payout silently did not happen and it was handed a
    // reference it does not own.
    const existing = await db.payoutIntent.findFirst({
      where: {
        applicationId: application.id,
        tenantId: tenant.id,
        idempotencyKey: validatedBody.idempotencyKey,
      },
    })
    if (existing) {
      // ── Ambiguous and failed rows are TERMINAL for this key ────────────────
      //
      // Returning `duplicate: true` with a `failed` status reads to a partner as
      // "that attempt failed, so this key is spent and I may retry with a new
      // one" — and a new key sends the money a second time. The safe contract is
      // stricter:
      //
      //   • `failed`    — the debit was reversed, so the partner must use a NEW
      //                   key to genuinely try again; a silent `duplicate` would
      //                   hide that the first attempt did nothing.
      //   • `ambiguous` — money MAY have moved. This key must never produce a
      //                   second send under any circumstances.
      //
      // Both are refused with an explicit code so the partner cannot mistake a
      // replay for a fresh attempt.
      const isTerminal = existing.status === 'success' || existing.status === 'failed'
      if (existing.ambiguous && !isTerminal) {
        return NextResponse.json(
          {
            error:
              'This withdrawal is already in flight with an unconfirmed outcome. It is being ' +
              'reconciled automatically — polling this key is safe, sending it again is not.',
            code: 'PAYOUT_IDEMPOTENCY_AMBIGUOUS',
            payoutId: existing.id,
            reference: existing.reference,
            status: existing.status,
            ambiguous: true,
            duplicate: true,
          },
          { status: 409 }
        )
      }
      if (existing.status === 'failed') {
        return NextResponse.json(
          {
            error:
              'This withdrawal ended as failed and its debit was reversed. A retry needs a new ' +
              'idempotencyKey, so the two attempts stay distinguishable in the ledger.',
            code: 'PAYOUT_IDEMPOTENCY_SPENT',
            payoutId: existing.id,
            reference: existing.reference,
            status: 'failed',
            failureReason: existing.failureReason ?? null,
            duplicate: true,
          },
          { status: 409 }
        )
      }
      return NextResponse.json({
        payoutId: existing.id,
        reference: existing.reference,
        status: existing.status,
        amount: Number(existing.amount),
        currency: existing.currency,
        duplicate: true,
      })
    }

    // The tenant's own provider preference wins when the caller did not name one.
    if (tenant.defaultProviderId && !requestedProvider) {
      const tenantProvider = await db.provider.findFirst({
        where: { ...usableProviderWhere, id: tenant.defaultProviderId },
      })
      if (tenantProvider) provider = tenantProvider
    }

    // Credentials are checked BEFORE the debit: a payout we cannot sign never
    // touches the wallet.
    const credentials = await resolveTenantOrPlatformCredentials(tenant.id, provider.id, tenant.code)
    if (!credentials) {
      const detail =
        `Tenant "${tenant.code}" has no active credentials configured for ${providerDisplayName(provider.code)}. ` +
        'Withdrawals need a disbursement-enabled provider account — configure per-tenant credentials in Setup.'
      await recordPayoutRejection({
        applicationId: application.id,
        tenantId: tenant.id,
        tenantCode: tenant.code,
        httpStatus: 503,
        code: 'PAYOUT_CREDENTIALS_UNAVAILABLE',
        reason: 'CREDENTIALS_UNAVAILABLE',
        detail,
        amount: validatedBody.amount,
        currency: validatedBody.currency,
        phoneNumber: validatedBody.phoneNumber,
        idempotencyKey: validatedBody.idempotencyKey,
        stage: 'payout-handler:credentials',
      })
      return NextResponse.json(
        {
          error: detail,
          availableProviders: getPayoutProviders(),
        },
        { status: 503 }
      )
    }

    // ── NEVER pay a tenant's money out of the PLATFORM account ───────────────
    // `resolveTenantOrPlatformCredentials` falls back to the platform LivePay
    // env credentials in memory when a tenant has none — which is a deliberate
    // convenience for *collections* (a deposit credited to the right wallet is
    // harmless, and money only ever flows in). It is never correct for a
    // payout: the tenant's own account is the source of funds, so a fallback
    // here would send a SACCO's withdrawal out of the platform's float and
    // silently turn the platform into the SACCO's lender. For an application
    // that requires tenant credentials (`sacco`), a platform-sourced payout is
    // refused before the debit, exactly like a missing credential set.
    const tenantOwnsCredentials = credentials.source === 'tenant'
    if (!tenantOwnsCredentials && appRequiresTenantCredentials(application.code)) {
      console.error(
        `[payouts] REFUSED platform-credential payout for tenant="${tenant.code}" app="${application.code}" ` +
          `credentialSource=${credentials.source} — tenant money must leave the tenant's own provider account`
      )
      const detail =
        `Tenant "${tenant.code}" has no disbursement credentials of its own. ` +
        `This application pays out only from the tenant's own ${providerDisplayName(provider.code)} account — ` +
        'the platform account is never used for a tenant withdrawal. Configure per-tenant credentials in Setup.'
      await recordPayoutRejection({
        applicationId: application.id,
        tenantId: tenant.id,
        tenantCode: tenant.code,
        httpStatus: 409,
        code: 'PAYOUT_TENANT_CREDENTIALS_REQUIRED',
        reason: 'PLATFORM_CREDENTIALS_REFUSED',
        detail,
        amount: validatedBody.amount,
        currency: validatedBody.currency,
        phoneNumber: validatedBody.phoneNumber,
        idempotencyKey: validatedBody.idempotencyKey,
        credentialSource: credentials.source,
        stage: 'payout-handler:credentials-ownership',
      })
      return NextResponse.json(
        {
          error: detail,
          code: 'PAYOUT_TENANT_CREDENTIALS_REQUIRED',
          credentialSource: credentials.source,
          availableProviders: getPayoutProviders(),
        },
        { status: 409 }
      )
    }

    // ── Amount bounds (before the debit, so the response names the right bound)
    const amountMinor = toMinorUnits(validatedBody.amount, validatedBody.currency)
    const preflight = decidePayoutBalance({
      availableMinor: amountMinor, // bound check only; balance is checked under lock below
      requestedMinor: amountMinor,
      floorMinor: resolvePayoutMinMinor(),
      ceilingMinor: resolvePayoutMaxMinor(),
      mode: resolvePayoutLedgerMode(),
    })
    if (!preflight.ok && (preflight.reason === 'BELOW_MINIMUM' || preflight.reason === 'ABOVE_MAXIMUM')) {
      const detail =
        preflight.reason === 'BELOW_MINIMUM'
          ? `Withdrawal is below the minimum of ${minorUnitsToDecimalString(resolvePayoutMinMinor(), validatedBody.currency)} ${validatedBody.currency}.`
          : `Withdrawal is above the single-payment maximum of ${minorUnitsToDecimalString(resolvePayoutMaxMinor(), validatedBody.currency)} ${validatedBody.currency}.`
      await recordPayoutRejection({
        applicationId: application.id,
        tenantId: tenant.id,
        tenantCode: tenant.code,
        httpStatus: 400,
        code: `PAYOUT_${preflight.reason}`,
        reason: preflight.reason,
        detail,
        amount: validatedBody.amount,
        currency: validatedBody.currency,
        phoneNumber: validatedBody.phoneNumber,
        idempotencyKey: validatedBody.idempotencyKey,
        credentialSource: credentials.source,
        stage: 'payout-handler:amount-bounds',
      })
      return NextResponse.json(
        {
          error: detail,
          code: `PAYOUT_${preflight.reason}`,
          minimum: Number(minorUnitsToDecimalString(resolvePayoutMinMinor(), validatedBody.currency)),
          maximum: Number(minorUnitsToDecimalString(resolvePayoutMaxMinor(), validatedBody.currency)),
        },
        { status: 400 }
      )
    }

    // ── Create the intent, then DEBIT ────────────────────────────────────────
    const reference = generatePayoutReference(application.code)
    const ledgerMode = resolvePayoutLedgerMode()
    const metadata = {
      ...(validatedBody.metadata ?? {}),
      ...(validatedBody.reasonCode ? { reasonCode: validatedBody.reasonCode } : {}),
      credentialSource: credentials.source,
      requestedTenantCode: validatedBody.tenantCode,
      ledgerMode,
    }

    let payoutIntent: any
    try {
      payoutIntent = await db.payoutIntent.create({
        data: {
          applicationId: application.id,
          tenantId: tenant.id,
          providerId: provider.id,
          externalEntityId: validatedBody.externalEntityId ?? null,
          reference,
          idempotencyKey: validatedBody.idempotencyKey,
          amount: validatedBody.amount,
          currency: validatedBody.currency,
          phoneNumber: phoneCheck.normalized,
          status: 'pending',
          metadata: JSON.stringify(metadata),
        },
      })
    } catch (e: any) {
      if (e?.code === 'P2002') {
        // Scoped by tenant for the same reason as the lookup above: the key is
        // caller-supplied, so an application-wide lookup would hand this caller
        // a sibling tenant's payout — id, reference, amount and status — after a
        // concurrent insert race.
        const raced = await db.payoutIntent.findFirst({
          where: {
            applicationId: application.id,
            tenantId: tenant.id,
            idempotencyKey: validatedBody.idempotencyKey,
          },
        })
        if (raced) {
          return NextResponse.json({
            payoutId: raced.id,
            reference: raced.reference,
            status: raced.status,
            amount: Number(raced.amount),
            currency: raced.currency,
            duplicate: true,
          })
        }
      }
      throw e
    }

    const debit = await debitWalletForPayout({
      payoutIntentId: payoutIntent.id,
      tenantId: tenant.id,
      appCode: application.code.toLowerCase(),
      currency: validatedBody.currency,
      amountMinor,
      mode: ledgerMode,
    })

    if (!debit.ok) {
      // Nothing moved. Move the intent to `failed` (not delete — the attempt is
      // audit data an operator needs when a member says "my withdrawal failed").
      await db.payoutIntent
        .update({
          where: { id: payoutIntent.id },
          data: {
            status: 'failed',
            failureReason: debit.decision.detail,
            completedAt: new Date(),
          },
        })
        .catch(() => {})
      await db.payoutTransaction
        .create({
          data: {
            payoutIntentId: payoutIntent.id,
            status: 'failed',
            note: `PAYOUT_REJECTED_BEFORE_PROVIDER | ${debit.decision.detail}`,
          },
        })
        .catch(() => {})

      const httpStatus = debit.decision.reason === 'INSUFFICIENT_FUNDS' ? 409 : 422
      return NextResponse.json(
        {
          error:
            debit.decision.reason === 'INSUFFICIENT_FUNDS'
              ? `Insufficient balance in tenant "${tenant.code}" wallet: available ${minorUnitsToDecimalString(
                  debit.decision.availableMinor,
                  validatedBody.currency
                )} ${validatedBody.currency}, requested ${minorUnitsToDecimalString(amountMinor, validatedBody.currency)} ${validatedBody.currency}.`
              : 'Withdrawal refused by the gateway amount policy.',
          code: `PAYOUT_${debit.decision.reason}`,
          payoutId: payoutIntent.id,
          reference: payoutIntent.reference,
          status: 'failed',
          availableBalance: Number(minorUnitsToDecimalString(debit.decision.availableMinor, validatedBody.currency)),
          requestedAmount: validatedBody.amount,
          currency: validatedBody.currency,
        },
        { status: httpStatus }
      )
    }

    // The debit is committed. If this payout turned a wallet negative without
    // ledger history behind it (shadow mode), say so in the row: every later
    // report and alert reads that marker rather than recomputing it.
    const storedMetadata = safeJsonObject(payoutIntent.metadata)
    await db.payoutIntent
      .update({
        where: { id: payoutIntent.id },
        data: {
          metadata: JSON.stringify({
            ...storedMetadata,
            fundingStatus: debit.unbacked ? 'unbacked' : 'backed',
            debitBalanceAfterMinor: (debit.balanceAfterMinor ?? 0n).toString(),
          }),
        },
      })
      .catch(() => {})

    // ── Call the provider ────────────────────────────────────────────────────
    const result = await processPayout({
      payoutIntentId: payoutIntent.id,
      amount: validatedBody.amount,
      currency: validatedBody.currency,
      phoneNumber: phoneCheck.normalized,
      reference: payoutIntent.reference,
      providerCode: provider.code,
      description:
        validatedBody.description ||
        `Withdrawal${validatedBody.reasonCode ? ` (${validatedBody.reasonCode})` : ''}`,
      idempotencyKey: validatedBody.idempotencyKey,
    })

    const updated = await db.payoutIntent.findUnique({ where: { id: payoutIntent.id } })
    const finalStatus = updated?.status ?? result.status
    const finalFailure = updated?.failureReason ?? result.failureReason

    // The response distinguishes the three cases a partner has to handle
    // differently, which is the whole point of the `ambiguous` flag:
    //
    //   2xx + success/processing + !ambiguous → money is moving
    //   2xx + processing + ambiguous          → we do not know; poll, never retry
    //   4xx                                   → nothing moved; safe to fix & retry
    if (finalStatus === 'failed') {
      const rejectedByBalance = String(finalFailure || '').startsWith('PAYOUT_')
      return NextResponse.json(
        {
          error: rejectedByBalance
            ? finalFailure
            : `Withdrawal rejected by ${providerDisplayName(provider.code)}: ${finalFailure || 'unknown reason'}`,
          code: rejectedByBalance ? 'PAYOUT_REFUSED' : 'PAYOUT_PROVIDER_REJECTED',
          retryable: !rejectedByBalance,
          payoutId: payoutIntent.id,
          reference: payoutIntent.reference,
          status: finalStatus,
          amount: validatedBody.amount,
          currency: validatedBody.currency,
          failureReason: finalFailure,
          debitReversed: true,
        },
        { status: rejectedByBalance ? 409 : 422 }
      )
    }

    const ambiguous = updated?.ambiguous === true && !isTerminalPayoutStatus(finalStatus)

    console.log(
      `[payouts] Created ${payoutIntent.reference} status=${finalStatus} provider=${provider.code} ` +
        `amount=${validatedBody.amount} ${validatedBody.currency} tenant=${tenant.code} ` +
        `credentialSource=${credentials.source} ledgerMode=${ledgerMode} unbacked=${debit.unbacked === true} ` +
        `ambiguous=${ambiguous} balanceAfter=${(debit.balanceAfterMinor ?? 0n).toString()}`
    )

    return NextResponse.json(
      {
        payoutId: payoutIntent.id,
        reference: payoutIntent.reference,
        status: finalStatus,
        amount: validatedBody.amount,
        currency: validatedBody.currency,
        tenantCode: tenant.code,
        providerCode: provider.code,
        providerPayoutId: updated?.providerPayoutId ?? result.providerPayoutId ?? null,
        // Tell the caller plainly: do NOT retry on `ambiguous` — poll instead.
        ambiguous,
        failureReason: finalFailure,
        fundingStatus: debit.unbacked ? 'unbacked' : 'backed',
      },
      { status: 200 }
    )
  } catch (error: any) {
    if (error && (error.name === 'ZodError' || Array.isArray(error.issues))) {
      const details = (error.issues || []).map((i: any) => `${i.path?.join('.') || 'body'}: ${i.message}`)
      return NextResponse.json({ error: 'Validation failed', details }, { status: 400 })
    }
    // Never leak internal error text (Prisma hostnames, decryption failures).
    console.error('Create payout error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

/**
 * GET /api/payouts — list the calling application's payouts.
 *
 * Scoped by the authenticated key, like every other partner read: an API key
 * never sees another application's withdrawals.
 */
export async function handleListPayouts(request: Request) {
  try {
    const apiKey =
      (request.headers.get('Authorization') || '').replace(/^(Bearer|ApiKey|Token)\s+/i, '').trim() ||
      request.headers.get('x-api-key')?.trim() ||
      null
    if (!apiKey) {
      return NextResponse.json({ error: 'Missing or invalid authorization header' }, { status: 401 })
    }

    const auth = await findApplicationByApiKey(apiKey)
    if (!auth?.application) {
      return NextResponse.json({ error: 'Invalid API key' }, { status: 401 })
    }

    const url = new URL(request.url)
    const status = url.searchParams.get('status')
    const tenantCode = url.searchParams.get('tenantCode')
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 50), 1), 200)

    // A per-tenant key sees its own rows and nothing else. The filter is forced
    // rather than defaulted: without it, omitting `tenantCode` would list the
    // whole application — every sibling tenant's amounts and destinations.
    // A caller that names a different tenant gets an empty list here and is
    // handled explicitly below, so the response says why rather than looking
    // like the tenant has no payouts.
    const tenantScope = auth.tenant ?? null
    if (tenantScope && tenantCode && tenantCode !== tenantScope.code) {
      return NextResponse.json(
        {
          error:
            `This API key belongs to tenant "${tenantScope.code}" and cannot list ` +
            `payouts for "${tenantCode}".`,
          code: 'TENANT_KEY_SCOPE_MISMATCH',
        },
        { status: 409 }
      )
    }

    const rows = await db.payoutIntent.findMany({
      where: {
        applicationId: auth.application.id,
        ...(tenantScope ? { tenantId: tenantScope.id } : {}),
        ...(status ? { status } : {}),
        ...(tenantCode ? { tenant: { code: tenantCode } } : {}),
      },
      include: { tenant: { select: { code: true, name: true } }, provider: { select: { code: true } } },
      orderBy: { createdAt: 'desc' },
      take: limit,
    })

    return NextResponse.json({
      payouts: rows.map((row) => ({
        payoutId: row.id,
        reference: row.reference,
        status: row.status,
        amount: Number(row.amount),
        currency: row.currency,
        // Masked: a list endpoint has no need to expose destination numbers.
        phoneNumber: row.phoneNumber ? `${row.phoneNumber.slice(0, 4)}****${row.phoneNumber.slice(-2)}` : null,
        tenantCode: row.tenant?.code ?? null,
        providerCode: row.provider?.code ?? null,
        providerPayoutId: row.providerPayoutId,
        ambiguous: row.ambiguous,
        failureReason: row.failureReason,
        createdAt: row.createdAt,
        completedAt: row.completedAt,
      })),
    })
  } catch (error) {
    console.error('List payouts error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

/**
 * Refuse a payout that has not reached a terminal state yet.
 *
 * Cancelling after `sendPayout` has been called cannot be done safely from the
 * gateway — the provider may already have queued the transfer — so a cancel is
 * only offered for rows still `pending` (debit committed, provider not called
 * successfully). `reversePayoutDebit` is idempotent, so a cancel racing a
 * reconcile cannot credit twice.
 */
export async function handleCancelPayout(request: Request, reference: string) {
  try {
    const apiKey =
      (request.headers.get('Authorization') || '').replace(/^(Bearer|ApiKey|Token)\s+/i, '').trim() ||
      request.headers.get('x-api-key')?.trim() ||
      null
    if (!apiKey) {
      return NextResponse.json({ error: 'Missing or invalid authorization header' }, { status: 401 })
    }
    const auth = await findApplicationByApiKey(apiKey)
    if (!auth?.application) {
      return NextResponse.json({ error: 'Invalid API key' }, { status: 401 })
    }

    const payout = await db.payoutIntent.findUnique({ where: { reference } })
    if (!payout || payout.applicationId !== auth.application.id) {
      return NextResponse.json({ error: 'Payout not found' }, { status: 404 })
    }

    // A per-tenant key acts for its own tenant ONLY — the same rule the create,
    // list and status paths already enforce. Without it, cancelling is not a
    // read: a `pending` cancel REFUNDS the debit, so a sibling's key could flip
    // a competitor's genuine withdrawal to `failed` and return the money to the
    // wallet it came from. The victim's member is never paid and the row reads
    // as cancelled.
    //
    // 404 rather than 403, matching the status path: a key that does not own a
    // row should not be able to tell that it exists.
    const cancelKeyTenant = auth.tenant ?? null
    if (cancelKeyTenant && payout.tenantId !== cancelKeyTenant.id) {
      console.error(
        `[payouts] REFUSED cancel of '${payout.reference}' by tenant key ` +
          `"${cancelKeyTenant.code}": the payout belongs to tenant ${payout.tenantId ?? '(none)'}`
      )
      return NextResponse.json({ error: 'Payout not found' }, { status: 404 })
    }

    if (isTerminalPayoutStatus(payout.status)) {
      return NextResponse.json(
        { error: `Payout is already ${payout.status} and cannot be cancelled.`, status: payout.status },
        { status: 409 }
      )
    }
    if (payout.providerPayoutId) {
      return NextResponse.json(
        {
          error:
            'Payout has already been handed to the provider and cannot be cancelled here. ' +
            'It will be reconciled to success or failed automatically.',
          status: payout.status,
          providerPayoutId: payout.providerPayoutId,
        },
        { status: 409 }
      )
    }

    // ── Claim the payout BEFORE giving the money back ──────────────────────
    //
    // The check above is a read, so it can be stale by the time we act: a send
    // may still be in flight (the row is `pending`, no provider id yet) and
    // land its `processing`/`success` write microseconds later. Refunding
    // first and marking second would then hand the wallet its money back while
    // the member also receives it.
    //
    // This conditional update is the claim. It only succeeds while the row is
    // still `pending` AND still has no provider id, which is exactly the state
    // in which nothing has been handed over. If it affects 0 rows, the send won
    // the race — so the cancellation is refused and the payout is left to
    // reconcile instead of being refunded on a guess.
    const claimed = await db.payoutIntent.updateMany({
      where: {
        id: payout.id,
        status: 'pending',
        providerPayoutId: null,
      },
      data: {
        status: 'failed',
        failureReason: 'Cancelled by partner before the provider was called',
        completedAt: new Date(),
        ambiguous: false,
      },
    })

    if (claimed.count === 0) {
      return NextResponse.json(
        {
          error:
            'This payout was handed to the provider while the cancellation was being processed, ' +
            'so it can no longer be cancelled. It will be reconciled to success or failed automatically — do not send it again.',
          code: 'PAYOUT_CANCEL_RACED_PROVIDER',
          status: 'processing',
        },
        { status: 409 }
      )
    }

    // Safe now: the row is ours and provably never reached the provider.
    const reversal = await reversePayoutDebit({
      payoutIntentId: payout.id,
      currency: payout.currency,
      amountMinor: toMinorUnits(Number(payout.amount), payout.currency),
      reason: 'Cancelled by partner before the provider was called',
    })

    await db.payoutTransaction.create({
      data: {
        payoutIntentId: payout.id,
        status: 'failed',
        note: `PAYOUT_CANCELLED | debit ${reversal.credited ? 'reversed' : 'already reversed'}`,
      },
    })

    return NextResponse.json({
      payoutId: payout.id,
      reference: payout.reference,
      status: 'failed',
      cancelled: true,
      debitReversed: reversal.credited,
    })
  } catch (error) {
    console.error('Cancel payout error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
