// Payment Provider Interface
// All payment providers (LivePay, MTN, Airtel, Pesapal) must implement this

export interface ProviderCredentials {
  apiKey?: string
  accountNo?: string
  webhookSecret?: string
  baseUrl?: string
  [key: string]: any
}

export interface PaymentProvider {
  code: string
  name: string

  // Initiate a payment request
  initiatePayment(params: InitiatePaymentParams): Promise<InitiatePaymentResponse>

  /**
   * Send money out of the merchant account to a customer's mobile-money wallet
   * (a payout / withdrawal).
   *
   * Optional on the interface because it is a separate product line on the
   * provider side — a provider that can collect may not be enabled for
   * disbursement. `IMPLICITLY_PAYOUT_CAPABLE` in `./index` decides which codes
   * may be routed a payout, and callers must check it rather than calling this
   * blindly.
   */
  sendPayout?(params: SendPayoutParams): Promise<SendPayoutResponse>

  /**
   * Check a payout's status. The same `/transaction-status` lookup answers for
   * collections and disbursements, keyed by the reference we sent.
   */
  checkPayoutStatus?(reference: string, currency?: string, providerPayoutId?: string): Promise<PaymentStatusResponse>

  // Check payment status (optional, but some providers require it)
  checkPaymentStatus?(reference: string, currency?: string, providerPaymentId?: string): Promise<PaymentStatusResponse>

  /**
   * Validate an inbound webhook signature.
   *
   * @param payload        exact raw request body (never a re-serialized copy)
   * @param signature      signature header value
   * @param headers        all request headers, lower-cased keys
   * @param requestUrl     canonical public URL the webhook was delivered to
   * @param additionalUrls other acceptable base URLs (env-configured origins),
   *                       tried only after `requestUrl`
   */
  validateWebhookSignature(
    payload: string,
    signature: string,
    headers?: Record<string, string>,
    requestUrl?: string,
    additionalUrls?: string[]
  ): Promise<boolean>

  // Parse webhook payload into standard format
  parseWebhookPayload(payload: any): Promise<ParsedWebhook>
}

export interface InitiatePaymentParams {
  amount: number
  currency: string
  phoneNumber: string
  reference: string
  description?: string
  metadata?: Record<string, any>
  webhookUrl?: string
}

export interface InitiatePaymentResponse {
  success: boolean
  providerPaymentId?: string
  status: 'pending' | 'processing' | 'success' | 'failed'
  redirectUrl?: string
  metadata?: Record<string, any>
  failureReason?: string
}

export interface SendPayoutParams {
  /** Major units, currency-precision aware (UGX has no minor unit). */
  amount: number
  currency: string
  /** The destination mobile-money wallet, in local or international format. */
  phoneNumber: string
  reference: string
  description?: string
  metadata?: Record<string, any>
  /** Idempotency key forwarded to the provider when it supports one. */
  idempotencyKey?: string
}

export interface SendPayoutResponse {
  success: boolean
  providerPayoutId?: string
  /**
   * `processing` covers both "accepted, money moving" and "the answer was
   * ambiguous" — the caller distinguishes those with `ambiguous`, because only
   * the second must never be retried blindly.
   */
  status: 'pending' | 'processing' | 'success' | 'failed'
  /**
   * True when the provider may or may not have received the request (timeout,
   * connection reset, proxy refusal before the tunnel was established).
   * A payout is never a "no-op on error": the caller must reconcile, not retry.
   */
  ambiguous?: boolean
  metadata?: Record<string, any>
  failureReason?: string
}

export interface PaymentStatusResponse {
  success: boolean
  status: 'pending' | 'processing' | 'success' | 'failed' | 'expired' | 'cancelled'
  /** Gross amount the payer was billed. May include `charge`. */
  amount?: number
  /**
   * Provider collection fee added ON TOP of the requested amount (e.g. LivePay's
   * 3% Airtel charge). `amount - charge` is what the merchant actually receives
   * and is the only figure that may be compared to a PaymentIntent amount.
   */
  charge?: number
  currency?: string
  providerPaymentId?: string
  failureReason?: string
  httpStatus?: number
  raw?: Record<string, any>
}

export interface ParsedWebhook {
  reference: string
  providerPaymentId: string
  /**
   * `collection` when the provider says this was money coming in, `payout` when
   * it says money went out. Absent when the payload does not distinguish — the
   * gateway then resolves the reference against `payment_intents` first and
   * `payout_intents` second.
   */
  direction?: 'collection' | 'payout'
  status: 'pending' | 'processing' | 'success' | 'failed' | 'expired' | 'cancelled'
  /** Gross amount the payer was billed. May include `charge`. */
  amount?: number
  /** Provider fee included in `amount`; `amount - charge` is the merchant net. */
  charge?: number
  currency?: string
  metadata?: Record<string, any>
  failureReason?: string
}
