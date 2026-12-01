// Send money / withdrawals.
//
//   POST /api/payouts            — create a payout (debit + provider send)
//   GET  /api/payouts            — list this application's payouts
//
// The POST path is the disbursement mirror of POST /api/payments, and shares its
// CORS policy so a browser-based partner configures one allowlist, not two.

import { NextResponse } from 'next/server'
import {
  handleCreatePayout,
  handleListPayouts,
  payoutCorsHeaders,
} from '@/lib/payout-handler'

export const dynamic = 'force-dynamic'
// A payout debits the wallet, calls the provider, and may deliver a partner
// webhook — the same budget a deposit gets.
export const maxDuration = 30

export function OPTIONS(request: Request) {
  return payoutCorsHeaders(request)
}

export async function POST(request: Request) {
  return handleCreatePayout(request)
}

export async function GET(request: Request) {
  return handleListPayouts(request)
}

export async function PUT() {
  return NextResponse.json({ error: 'Method not allowed. Use POST to create a payout.' }, { status: 405 })
}

export async function PATCH() {
  return NextResponse.json({ error: 'Method not allowed. Use POST to create a payout.' }, { status: 405 })
}
