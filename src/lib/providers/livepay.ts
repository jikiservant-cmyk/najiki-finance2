import {
  PaymentProvider,
  ProviderCredentials,
  InitiatePaymentParams,
  InitiatePaymentResponse,
  PaymentStatusResponse,
  ProviderBalanceResponse,
  ParsedWebhook,
  SendPayoutParams,
  SendPayoutResponse,
} from './types'
import crypto from 'crypto'
import http from 'http'
import https from 'https'
import net from 'net'
import tls from 'tls'
import { normalizePhone } from '@/lib/phone'

function cleanEnvUrl(raw?: string | null): string {
  if (!raw) return ''
  return raw.trim().replace(/^["']+|["']+$/g, '').trim()
}

export type LivePayProxySource =
  | 'explicit'
  | 'LIVEPAY_PROXY_URL'
  | 'QUOTAGUARDSTATIC_URL'
  | 'FIXIE_URL'

export function resolveLivePayProxy(explicitProxyUrl?: string | null): {
  url: string
  source: LivePayProxySource | null
} {
  const explicit = cleanEnvUrl(explicitProxyUrl)
  if (explicit) return { url: explicit, source: 'explicit' }
  const envUrl = cleanEnvUrl(process.env.LIVEPAY_PROXY_URL)
  if (envUrl) return { url: envUrl, source: 'LIVEPAY_PROXY_URL' }
  const quotaGuard = cleanEnvUrl(process.env.QUOTAGUARDSTATIC_URL)
  if (quotaGuard) return { url: quotaGuard, source: 'QUOTAGUARDSTATIC_URL' }
  const fixie = cleanEnvUrl(process.env.FIXIE_URL)
  if (fixie) return { url: fixie, source: 'FIXIE_URL' }
  return { url: '', source: null }
}

export function resolveLivePayProxyUrl(explicitProxyUrl?: string | null): string {
  return resolveLivePayProxy(explicitProxyUrl).url
}

/**
 * The static-IP egress proxy refused the CONNECT tunnel, so the request never
 * reached LivePay. This is an infrastructure/vendor failure — not LivePay
 * rejecting the payment and not bad SACCO credentials — and operators need the
 * HTTP status line plus the exact env var to fix.
 *
 * `connectStatus === 0` means we never got an HTTP response from the proxy at
 * all (connection refused, DNS failure, invalid proxy URL).
 */
export class LivePayProxyConnectError extends Error {
  readonly connectStatus: number
  readonly statusLine: string
  readonly proxyHost: string
  readonly proxySource: string

  constructor(opts: {
    connectStatus: number
    statusLine: string
    proxyHost: string
    proxySource: string
  }) {
    super(describeStaticProxyConnectFailure(opts))
    this.name = 'LivePayProxyConnectError'
    this.connectStatus = opts.connectStatus
    this.statusLine = opts.statusLine
    this.proxyHost = opts.proxyHost
    this.proxySource = opts.proxySource
  }
}

export function describeStaticProxyConnectFailure(opts: {
  connectStatus: number
  statusLine: string
  proxyHost: string
  proxySource: string
}): string {
  const { connectStatus, statusLine, proxyHost, proxySource } = opts
  const via = `${proxySource} → ${proxyHost}`

  let action: string
  if (connectStatus === 402) {
    action =
      `The proxy vendor refused service with HTTP 402 Payment Required — its account is out of credits ` +
      `or billing is past due. Top up the proxy account, or point ${proxySource} at a static-IP proxy with balance.`
  } else if (connectStatus === 407) {
    action =
      `The proxy rejected our credentials with HTTP 407 — fix the username:password embedded in ${proxySource}.`
  } else if (connectStatus === 403 || connectStatus === 511) {
    action =
      `The proxy policy blocked the tunnel (HTTP ${connectStatus}) — check the proxy vendor dashboard ` +
      `for a suspended account or IP restrictions.`
  } else if (connectStatus === 0) {
    action =
      `No HTTP response from the proxy — verify ${proxySource} is a reachable proxy URL ` +
      `(http://user:pass@host:port) and that this deployment can connect to it.`
  } else if (connectStatus >= 500) {
    action =
      `The proxy could not reach LivePay (HTTP ${connectStatus}) — likely a transient proxy outage; ` +
      `check the vendor status page or retry.`
  } else {
    action = `The proxy refused the tunnel (HTTP ${connectStatus}) — check ${proxySource} and the proxy vendor account.`
  }

  return (
    `Static IP proxy error via ${via}: CONNECT failed (${statusLine}). ${action} ` +
    `LivePay was never contacted, so no PIN was sent.`
  )
}

function openConnectTunnel(
  proxyUrl: URL,
  proxySource: string,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal | null
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const proxyIsTls = proxyUrl.protocol === 'https:'
    const proxyPort = proxyUrl.port ? Number(proxyUrl.port) : proxyIsTls ? 443 : 80
    const proxyHost = `${proxyUrl.hostname}:${proxyPort}`

    const socket: net.Socket = proxyIsTls
      ? tls.connect({
          host: proxyUrl.hostname,
          port: proxyPort,
          servername: proxyUrl.hostname,
        })
      : net.connect({
          host: proxyUrl.hostname,
          port: proxyPort,
        })

    let settled = false
    const finishError = (err: Error) => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(err)
    }

    if (signal) {
      if (signal.aborted) {
        finishError(signal.reason instanceof Error ? signal.reason : new Error('Request aborted'))
        return
      }
      signal.addEventListener(
        'abort',
        () => {
          finishError(signal.reason instanceof Error ? signal.reason : new Error('Request timed out'))
        },
        { once: true }
      )
    }

    // At this stage the only socket is our connection to the proxy itself, so
    // any error here means we could not even reach the proxy host (refused,
    // DNS, TLS to proxy) — classify it as a proxy failure, not a LivePay one.
    const onTunnelSocketError = (err: Error) => {
      finishError(
        new LivePayProxyConnectError({
          connectStatus: 0,
          statusLine: `connection to proxy failed: ${err.message}`,
          proxyHost,
          proxySource,
        })
      )
    }

    socket.once('error', onTunnelSocketError)

    const sendConnect = () => {
      const hostAuthority = `${targetHost}:${targetPort}`
      const lines = [
        `CONNECT ${hostAuthority} HTTP/1.1`,
        `Host: ${hostAuthority}`,
        'Proxy-Connection: Keep-Alive',
      ]

      if (proxyUrl.username || proxyUrl.password) {
        const credentials = `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`
        lines.push(`Proxy-Authorization: Basic ${Buffer.from(credentials, 'utf8').toString('base64')}`)
      }

      socket.write(`${lines.join('\r\n')}\r\n\r\n`)

      let headerBuf = Buffer.alloc(0)
      const onData = (chunk: Buffer) => {
        headerBuf = Buffer.concat([headerBuf, chunk])
        const markerIdx = headerBuf.indexOf('\r\n\r\n')
        if (markerIdx === -1) {
          if (headerBuf.length > 16_384) {
            socket.off('data', onData)
            finishError(new Error('Proxy CONNECT response header exceeded 16KB'))
          }
          return
        }

        socket.off('data', onData)
        const headerText = headerBuf.subarray(0, markerIdx).toString('latin1')
        const leftover = headerBuf.subarray(markerIdx + 4)
        const statusLine = headerText.split('\r\n')[0] || ''
        const match = /^HTTP\/1\.\d\s+(\d{3})/i.exec(statusLine)
        const statusCode = match ? Number(match[1]) : 0

        if (statusCode !== 200) {
          finishError(
            new LivePayProxyConnectError({
              connectStatus: statusCode,
              statusLine: statusLine || 'invalid response',
              proxyHost,
              proxySource,
            })
          )
          return
        }

        settled = true
        socket.removeListener('error', onTunnelSocketError)
        if (leftover.length > 0) {
          socket.unshift(leftover)
        }
        resolve(socket)
      }

      socket.on('data', onData)
    }

    if (proxyIsTls) {
      socket.once('secureConnect', sendConnect)
    } else {
      socket.once('connect', sendConnect)
    }
  })
}

