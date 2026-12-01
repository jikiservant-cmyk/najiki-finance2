/**
 * LivePay connectivity probe — the "does a PIN actually fire?" check.
 *
 * WHY THIS IS DANGEROUS, AND WHAT CHANGED
 * ---------------------------------------
 * This route is the single most dangerous one in the codebase that is not
 * already behind money guards, because a successful call **sends a real
 * mobile-money collect request**: the destination phone gets a USSD PIN prompt
 * for a real amount. Three properties made that worse than it needed to be:
 *
 *   • it accepted an API key in the **query string** (`?apiKey=…`), which is
 *     written to access logs, proxy logs, browser history and any `Referer`
 *     header — a partner key handed over that way should be treated as leaked;
 *   • it accepted **any application's** API key, so a partner could invoke it;
 *   • on error it returned `error.stack` to the caller.
 *
 * Now:
 *
 *   1. **Super-admin session only.** No API-key path at all, so a partner can
 *      never trigger a PIN prompt and a key in a URL cannot authenticate.
 *   2. **Credentials are read from headers only**, never the query string.
 *   3. **Error responses carry no stack.** They carry a correlation id, and the
 *      full detail goes to the server log where it belongs.
 *   4. **Sending is opt-in.** `?send=true` is required to actually call
 *      collect-money. Without it the route resolves provider + credentials and
 *      reports what it *would* do, so the common question — "is this account
 *      wired correctly?" — is answered without charging anyone. A typo or a
 *      link-preview crawler can no longer fire a charge.
 *   5. **No PIN, no charge, by default.** The dry run still validates the
 *      account/key pair through the provider's own balance read when available.
 */

import { NextResponse } from 'next/server'
import { randomUUID } from 'crypto'
import { requireSuperAdmin } from '@/lib/auth'
import { getPaymentProvider } from '@/lib/providers'
import { resolveLivePayProxy } from '@/lib/providers/livepay'
import { classifyPaymentFailure } from '@/lib/payment-errors'
import { resolveTenantOrPlatformCredentials } from '@/lib/tenant-credentials'
import { resolveTenantForApplication } from '@/lib/tenant-resolution'
import { db } from '@/lib/db'

export const dynamic = 'force-dynamic'
export const maxDuration = 30

