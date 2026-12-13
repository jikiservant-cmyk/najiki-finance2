import { NextResponse } from 'next/server'
import { after } from 'next/server'
import { smsStore, SMS_COST_PLACEHOLDER, SmsDailyLimitError, SmsIdempotencyConflictError } from '@/lib/sms-store'
import { checkPayoutPhone } from '@/lib/payout-security'
import { normalizeToE164 } from '@/lib/phone'
import { smsQueue } from '@/lib/sms-queue'
import { checkRateLimit, clientIdentifier, tenantScopedKey } from '@/lib/rate-limit'
import { findApplicationByApiKey } from '@/lib/application-auth'
import { db } from '@/lib/db'
import {
  SmsInputSchema,
  MAX_SMS_BODY_BYTES,
  resolveSmsDailyLimit,
  applicationCodeMatches,
} from '@/lib/sms-policy'
import { readTextWithLimit, PayloadTooLargeError } from '@/lib/request-body'

/**
 * This route drains the queue after responding (`after(...)`), and a single
 * provider call is bounded at 12s (see waitForSmsProvider). Without an explicit
 * budget Vercel's default (10s on Hobby) kills the function *between*
 * `claimForSending` — which has already flipped the row to `pending` — and
 * `recordProviderAcceptance`, which is the only writer of `provider_message_id`.
 *
 * A row orphaned in that window is unrecoverable: the queued sweep only selects
 * `queued`, the claim only accepts `queued`, and delivery reports match on a
 * provider id that was never written. It then displays as `pending` for 48 hours
 * even though the carrier may have delivered it.
 */
export const maxDuration = 60

export function OPTIONS(request: Request) {
  const origin = request.headers.get('origin') || '*'
  const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').filter(Boolean)
  if (process.env.NODE_ENV === 'production' && allowedOrigins.length === 0) {
    return new NextResponse(null, { status: 403, headers: { 'Access-Control-Allow-Origin': 'null' } })
  }
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key, Idempotency-Key',
    'Vary': 'Origin',
  }

  // Only echo back an origin we actually allow (see /api/payments for details).
  if (allowedOrigins.length === 0) {
    headers['Access-Control-Allow-Origin'] = '*'
  } else if (allowedOrigins.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin
  }

  return new NextResponse(null, { status: 204, headers })
}