export async function livePayFetch(
  input: string | URL,
  init?: RequestInit,
  explicitProxyUrl?: string | null
): Promise<Response> {
  const proxy = resolveLivePayProxy(explicitProxyUrl)
  if (!proxy.url) {
    return globalThis.fetch(input, init)
  }

  const proxySource = proxy.source || 'LIVEPAY_PROXY_URL'
  let proxyUrl: URL
  try {
    proxyUrl = new URL(proxy.url)
  } catch (err: any) {
    // A malformed proxy URL is an operator config error, not a LivePay outage.
    throw new LivePayProxyConnectError({
      connectStatus: 0,
      statusLine: `invalid proxy URL in ${proxySource}: ${err?.message || 'unparseable URL'}`,
      proxyHost: '(unparsed)',
      proxySource,
    })
  }
  const targetUrl = typeof input === 'string' ? new URL(input) : input
  const isTargetHttps = targetUrl.protocol === 'https:'
  const targetPort = targetUrl.port ? Number(targetUrl.port) : isTargetHttps ? 443 : 80

  const rawTunnelSocket = await openConnectTunnel(
    proxyUrl,
    proxySource,
    targetUrl.hostname,
    targetPort,
    init?.signal
  )

  const transportSocket: net.Socket = isTargetHttps
    ? tls.connect({
        socket: rawTunnelSocket,
        servername: targetUrl.hostname,
      })
    : rawTunnelSocket

  return new Promise<Response>((resolve, reject) => {
    let settled = false
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      transportSocket.destroy()
      reject(err)
    }

    if (init?.signal) {
      if (init.signal.aborted) {
        fail(init.signal.reason instanceof Error ? init.signal.reason : new Error('Request aborted'))
        return
      }
      init.signal.addEventListener(
        'abort',
        () => fail(init.signal?.reason instanceof Error ? init.signal.reason : new Error('Request timed out')),
        { once: true }
      )
    }

    const requestHeaders: Record<string, string> = {}
    if (init?.headers) {
      const normalized = new Headers(init.headers)
      normalized.forEach((value, key) => {
        requestHeaders[key] = value
      })
    }

    let bodyBuffer: Buffer | undefined
    if (typeof init?.body === 'string') {
      bodyBuffer = Buffer.from(init.body, 'utf8')
      if (!requestHeaders['content-length'] && !requestHeaders['Content-Length']) {
        requestHeaders['Content-Length'] = String(bodyBuffer.byteLength)
      }
    } else if (init?.body instanceof Uint8Array) {
      bodyBuffer = Buffer.from(init.body)
      if (!requestHeaders['content-length'] && !requestHeaders['Content-Length']) {
        requestHeaders['Content-Length'] = String(bodyBuffer.byteLength)
      }
    }

    const reqFn = isTargetHttps ? https.request : http.request
    const agent = isTargetHttps
      ? new https.Agent({ keepAlive: false })
      : new http.Agent({ keepAlive: false })
    ;(agent as any).createConnection = () => transportSocket

    const req = reqFn(
      {
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname,
        port: targetPort,
        method: init?.method || 'GET',
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers: requestHeaders,
        agent,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
        res.on('error', fail)
        res.on('end', () => {
          if (settled) return
          settled = true
          const responseHeaders = new Headers()
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) responseHeaders.append(k, item)
            } else if (typeof v === 'string') {
              responseHeaders.set(k, v)
            }
          }
          const combined = Buffer.concat(chunks)
          transportSocket.destroy()
          resolve(
            new Response(combined, {
              status: res.statusCode || 200,
              statusText: res.statusMessage || '',
              headers: responseHeaders,
            })
          )
        })
      }
    )

    req.once('error', fail)
    if (bodyBuffer) req.write(bodyBuffer)
    req.end()
  })
}

