// Alias for POST /api/payouts.
//
// Deliberate parity with the deposit path: `POST /api/payments/intent` is the
// documented alias older SACCO clients call, so partners that assumed the
// disbursement side mirrors it (`/api/payouts/intent`) get the same handler
// instead of a Next.js HTML 500. Both paths are first-class.

import { NextResponse } from 'next/server'
import { handleCreatePayout, payoutCorsHeaders } from '@/lib/payout-handler'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

export function OPTIONS(request: Request) {
  return payoutCorsHeaders(request)
}

export async function POST(request: Request) {
  return handleCreatePayout(request)
}

export async function GET() {
  return NextResponse.json({ error: 'Method not allowed. Use POST to create a payout.' }, { status: 405 })
}