// GET /api/debug/livepay-ping?tenantCode=abc-sacco&phone=0777123456&amount=5000
// Super-admin only. Proves gateway → LivePay connectivity.
// Add `&send=true` to actually trigger the collect request (and a real PIN).
export async function GET(request: Request) {
  const correlationId = randomUUID()

  try {
    // ── Auth: super-admin session ONLY ──────────────────────────────────────
    // Deliberately no API-key path. A partner key can create and read its own
    // resources; it must never be able to make a customer's phone ring.
    try {
      await requireSuperAdmin()
    } catch {
      return NextResponse.json({ error: 'Unauthorized — super-admin dashboard session required' }, { status: 401 })
    }

    const url = new URL(request.url)
    const tenantCode = url.searchParams.get('tenantCode') || url.searchParams.get('tenant') || ''
    const phone = url.searchParams.get('phone') || '0777123456'
    const amount = Number(url.searchParams.get('amount') || '1000')
    const currency = (url.searchParams.get('currency') || 'UGX').toUpperCase()
    // Explicit opt-in. Without this the route is a read-only diagnostic.
    const shouldSend = url.searchParams.get('send') === 'true'
    const reference = `PING-${Date.now().toString().slice(-8)}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`

    // Find application + tenant like payment handler does
    const app = await db.application.findFirst({ where: { code: 'sacco', isActive: true } })
    if (!app) return NextResponse.json({ error: 'No active sacco application found', hint: 'Seed DB or create via /setup' }, { status: 404 })

    const tenantLookup = await resolveTenantForApplication(app.id, tenantCode)
    const tenant = tenantLookup.resolved?.tenant ?? null
    if (!tenant) {
      return NextResponse.json(
        {
          error: tenantCode
            ? `Tenant "${tenantCode}" not found for sacco`
            : 'tenantCode required for multi-tenant sacco',
          available: tenantLookup.tenants.map((t: { code: string }) => t.code),
        },
        { status: tenantCode ? 404 : 400 }
      )
    }

    const livepayProvider = await db.provider.findFirst({ where: { code: 'livepay', isActive: true } })
    if (!livepayProvider) return NextResponse.json({ error: 'LivePay provider not active', hint: 'Check providers table' }, { status: 503 })

    // Resolve using the exact same credential loader used by POST /api/payments
    const resolved = await resolveTenantOrPlatformCredentials(tenant.id, livepayProvider.id, tenant.code)

    if (!resolved) {
      return NextResponse.json({
        error: `No LivePay credentials for tenant ${tenant.code}`,
        hint: 'Configure in Setup → tenant_provider_configs, or set LIVEPAY_API_KEY / LIVEPAY_ACCOUNT_NO in the environment',
        env: {
          hasApiKey: !!process.env.LIVEPAY_API_KEY,
          hasAccountNo: !!process.env.LIVEPAY_ACCOUNT_NO,
          hasWebhookSecret: (process.env.LIVEPAY_WEBHOOK_SECRET || '').length >= 16,
          baseUrl: process.env.LIVEPAY_BASE_URL || 'https://livepay.me',
          nextAuthUrl: process.env.NEXTAUTH_URL || 'NOT SET (will fallback to host)',
        },
        tenant: tenant.code,
        accountNumber: 'N/A (would use tenant config)',
      }, { status: 503 })
    }

    const creds = resolved.credentials
    const source = resolved.source
    const provider = getPaymentProvider('livepay', creds)
    const proxyConfig = resolveLivePayProxy()
    const maskedAccount = (creds?.accountNo || process.env.LIVEPAY_ACCOUNT_NO || '').slice(0, 4) + '****'

    // ── Dry run (default): prove the account/key pair without charging ─────
    // A balance read exercises the same base URL, API key and account number as
    // collect-money, so a wrong key or a blocked egress IP surfaces here — with
    // no PIN prompt and no money involved.
    if (!shouldSend) {
      let balanceProbe: { ok: boolean; detail: string } = {
        ok: false,
        detail: 'Provider does not expose a balance read',
      }

      if (typeof (provider as any).checkBalance === 'function') {
        try {
          const balance = await (provider as any).checkBalance(currency)
          balanceProbe = balance?.success
            ? { ok: true, detail: `Account/key pair accepted — balance ${balance.balance} ${currency}` }
            : { ok: false, detail: balance?.failureReason || 'Balance read failed' }
        } catch (error: any) {
          balanceProbe = { ok: false, detail: error?.message || 'Balance read threw' }
        }
      }

      return NextResponse.json({
        dryRun: true,
        note: 'No collect request was sent and no PIN was fired. Add &send=true to charge the destination phone.',
        tenant: tenant.code,
        tenantId: tenant.id,
        provider: livepayProvider.code,
        credentialSource: source,
        livepayAccount: maskedAccount,
        livepayBaseUrl: creds?.baseUrl || process.env.LIVEPAY_BASE_URL || 'https://livepay.me',
        staticEgressProxyConfigured: Boolean(proxyConfig.url),
        staticEgressProxySource: proxyConfig.source,
        nextAuthUrl: process.env.NEXTAUTH_URL || null,
        hostedAt: request.headers.get('host'),
        credentialCheck: balanceProbe,
      })
    }

    // ── Live send (opt-in): this WILL fire a PIN on a real phone ───────────
    const result = await (provider as any).initiatePayment({
      amount,
      currency,
      phoneNumber: phone,
      reference,
      description: `Ping test for ${tenant.code}`,
      metadata: { ping: true, tenantCode: tenant.code },
      webhookUrl: `${(process.env.NEXTAUTH_URL || 'https://' + request.headers.get('host'))?.replace(/\/+$/, '')}/api/webhooks/livepay`,
    })

    const ipBlockMatch = /IP\s+([\d.:a-fA-F]+)\s+not allowed/i.exec(result.failureReason || '')
    const staticProxyActive = Boolean(proxyConfig.url)
    const proxyTunnelFailed = classifyPaymentFailure(result.failureReason) === 'proxy_unavailable'

    return NextResponse.json({
      dryRun: false,
      ok: result.success,
      tenant: tenant.code,
      tenantId: tenant.id,
      provider: livepayProvider.code,
      credentialSource: source,
      livepayAccount: maskedAccount,
      livepayBaseUrl: creds?.baseUrl || process.env.LIVEPAY_BASE_URL || 'https://livepay.me',
      staticEgressProxyConfigured: staticProxyActive,
      staticEgressProxySource: proxyConfig.source,
      detectedOutboundIp: ipBlockMatch ? ipBlockMatch[1] : null,
      nextAuthUrl: process.env.NEXTAUTH_URL || null,
      hostedAt: request.headers.get('host'),
      request: { amount, currency, phone: phone.slice(0, 4) + '****' + phone.slice(-2), reference },
      result,
      willPinFire: result.success && result.status === 'processing',
      hint: result.success
        ? 'LivePay accepted → PIN should fire within 5s to the phone. Check the phone for the USSD prompt.'
        : proxyTunnelFailed
          ? `Static IP proxy ${proxyConfig.source || 'LIVEPAY_PROXY_URL'} refused the tunnel BEFORE LivePay: ${result.failureReason} This is proxy-vendor billing/config — not LivePay and not these credentials. Top up the proxy vendor or fix the proxy URL, then re-run this ping.`
          : ipBlockMatch
            ? staticProxyActive
              ? `Static proxy outbound IP ${ipBlockMatch[1]} is not yet added to LivePay's IP whitelist for account ${maskedAccount}. Add ${ipBlockMatch[1]} once in partners.livepay.me → Developer Portal → IP Whitelist.`
              : `LivePay account ${maskedAccount} blocked this deployment's serverless IP ${ipBlockMatch[1]}. Either clear the IP entries on that exact LivePay account, or set LIVEPAY_PROXY_URL to a static outbound proxy IP and whitelist that one IP in LivePay.`
            : `LivePay rejected: ${result.failureReason} — fix that and the PIN will fire. Common causes: account number does not match the API key owner, reference already used, amount below the provider minimum, invalid phone.`,
    })
  } catch (error: any) {
    // Full detail goes to the log with a correlation id; the caller gets the id
    // and nothing else. A stack trace in a response tells an attacker exactly
    // which framework, version and code path they are probing.
    console.error(`[debug/livepay-ping] error correlationId=${correlationId}`, error)
    return NextResponse.json(
      { error: 'Ping failed', correlationId, hint: 'Search the server log for this correlationId for the full error.' },
      { status: 500 }
    )
  }
}