export class LivePayProvider implements PaymentProvider {
  code = 'livepay'
  name = 'LivePay'

  private apiKey: string
  private accountNo: string
  private webhookSecret: string
  private baseUrl: string

  constructor(config?: Partial<ProviderCredentials>) {
    const clean = (v?: string) => (v ? v.trim().replace(/^["']+|["']+$/g, '').trim() : '')
    const cleanKey = (v?: string) => clean(clean(v).replace(/^bearer\s+/i, ''))
    const cleanUrl = (v?: string) => clean(v).replace(/\/+$/, '') || 'https://livepay.me'

    // An explicit tenant config is never supplemented from the platform account.
    if (config) {
      this.apiKey = cleanKey(config.apiKey || config.api_key)
      this.accountNo = clean(config.accountNo || config.account_number || config.accountNumber)
      this.webhookSecret = clean(config.webhookSecret || config.webhook_secret)
      this.baseUrl = cleanUrl(config.baseUrl || config.base_url)
      if (!this.apiKey || !this.accountNo || this.webhookSecret.length < 16) {
        throw new Error('Incomplete tenant LivePay credentials')
      }
    } else {
      this.apiKey = cleanKey(process.env.LIVEPAY_API_KEY)
      this.accountNo = clean(process.env.LIVEPAY_ACCOUNT_NO || process.env.LIVEPAY_ACCOUNT_NUMBER)
      this.webhookSecret = clean(process.env.LIVEPAY_WEBHOOK_SECRET || process.env.LIVEPAY_SECRET_KEY)
      this.baseUrl = cleanUrl(process.env.LIVEPAY_BASE_URL)
    }
  }

  async initiatePayment(params: InitiatePaymentParams): Promise<InitiatePaymentResponse> {
    // Normalize local mobile money formats (e.g. "0772123456" -> "256772123456",
    // "+256772123456" -> "256772123456") so member deposits match the exact
    // 12-digit country-prefixed MSISDN format that triggers LivePay PIN prompts.
    const rawPhone = String(params.phoneNumber || '').trim()
    const normalizedPhone = normalizePhone(rawPhone).replace(/[\s\-()]/g, '').replace(/^\+/, '')
    // For UGX, LivePay example uses 50000 (major units, zero-decimal). Ensure amount is integer.
    const normalizedAmount = params.currency?.toUpperCase() === 'UGX' ? Math.round(Number(params.amount)) : params.amount
    // Enforce reference constraints per docs: max 30, no spaces.
    // NOT dead code: this is the external-API boundary, and `params.reference`
    // is caller-supplied. Our own generators stay inside 30 (see
    // generatePayoutReference), but a provider client is a public seam — the
    // truncation has to hold here, not only at home.
    let safeReference = String(params.reference || '').trim().replace(/\s+/g, '-')
    if (safeReference.length > 30) safeReference = safeReference.slice(0, 30)
    const payload: Record<string, any> = {
      accountNumber: this.accountNo,
      phoneNumber: normalizedPhone,
      amount: normalizedAmount,
      currency: params.currency || 'UGX',
      reference: safeReference,
      description: params.description || 'Payment',
    }
    // Only add network for non-UGX per docs
    if (payload.currency.toUpperCase() !== 'UGX' && (params as any).network) {
      payload.network = (params as any).network
    }

    const viaProxy = Boolean(resolveLivePayProxyUrl())
    console.log(`[LivePay] collect-money → ${this.baseUrl}/api/collect-money phone=${normalizedPhone.slice(0,4)}****${normalizedPhone.slice(-2)} amount=${normalizedAmount} ${payload.currency} ref=${safeReference} account=${this.accountNo.slice(0,4)}**** proxy=${viaProxy ? 'static-ip' : 'direct'}`)

    try {
      const response = await livePayFetch(`${this.baseUrl}/api/collect-money`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15_000),
      })

      let data: any = null
      let bodyText = ''
      try {
        bodyText = await response.text()
        data = JSON.parse(bodyText)
      } catch {
        // LivePay returned non-JSON (e.g. HTML 500 on bad account) — treat as failed, not silent processing
        console.error(`[LivePay] Non-JSON response from collect-money: status=${response.status} body=${bodyText.slice(0,500)}`)
        return {
          success: false,
          status: 'failed',
          failureReason: `LivePay returned non-JSON (status ${response.status}): ${bodyText.slice(0,200)}`,
        }
      }

      console.log(`[LivePay] collect-money response status=${response.status} success=${data?.success} ref=${params.reference} data=${JSON.stringify(data).slice(0,500)}`)

      if (response.ok && data.success) {
        const tx = data?.data && typeof data.data === 'object' ? data.data : data
        // LivePay accepted — PIN should be sent within seconds.
        // Only store LivePay's own transaction identifier (`internal_reference` /
        // `transactionId`), never our customer `reference`, so subsequent status
        // polls match LivePay's real `internal_reference` cleanly.
        return {
          success: true,
          providerPaymentId:
            tx?.internal_reference ||
            tx?.transactionId ||
            data.internal_reference ||
            data.transactionId ||
            undefined,
          status: 'processing',
          metadata: data,
        }
      }

      // LivePay rejected — surface reason so gateway can return 400/failed not silent 200
      const livePayError = data?.error || data?.message || data?.error_description || JSON.stringify(data).slice(0,300)
      // Distinguish 5xx (retryable processing) vs 4xx/200+success:false (failed)
      const isRetryable = response.status >= 500 || response.status === 429 || data?.code === 'TIMEOUT'
      return {
        success: false,
        status: isRetryable ? 'processing' : 'failed',
        failureReason: livePayError || `LivePay rejected (HTTP ${response.status})`,
      }
    } catch (error: any) {
      // The static-IP proxy refused the tunnel (e.g. HTTP 402 Payment Required
      // = the proxy vendor account is out of credit). LivePay never saw the
      // request, so this must NOT be reported as a LivePay/network failure —
      // it is an infrastructure failure with its own operator action.
      if (error instanceof LivePayProxyConnectError) {
        console.error(
          `[LivePay] collect-money BLOCKED before LivePay by static IP proxy ref=${params.reference} ` +
            `source=${error.proxySource} host=${error.proxyHost} connectStatus=${error.connectStatus} ` +
            `status="${error.statusLine}"`
        )
        return {
          success: false,
          status: 'failed',
          failureReason: error.message,
        }
      }
      const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError' || String(error?.message).includes('timeout')
      console.error(`[LivePay] collect-money fetch failed ref=${params.reference} timeout=${isTimeout} error=${error?.message} stack=${error?.stack?.slice(0,300)}`)
      return {
        success: false,
        // Only timeout is ambiguous (PIN may still arrive) — keep processing so webhook can confirm
        // Other network errors are failed so SACCO gets actionable error, not silent pending
        status: isTimeout ? 'processing' : 'failed',
        failureReason: isTimeout ? `LivePay timeout after 15s: ${error.message}` : `LivePay network error: ${error.message}`,
      }
    }
  }

  /**
   * Send money out of the merchant account to a mobile-money wallet.
   *
   * LivePay's disbursement endpoint is `POST /send-money` on the same host and
   * with the same Bearer key as `collect-money`; the payload is the collection
   * payload with a different path. The response is
   * `{ success, message, reference, internal_reference }`, where `reference` is
   * optional in practice — the authoritative correlation key is
   * `internal_reference`, which is what `/transaction-status` also indexes.
   *
   * Three things are deliberately different from `initiatePayment`:
   *
   *   1. **A missing `internal_reference` on a 2xx is ambiguous, not success.**
   *      For a collection, a 200 without an id still means "ask the payer for
   *      their PIN and we will find out"; for a payout it means money is moving
   *      and we have no handle on it. The caller must reconcile by reference.
   *   2. **An `Idempotency-Key` is forwarded.** LivePay honours the header, so a
   *      retry of the same request cannot pay the same person twice at the rail
   *      level even if we are retried at ours.
   *   3. **A proxy refusal before the tunnel is a definite failure**, not an
   *      ambiguous one: LivePay was never contacted. A timeout after the tunnel
   *      opened is ambiguous, because the transfer may already be queued.
   */
  async sendPayout(params: SendPayoutParams): Promise<SendPayoutResponse> {
    const rawPhone = String(params.phoneNumber || '').trim()
    const normalizedPhone = normalizePhone(rawPhone).replace(/[\s\-()]/g, '').replace(/^\+/, '')
    const currency = String(params.currency || 'UGX').toUpperCase()
    const normalizedAmount =
      currency === 'UGX' ? Math.round(Number(params.amount)) : Number(params.amount)

    // External-API boundary: `params.reference` is caller-supplied, so the
    // 30-character cap is enforced here rather than trusted from the caller.
    let safeReference = String(params.reference || '').trim().replace(/\s+/g, '-')
    if (safeReference.length > 30) safeReference = safeReference.slice(0, 30)

    const payload: Record<string, any> = {
      accountNumber: this.accountNo,
      phoneNumber: normalizedPhone,
      amount: normalizedAmount,
      currency,
      reference: safeReference,
      description: params.description || 'Withdrawal',
    }
    if (currency !== 'UGX' && (params as any).network) {
      payload.network = (params as any).network
    }

    const viaProxy = Boolean(resolveLivePayProxyUrl())
    console.log(
      `[LivePay] send-money → ${this.baseUrl}/api/send-money phone=${normalizedPhone.slice(0, 4)}****${normalizedPhone.slice(-2)} ` +
        `amount=${normalizedAmount} ${currency} ref=${safeReference} account=${this.accountNo.slice(0, 4)}**** ` +
        `proxy=${viaProxy ? 'static-ip' : 'direct'} idempotent=${Boolean(params.idempotencyKey)}`
    )

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.apiKey}`,
    }
    if (params.idempotencyKey) headers['Idempotency-Key'] = params.idempotencyKey

    try {
      const response = await livePayFetch(`${this.baseUrl}/api/send-money`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(20_000),
      })

      let data: any = null
      let bodyText = ''
      try {
        bodyText = await response.text()
        data = bodyText ? JSON.parse(bodyText) : {}
      } catch {
        console.error(`[LivePay] Non-JSON response from send-money: status=${response.status} body=${bodyText.slice(0, 500)}`)
        // A 5xx with an unreadable body may still have moved money; a 4xx did
        // not. Only the 5xx is worth reconciling.
        return {
          success: false,
          status: 'processing',
          ambiguous: response.status >= 500,
          failureReason: `LivePay returned non-JSON (status ${response.status}): ${bodyText.slice(0, 200)}`,
        }
      }

      console.log(
        `[LivePay] send-money response status=${response.status} success=${data?.success} ref=${safeReference} ` +
          `data=${JSON.stringify(data).slice(0, 500)}`
      )

      const tx = data?.data && typeof data.data === 'object' ? data.data : data
      const providerPayoutId =
        tx?.internal_reference ||
        tx?.transactionId ||
        data?.internal_reference ||
        data?.transactionId ||
        undefined

      if (response.ok && data?.success !== false) {
        return {
          success: true,
          providerPayoutId,
          status: 'processing',
          ambiguous: !providerPayoutId,
          metadata: data,
          failureReason: !providerPayoutId
            ? 'LivePay accepted the payout without returning an internal_reference — reconcile by reference before retrying'
            : undefined,
        }
      }

      const livePayError =
        data?.error || data?.message || data?.error_description || JSON.stringify(data).slice(0, 300)
      const isRetryable = response.status >= 500 || response.status === 429 || data?.code === 'TIMEOUT'
      return {
        success: false,
        status: isRetryable ? 'processing' : 'failed',
        // 429/5xx: the request may have been processed. Nothing to retry
        // blindly — the caller reconciles.
        ambiguous: isRetryable,
        providerPayoutId,
        failureReason: livePayError || `LivePay rejected the payout (HTTP ${response.status})`,
      }
    } catch (error: any) {
      if (error instanceof LivePayProxyConnectError) {
        console.error(
          `[LivePay] send-money BLOCKED before LivePay by static IP proxy ref=${safeReference} ` +
            `source=${error.proxySource} host=${error.proxyHost} connectStatus=${error.connectStatus} ` +
            `status="${error.statusLine}"`
        )
        // LivePay never saw the request, so this is a definite failure — no
        // money moved and retrying after the proxy is fixed is safe.
        return {
          success: false,
          status: 'failed',
          ambiguous: false,
          failureReason: error.message,
        }
      }
      const isTimeout =
        error?.name === 'TimeoutError' ||
        error?.name === 'AbortError' ||
        String(error?.message).toLowerCase().includes('timeout')
      console.error(
        `[LivePay] send-money fetch failed ref=${safeReference} timeout=${isTimeout} error=${error?.message} ` +
          `stack=${error?.stack?.slice(0, 300)}`
      )
      // A timeout or reset after the request was written may have been
      // processed. Never let the caller treat that as "no money moved".
      return {
        success: false,
        status: 'processing',
        ambiguous: true,
        failureReason: isTimeout
          ? `LivePay timeout after 20s: ${error?.message}`
          : `LivePay network error: ${error?.message}`,
      }
    }
  }

  /**
   * Payout status.
   *
   * The same `/api/transaction-status` endpoint that resolves a collection
   * resolves a disbursement, and it is keyed by the same `reference` we sent to
   * `/send-money`. Reusing `checkPaymentStatus` keeps one parser for both — the
   * only difference is intent, so the amount/currency gates are applied by the
   * caller (`payout-security.ts`), never by parsing.
   */
  async checkPayoutStatus(
    reference: string,
    currency: string = 'UGX',
    providerPayoutId?: string
  ): Promise<PaymentStatusResponse> {
    return this.checkPaymentStatus(reference, currency, providerPayoutId)
  }

  /**
   * Read the live float in `this.accountNo`.
   *
   * `GET /api/check-balance?accountNumber=…&currency=…` answers
   * `{ success, account_number, currency, balance, status }`. This is the
   * authoritative number for "how much can actually be sent right now": the
   * gateway's own ledger can disagree with the provider (fees, manual
   * top-ups, transfers made in the LivePay dashboard), and a withdrawal that
   * the ledger thinks is covered will fail if the provider account is empty.
   *
   * Never throws. A transport failure returns `success: false` with
   * `balance: null`, because a monitoring page that throws is less useful than
   * one that says "could not read the balance".
   */
  async checkBalance(currency: string = 'UGX'): Promise<ProviderBalanceResponse> {
    try {
      const url = new URL(`${this.baseUrl}/api/check-balance`)
      url.searchParams.append('accountNumber', this.accountNo)
      url.searchParams.append('currency', currency)

      const response = await livePayFetch(url.toString(), {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.apiKey}`,
        },
        signal: AbortSignal.timeout(10_000),
      })

      const text = await response.text()
      let data: any = {}
      try {
        data = text ? JSON.parse(text) : {}
      } catch {
        return {
          success: false,
          currency,
          balance: null,
          failureReason: `LivePay returned a non-JSON balance response (HTTP ${response.status})`,
        }
      }

      // Providers in this ecosystem are inconsistent about wrapping the body;
      // accept both `{...}` and `{ data: {...} }`, exactly like send-money.
      const body = data?.data && typeof data.data === 'object' ? data.data : data
      const rawBalance = body?.balance ?? data?.balance
      const balance =
        rawBalance === null || rawBalance === undefined || rawBalance === ''
          ? null
          : Number(rawBalance)

      const ok = response.ok && data?.success !== false && balance !== null && Number.isFinite(balance)
      if (!ok) {
        return {
          success: false,
          accountNumber: body?.account_number ?? this.accountNo,
          currency: String(body?.currency ?? currency).toUpperCase(),
          balance: balance !== null && Number.isFinite(balance) ? balance : null,
          status: body?.status,
          failureReason:
            data?.error ||
            data?.message ||
            `LivePay could not report a balance (HTTP ${response.status})`,
          raw: data,
        }
      }

      return {
        success: true,
        accountNumber: String(body?.account_number ?? this.accountNo),
        currency: String(body?.currency ?? currency).toUpperCase(),
        balance,
        status: body?.status,
        raw: data,
      }
    } catch (error: any) {
      const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError'
      console.error(
        `[LivePay] check-balance failed account=${this.accountNo.slice(0, 4)}**** ` +
          `currency=${currency} timeout=${isTimeout} error=${error?.message}`
      )
      return {
        success: false,
        currency,
        balance: null,
        failureReason: isTimeout
          ? 'LivePay did not answer the balance request in time'
          : `Could not reach LivePay: ${error?.message || 'unknown error'}`,
      }
    }
  }

  async checkPaymentStatus(reference: string, currency: string = 'UGX', providerPaymentId?: string): Promise<PaymentStatusResponse> {
    try {
      // External-API boundary: `reference` reaches this method from payment rows,
      // cron jobs and callers, so normalise it here instead of assuming the
      // stored form is well-formed.
      let safeReference = String(reference || '').trim().replace(/\s+/g, '-')
      if (safeReference.length > 30) safeReference = safeReference.slice(0, 30)

      const queryByReference = async (refParam: string) => {
        const url = new URL(`${this.baseUrl}/api/transaction-status`)
        url.searchParams.append('accountNumber', this.accountNo)
        url.searchParams.append('currency', currency)
        url.searchParams.append('reference', refParam)

        const response = await livePayFetch(url.toString(), {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${this.apiKey}`,
          },
          signal: AbortSignal.timeout(10_000),
        })

        const text = await response.text()
        const parsed = text ? JSON.parse(text) : {}
        return { response, data: parsed }
      }

      let response: Response
      let data: any = null
      try {
        const first = await queryByReference(safeReference)
        response = first.response
        data = first.data
      } catch (firstErr: any) {
        if (firstErr instanceof SyntaxError) {
          return {
            success: false,
            status: 'pending',
            failureReason: 'Status check returned non-JSON',
          }
        }
        throw firstErr
      }

      const extractStatusString = (body: any): string => {
        const txObj =
          (body?.data && typeof body.data === 'object' ? body.data : null) ||
          (body?.transaction && typeof body.transaction === 'object' ? body.transaction : null) ||
          body
        return String(txObj?.status ?? body?.status ?? '').trim().toLowerCase()
      }

      let statusString = extractStatusString(data)
      const isOkPayload = (res: Response, body: any, st: string) =>
        res.ok && body && body.success !== false && (Boolean(body.success) || st.length > 0)

      // If querying by customer_reference returned 404 / not-found (not a 5xx outage)
      // and we also know LivePay's `internal_reference` (`providerPaymentId`), query by
      // `providerPaymentId` as well because some LivePay accounts index `/transaction-status`
      // on `internal_reference`.
      const cleanProviderId = String(providerPaymentId || '').trim()
      if (
        !isOkPayload(response, data, statusString) &&
        response.status < 500 &&
        cleanProviderId &&
        cleanProviderId !== safeReference
      ) {
        try {
          const second = await queryByReference(cleanProviderId)
          const secondStatus = extractStatusString(second.data)
          if (isOkPayload(second.response, second.data, secondStatus)) {
            response = second.response
            data = second.data
            statusString = secondStatus
          }
        } catch {
          // Keep primary response diagnostics if fallback lookup fails.
        }
      }

      if (isOkPayload(response, data, statusString)) {
        const tx =
          (data?.data && typeof data.data === 'object' ? data.data : null) ||
          (data?.transaction && typeof data.transaction === 'object' ? data.transaction : null) ||
          data
        let status: PaymentStatusResponse['status'] = 'pending'

        if (['success', 'successful', 'completed', 'paid', 'approved'].includes(statusString)) {
          status = 'success'
        } else if (
          ['failed', 'failure', 'declined', 'cancelled', 'canceled', 'expired', 'rejected'].includes(
            statusString
          )
        ) {
          status = 'failed'
        }

        const rawAmount = tx?.amount ?? data?.amount
        const parsedAmount =
          rawAmount !== undefined && rawAmount !== null && rawAmount !== ''
            ? Number(rawAmount)
            : undefined

        // Same gross/net split as the webhook parser: `/transaction-status`
        // returns the payer's gross plus LivePay's fee.
        const rawCharge = tx?.charge ?? data?.charge
        const parsedCharge =
          rawCharge === undefined || rawCharge === null || rawCharge === ''
            ? undefined
            : Number(rawCharge)

        return {
          success: true,
          status,
          amount: parsedAmount !== undefined && Number.isFinite(parsedAmount) ? parsedAmount : rawAmount,
          charge: parsedCharge !== undefined && Number.isFinite(parsedCharge) ? parsedCharge : undefined,
          currency: tx?.currency || data?.currency || currency,
          providerPaymentId:
            tx?.internal_reference ||
            tx?.transactionId ||
            tx?.provider_transaction_id ||
            data?.internal_reference ||
            data?.transactionId ||
            data?.provider_transaction_id ||
            providerPaymentId,
          failureReason:
            status === 'failed'
              ? tx?.message || tx?.failure_reason || data?.message || 'Payment declined or expired'
              : undefined,
          httpStatus: response.status,
          raw: data,
        }
      }

      return {
        success: false,
        status: 'pending',
        failureReason: data?.message || data?.error || `Status check failed (HTTP ${response.status})`,
        httpStatus: response.status,
        raw: data,
      }
    } catch (error) {
      console.error('[LivePay] Error checking payment status:', error)
      return {
        success: false,
        status: 'pending',
        failureReason: error instanceof Error ? error.message : 'Unknown error',
      }
    }
  }

  async validateWebhookSignature(
    payload: string,
    signatureHeader: string,
    headers?: Record<string, string>,
    requestUrl?: string,
    additionalUrls?: string[]
  ): Promise<boolean> {
    try {
      // P0-1: FAIL CLOSED. If secret is missing or too short, reject immediately.
      // An empty secret must NEVER compute an empty-key HMAC.
      if (!this.webhookSecret || this.webhookSecret.trim().length < 16) {
        console.error('[LivePay] REJECTING webhook: webhookSecret is not configured or too short (fail-closed)')
        return false
      }

      let sigValue = signatureHeader
      if (!sigValue && headers) {
        // Fallback to checking headers case-insensitively
        const keys = Object.keys(headers)
        const foundKey = keys.find(k => k.toLowerCase() === 'x-webhook-signature' || k.toLowerCase() === 'signature')
        if (foundKey) {
          sigValue = headers[foundKey]
        }
      }

      if (!sigValue) {
        console.warn('[LivePay] Webhook signature verification skipped: signature is missing')
        return false
      }

      const parts = sigValue.split(',')
      const timestampPart = parts.find(p => p.trim().startsWith('t='))
      const signaturePart = parts.find(p => p.trim().startsWith('v='))

      if (!timestampPart || !signaturePart) {
        console.warn('[LivePay] Webhook signature verification failed: invalid signature format', sigValue)
        return false
      }

      const timestamp = timestampPart.split('=')[1]?.trim()
      const receivedSignature = signaturePart.split('=')[1]?.trim()

      if (!timestamp || !receivedSignature) {
        console.warn('[LivePay] Webhook signature verification failed: missing timestamp or signature value')
        return false
      }

      // P1-6: Replay window check - ensure timestamp is within 5 minutes (300,000 ms)
      const timestampNum = Number(timestamp)
      if (isNaN(timestampNum) || timestampNum <= 0) {
        console.warn('[LivePay] Webhook signature verification failed: invalid timestamp value', timestamp)
        return false
      }
      const timestampMs = timestampNum < 1e11 ? timestampNum * 1000 : timestampNum
      const now = Date.now()
      const maxReplayDriftMs = 5 * 60 * 1000
      if (Math.abs(now - timestampMs) > maxReplayDriftMs) {
        console.error(`[LivePay] Webhook REJECTED: timestamp outside 5-minute replay window (received: ${timestampMs}, now: ${now})`)
        return false
      }

      const webhookPayload = JSON.parse(payload)
      const txPayload =
        webhookPayload?.data && typeof webhookPayload.data === 'object'
          ? webhookPayload.data
          : webhookPayload

      // Official LivePay specification (https://docs.livepay.me/webhooks):
      //   sorted_params = { customer_reference, internal_reference, status } sorted alphabetically.
      //   Note: `amount` and `currency` are NOT included in LivePay's signature string
      //   (amount & currency are separately verified against the stored PaymentIntent in DB).
      const officialParams: Record<string, string> = {
        customer_reference: String(txPayload.customer_reference ?? webhookPayload.customer_reference ?? ''),
        internal_reference: String(txPayload.internal_reference ?? webhookPayload.internal_reference ?? ''),
        status: String(txPayload.status ?? webhookPayload.status ?? ''),
      }
      // Also support legacy 5-key simulator signatures so existing simulation & unit tests remain valid.
      const legacyParams: Record<string, string> = {
        amount: String(txPayload.amount ?? webhookPayload.amount ?? ''),
        currency: String(txPayload.currency ?? webhookPayload.currency ?? ''),
        ...officialParams,
      }
      const paramSets: Array<Record<string, string>> = [officialParams, legacyParams]
      
      // Candidate webhook URLs. The URL is part of the signed string, so the
      // caller passes the canonical origin first and env-configured origins
      // after it. A caller-supplied host is deliberately NOT trusted here
      // outside development — see buildSignatureUrlCandidates() in the route.
      const possibleWebhookUrls: string[] = []

      const candidates = [requestUrl, ...(additionalUrls ?? [])].filter(
        (url): url is string => typeof url === 'string' && url.length > 0
      )

      for (const candidate of candidates) {
        possibleWebhookUrls.push(candidate)
        possibleWebhookUrls.push(candidate.endsWith('/') ? candidate.slice(0, -1) : `${candidate}/`)
      }

      for (const envOrigin of [
        process.env.NEXTAUTH_URL,
        process.env.PUBLIC_BASE_URL,
        process.env.URL,
        process.env.DEPLOY_PRIME_URL,
      ]) {
        if (envOrigin) {
          const fallbackUrl = `${envOrigin.replace(/\/$/, '')}/api/webhooks/livepay`
          possibleWebhookUrls.push(fallbackUrl)
          possibleWebhookUrls.push(`${fallbackUrl}/`)
        }
      }

      const vercelUrl = process.env.VERCEL_URL
      if (vercelUrl) {
        const fallbackVercel = `https://${vercelUrl.replace(/\/$/, '')}/api/webhooks/livepay`
        possibleWebhookUrls.push(fallbackVercel)
        possibleWebhookUrls.push(`${fallbackVercel}/`)
      }

      if (process.env.NODE_ENV !== 'production') {
        possibleWebhookUrls.push('http://localhost:3000/api/webhooks/livepay')
      }

      const uniqueUrls = Array.from(new Set(possibleWebhookUrls))
      if (uniqueUrls.length === 0) {
        console.error('[LivePay] No webhook base URL available for signature verification (fail-closed)')
        return false
      }

      const normalizedReceived = receivedSignature.toLowerCase()
      const receivedBuffer = Buffer.from(normalizedReceived, 'utf8')

      for (const webhookUrl of uniqueUrls) {
        for (const paramSet of paramSets) {
          const sortedKeys = Object.keys(paramSet).sort()
          let stringToSign = `${webhookUrl}${timestamp}`
          for (const key of sortedKeys) {
            stringToSign += `${key}${paramSet[key]}`
          }

          const expectedSignature = crypto
            .createHmac('sha256', this.webhookSecret || '')
            .update(stringToSign, 'utf8')
            .digest('hex')

          const expectedBuffer = Buffer.from(expectedSignature, 'utf8')

          if (
            receivedBuffer.length === expectedBuffer.length &&
            crypto.timingSafeEqual(receivedBuffer, expectedBuffer)
          ) {
            return true
          }
        }
      }

      console.error(
        `[LivePay] Webhook signature verification failed. Tried URLs:`, uniqueUrls,
        `Payload:`, payload,
        `Expected signature with secret length ${this.webhookSecret?.length || 0} did not match received ${receivedSignature}`
      )
      return false
    } catch (err) {
      console.error('[LivePay] Webhook signature verification failed with error:', err)
      return false
    }
  }

  async parseWebhookPayload(payload: any): Promise<ParsedWebhook> {
    const tx =
      (payload?.data && typeof payload.data === 'object' ? payload.data : null) ||
      (payload?.transaction && typeof payload.transaction === 'object' ? payload.transaction : null) ||
      payload
    const statusString = String(tx?.status ?? payload?.status ?? '').trim().toLowerCase()
    
    let status: ParsedWebhook['status'] = 'pending'
    if (['success', 'successful', 'completed', 'paid', 'approved'].includes(statusString)) {
      status = 'success'
    } else if (
      ['failed', 'failure', 'declined', 'cancelled', 'canceled', 'expired', 'rejected'].includes(
        statusString
      )
    ) {
      status = 'failed'
    }

    const rawAmount = tx?.amount ?? payload?.amount
    const parsedAmount =
      rawAmount !== undefined && rawAmount !== null && rawAmount !== ''
        ? Number(rawAmount)
        : rawAmount

    // LivePay bills the payer GROSS and reports its own collection fee in
    // `charge` (e.g. amount 17,510 / charge 510 for a 17,000 request). Dropping
    // it here is what made every fee-bearing payment fail the amount gate:
    // callers could only compare the gross to the intent. See
    // src/lib/provider-amount.ts.
    const rawCharge = tx?.charge ?? payload?.charge
    const parsedCharge =
      rawCharge === undefined || rawCharge === null || rawCharge === ''
        ? undefined
        : Number(rawCharge)

    // Collections and disbursements share one callback endpoint and one payload
    // shape. When LivePay names the direction we trust it; when it does not
    // (older payloads, the simulator) the field stays absent and the inbound
    // route resolves the reference against payments first, then payouts.
    const directionRaw = String(tx?.type ?? payload?.type ?? tx?.transaction_type ?? '').trim().toLowerCase()
    const direction: ParsedWebhook['direction'] =
      directionRaw === 'disbursement' || directionRaw === 'payout' || directionRaw === 'send_money'
        ? 'payout'
        : directionRaw === 'collection' || directionRaw === 'collect'
          ? 'collection'
          : undefined

    return {
      reference: tx?.customer_reference || tx?.reference || payload?.customer_reference || payload?.reference,
      providerPaymentId:
        tx?.internal_reference ||
        tx?.transactionId ||
        tx?.provider_transaction_id ||
        payload?.internal_reference ||
        payload?.transactionId ||
        payload?.provider_transaction_id,
      status,
      ...(direction ? { direction } : {}),
      amount: typeof parsedAmount === 'number' && Number.isFinite(parsedAmount) ? parsedAmount : rawAmount,
      charge: typeof parsedCharge === 'number' && Number.isFinite(parsedCharge) ? parsedCharge : undefined,
      currency: tx?.currency || payload?.currency,
      metadata: payload,
      failureReason:
        status === 'failed'
          ? tx?.message || tx?.failure_reason || payload?.message || 'Payment failed'
          : undefined,
    }
  }
}