export async function POST(request: Request) {
  try {
    const ipDecision = await checkRateLimit('sms-ip', clientIdentifier(request), { tokens: 120, window: '1 m' })
    if (!ipDecision.ok) {
      return NextResponse.json(
        { error: ipDecision.message },
        { status: ipDecision.status, headers: ipDecision.retryAfter ? { 'Retry-After': ipDecision.retryAfter } : {} }
      )
    }

    const rawBody = JSON.parse(await readTextWithLimit(request, MAX_SMS_BODY_BYTES))
    const keyHeader = request.headers.get('Idempotency-Key')?.trim()
    const parsed = SmsInputSchema.safeParse(rawBody)
    if (!parsed.success || (keyHeader && (keyHeader.length < 8 || keyHeader.length > 255))) {
      return NextResponse.json({ error: 'Invalid SMS payload or idempotency key' }, { status: 400 })
    }
    const { to, message, applicationCode, from, senderId, apiKey: bodyApiKey } = parsed.data
    const idempotencyKey = keyHeader || parsed.data.idempotencyKey || null

    // ── The destination must be one a message can actually reach ──────────────
    //
    // `SmsInputSchema` checks the SHAPE (`^\+?[0-9]{9,15}$`), which every one of
    // these passes. They are not phone numbers:
    //
    //   000000000000000 → normalizeToE164 → +25600000000000000  (17 digits)
    //   123456789012345 → normalizeToE164 → +123456789012345    (no such country
    //                                                             code/subscriber)
    //   +254712345678   → a Kenyan mobile, refused by the money path
    //
    // Every one was accepted with `202 queued` and handed to the provider. The
    // partner got a reference and their own tracking said the gateway had it;
    // the message was billed and nobody received it. The failure surfaced only
    // as spend with no delivery.
    //
    // Same rule as the money path, for the same reason: this gateway serves
    // Ugandan mobile numbers, and a destination it cannot dial is a bug the
    // caller should hear about synchronously, not a queued message.
    const destination = checkPayoutPhone(to)
    if (!destination.ok) {
      return NextResponse.json(
        {
          error: `Invalid destination number: ${destination.detail}`,
          code: `SMS_PHONE_${destination.reason}`,
        },
        { status: 400 }
      )
    }

    // 1. Resolve API key from Authorization header, x-api-key header, or body
    const authHeader = request.headers.get('Authorization')
    const xApiKey = request.headers.get('x-api-key')
    let apiKey = ''

    if (authHeader && authHeader.startsWith('Bearer ')) {
      apiKey = authHeader.slice(7).trim()
    } else if (authHeader) {
      apiKey = authHeader.trim()
    } else if (xApiKey) {
      apiKey = xApiKey.trim()
    } else if (bodyApiKey) {
      apiKey = String(bodyApiKey).trim()
    }

    let application: any = null
    // Hoisted out of the try so the tenant scope of the presented key is
    // available further down; a throw leaves it null, which is the same state
    // as an application-level key.
    let auth: Awaited<ReturnType<typeof findApplicationByApiKey>> = null

    // 2. Authenticate against the registered applications.
    // Hash-first, with a fallback to the legacy cleartext column — see
    // src/lib/application-auth.ts.
    if (apiKey) {
      try {
        auth = await findApplicationByApiKey(apiKey)
        application = auth?.application ?? null
      } catch (dbErr) {
        console.warn('[Messaging API] DB lookup by API key failed:', dbErr)
      }
    }

    if (!application) {
      return NextResponse.json({ error: 'Invalid or missing API key' }, { status: 401 })
    }
    
    if (!applicationCodeMatches(application.code, applicationCode)) {
      // Name both sides: the previous message said only "mismatch", so the
      // caller had no way to tell a casing difference from a wrong app without
      // reading the database.
      return NextResponse.json(
        {
          error:
            `Application code mismatch: this API key belongs to application "${application.code}". ` +
            'Send that value (matching is case-insensitive) or omit applicationCode — the API key ' +
            'already identifies the application.',
          expected: application.code,
        },
        { status: 403 }
      )
    }

    const keyDecision = await checkRateLimit('sms-key', tenantScopedKey(apiKey, null), {
      tokens: 60,
      window: '1 m',
    })
    if (!keyDecision.ok) {
      return NextResponse.json(
        { error: keyDecision.message },
        { status: keyDecision.status, headers: keyDecision.retryAfter ? { 'Retry-After': keyDecision.retryAfter } : {} }
      )
    }

    // This is an operational per-app safety ceiling, not a prepaid credit
    // balance. BUY_SMS funds go to Na'jiki; the partner allocates SMS credits.
    // Count and insert are serialized inside createOrGet's DB transaction.
    const dailyLimit = resolveSmsDailyLimit(process.env.SMS_DAILY_LIMIT_PER_APP)

    const appCode = application.code
    const appId = application.id
    const customSender = from || senderId || undefined

    // ── A tenant key texts only as its own tenant ────────────────────────────
    //
    // SMS is not a money path, but an unattributed message is still a problem:
    // it is billed against the application's quota, and its delivery status is
    // readable by whoever can name its reference. A tenant key is pinned to its
    // own tenant here, and the attribution is persisted so the status endpoint
    // can scope it.
    const tenantKey = auth?.tenant ?? null
    const requestedTenantCode = parsed.data.tenantCode?.trim() || null
    let attributedTenantId: string | null = tenantKey?.id ?? null

    if (tenantKey) {
      if (requestedTenantCode && requestedTenantCode !== tenantKey.code) {
        return NextResponse.json(
          {
            error:
              `This API key belongs to tenant "${tenantKey.code}" and cannot send ` +
              `SMS as "${requestedTenantCode}".`,
            code: 'TENANT_KEY_SCOPE_MISMATCH',
            keyTenant: tenantKey.code,
            requestedTenant: requestedTenantCode,
          },
          { status: 409 }
        )
      }
    } else if (requestedTenantCode) {
      // An application-level key may name a tenant, but only one that belongs
      // to this application — otherwise a message could be attributed to
      // somebody else's tenant entirely.
      const named = await db.tenant.findFirst({
        where: { applicationId: appId, code: requestedTenantCode },
        select: { id: true },
      })
      if (!named) {
        return NextResponse.json(
          {
            error: `tenantCode "${requestedTenantCode}" is not an active tenant of this application`,
            code: 'UNKNOWN_TENANT',
          },
          { status: 404 }
        )
      }
      attributedTenantId = named.id
    }

    // 5. Create the message record, deduplicated on the caller's key if given.
    // A partner whose request times out cannot tell whether the SMS was sent,
    // so the sane retry is the same request again. Without this, every retry
    // is a second SMS and a second charge.
    const { sms: smsRequest, created } = await smsStore.createOrGet({
      // The NORMALISED destination, not the caller's spelling of it.
      //
      // `destination.normalized` is what the message is actually dialled on, so
      // it is what the row should record. Storing `to` instead meant the stored
      // value disagreed with the number that was used, and it broke the retry
      // guarantee: the idempotency check compares the recipient it finds on the
      // stored row with the `recipient` passed here, so the SAME number written
      // as 0772123456 and then as +256772123456 was treated as a different
      // message and refused with 409 "already used for a different SMS" — a
      // hard error for a partner doing exactly what the API tells it to do
      // after a timeout. Verified: +256… and 256… were both refused, while an
      // identical retry was correctly deduplicated.
      recipient: normalizeToE164(destination.normalized),
      message,
      applicationCode: appCode,
      tenantId: attributedTenantId,
      providerCode: 'africastalking', // default provider
      // Placeholder until the provider reports the real charge; overwritten
      // by smsQueue via smsStore.updateProviderCost(). See SMS_COST_PLACEHOLDER.
      cost: SMS_COST_PLACEHOLDER,
      applicationId: appId,
      senderId: customSender,
      idempotencyKey,
      dailyLimit,
    })

    // A reused record has already been queued and is on its way. Re-enqueuing
    // it would send the message a second time, which is the exact bug this
    // guards against.
    if (created) {
      // 6. Push to the queue for background execution
      await smsQueue.enqueue(smsRequest.id)

      // Trigger the worker asynchronously using Next.js 15 'after' API if available in request context
      try {
        after(() => {
          smsQueue.processBatch(5).catch(() => console.error('Background SMS worker failed'))
        })
      } catch {
        // Cron sweeps the durable DB outbox if after() is unavailable.
      }
    }

    // 7. Return 202 Accepted fast-path
    return NextResponse.json({
      success: true,
      message: created
        ? 'SMS send job queued successfully'
        : 'Duplicate request — the original SMS job was returned',
      smsId: smsRequest.id,
      reference: smsRequest.reference,
      status: smsRequest.status,
      deduplicated: !created,
      // Relative to when the ORIGINAL request was accepted, not this one.
      createdAt: smsRequest.createdAt,
    }, { status: 202 })

  } catch (error) {
    if (error instanceof SmsDailyLimitError) return NextResponse.json(
      { error: error.message }, { status: 429, headers: { 'Retry-After': String(error.retryAfter) } }
    )
    if (error instanceof SmsIdempotencyConflictError) return NextResponse.json({ error: error.message }, { status: 409 })
    if (error instanceof PayloadTooLargeError) return NextResponse.json({ error: 'Payload too large' }, { status: 413 })
    if (error instanceof SyntaxError) return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
    console.error('Send SMS API failed (details omitted)')
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

