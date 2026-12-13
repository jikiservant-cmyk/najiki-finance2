// Payout status — the disbursement mirror of GET /api/payments/:reference.
//
// Same authorisation shape (API key, scoped to the application that created the
// payout), same "poll the provider when the row is not terminal" behaviour, and
// the same 2.5s client-side poll guard. The one difference that matters to a
// partner: this endpoint is safe to call while a payout is in flight, because a
// payout is only ever settled from a *confirmed* provider answer (see
// reconcileSinglePayoutById), never from a timeout or an HTTP error.

import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { checkRateLimit, clientIdentifier, tenantScopedKey } from '@/lib/rate-limit'
import { findApplicationByApiKey } from '@/lib/application-auth'
import { safeJsonObject } from '@/lib/json'
import { fundingStatusFromMetadata, isTerminalPayoutStatus } from '@/lib/payout-policy'
import { handleCancelPayout } from '@/lib/payout-handler'
import { reconcileSinglePayoutById } from '@/lib/payouts'

export const dynamic = 'force-dynamic'

function extractApiKey(request: Request): string | null {
  const authHeader = request.headers.get('Authorization')
  if (authHeader) {
    const trimmed = authHeader.trim()
    if (trimmed.toLowerCase().startsWith('bearer ')) return trimmed.slice(7).trim() || null
    if (trimmed.toLowerCase().startsWith('apikey ')) return trimmed.slice(7).trim() || null
    if (trimmed.toLowerCase().startsWith('token ')) return trimmed.slice(6).trim() || null
    if (trimmed) return trimmed
  }
  return request.headers.get('x-api-key')?.trim() || request.headers.get('X-API-KEY')?.trim() || null
}

export function OPTIONS(request: Request) {
  const origin = request.headers.get('origin') || ''
  const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map((o) => o.trim()).filter(Boolean)
  if (process.env.NODE_ENV === 'production' && allowedOrigins.length === 0) {
    return new NextResponse(null, { status: 403, headers: { 'Access-Control-Allow-Origin': 'null' } })
  }
  const headers: Record<string, string> = {
    // DELETE belongs here: this path serves GET (status) and DELETE (cancel). An
    // omission is not cosmetic — a browser preflight for the cancel call would
    // be rejected, so partners could not cancel a stuck withdrawal from a web
    // dashboard even though the endpoint works.
    'Access-Control-Allow-Methods': 'GET, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-api-key',
    Vary: 'Origin',
  }
  if (allowedOrigins.length === 0) headers['Access-Control-Allow-Origin'] = '*'
  else if (allowedOrigins.includes(origin)) headers['Access-Control-Allow-Origin'] = origin
  return new NextResponse(null, { status: 204, headers })
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ reference: string }> }
) {
  try {
    const apiKey = extractApiKey(request)
    if (!apiKey) {
      return NextResponse.json({ error: 'Missing or invalid authorization header' }, { status: 401 })
    }

    const ipDecision = await checkRateLimit('get-payout-ip', clientIdentifier(request), { tokens: 120, window: '1 m' })
    if (!ipDecision.ok) {
      return NextResponse.json(
        { error: ipDecision.message },
        { status: ipDecision.status, headers: ipDecision.retryAfter ? { 'Retry-After': ipDecision.retryAfter } : {} }
      )
    }
    const keyDecision = await checkRateLimit('get-payout-key', tenantScopedKey(apiKey, null), { tokens: 60, window: '1 m' })
    if (!keyDecision.ok) {
      return NextResponse.json(
        { error: keyDecision.message },
        { status: keyDecision.status, headers: keyDecision.retryAfter ? { 'Retry-After': keyDecision.retryAfter } : {} }
      )
    }

    const auth = await findApplicationByApiKey(apiKey)
    if (!auth?.application) {
      return NextResponse.json({ error: 'Invalid API key' }, { status: 401 })
    }

    const { reference } = await params

    const payout = await db.payoutIntent.findUnique({
      where: { reference },
      include: {
        application: { select: { id: true, code: true, name: true } },
        tenant: { select: { id: true, code: true, name: true } },
        provider: { select: { id: true, code: true, name: true } },
      },
    })

    // A key from another application gets the same 404 as a missing row: it
    // must not learn that this reference exists.
    if (!payout || payout.applicationId !== auth.application.id) {
      return NextResponse.json({ error: 'Payout not found' }, { status: 404 })
    }

    // A per-tenant key is authority over one tenant's money. Reading a sibling
    // tenant's payout would disclose its amounts and destination numbers, so it
    // gets the same 404 — a distinct error would confirm the reference exists.
    if (auth.tenant && payout.tenantId !== auth.tenant.id) {
      return NextResponse.json({ error: 'Payout not found' }, { status: 404 })
    }

    let current = payout

    if (!isTerminalPayoutStatus(payout.status) && payout.provider?.code) {
      const msSincePoll = Date.now() - (payout.lastPolledAt?.getTime() ?? 0)
      if (msSincePoll >= 2_500) {
        try {
          await reconcileSinglePayoutById(payout.id, { note: 'PAYOUT_STATUS_SYNC_FROM_API' })
          const refreshed = await db.payoutIntent.findUnique({
            where: { id: payout.id },
            include: {
              application: { select: { id: true, code: true, name: true } },
              tenant: { select: { id: true, code: true, name: true } },
              provider: { select: { id: true, code: true, name: true } },
            },
          })
          if (refreshed) current = refreshed
        } catch (pollError) {
          // A failing poll must never turn into a misleading status: serve what
          // is stored and let the caller poll again.
          console.error('[Payout API] Error polling provider status:', pollError)
        }
      }
    }

    const metadata = safeJsonObject(current.metadata)

    return NextResponse.json({
      payoutId: current.id,
      reference: current.reference,
      status: current.status,
      amount: Number(current.amount),
      currency: current.currency,
      // Masked: the caller already knows the destination it sent; this endpoint
      // is polled by partners whose logs should not accumulate full numbers.
      phoneNumber: current.phoneNumber
        ? `${current.phoneNumber.slice(0, 4)}****${current.phoneNumber.slice(-2)}`
        : null,
      externalEntityId: current.externalEntityId,
      provider: current.provider,
      providerPayoutId: current.providerPayoutId,
      application: current.application,
      tenant: current.tenant,
      // True means: money may have moved and we are still confirming. Never
      // retry such a payout — poll until this is false.
      ambiguous: current.ambiguous,
      fundingStatus: fundingStatusFromMetadata(metadata),
      failureReason: current.failureReason,
      createdAt: current.createdAt,
      updatedAt: current.updatedAt,
      completedAt: current.completedAt,
    })
  } catch (error) {
    console.error('Get payout error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

/** Cancel a payout that has not been handed to the provider yet. */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ reference: string }> }
) {
  const { reference } = await params
  return handleCancelPayout(request, reference)
}
