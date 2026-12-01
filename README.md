# Na'jiki Tech — Payment & Messaging Gateway

Unified payment and messaging gateway for SACCO, Church, and School platforms.
Partner applications create payment intents against this service, receive signed
webhooks when payments settle, and can dispatch SMS to their members.

- **Payments:** LivePay (mobile money collection) with per-tenant credentials
- **Messaging:** Africa's Talking SMS with a Redis-backed queue, retries, and delivery reports
- **Dashboard:** Next.js 15 admin console — revenue analytics, transactions, webhook logs, setup
- **Auth:** Supabase Auth (email + password), super-admin gated
- **Data:** PostgreSQL (Supabase) via Prisma

---

## Quick start

**Prerequisites:** Node.js ≥ 20.9, a PostgreSQL database (Supabase recommended), and a Redis instance (Upstash).

```bash
# 1. Install dependencies
npm install

# 2. Configure environment
cp .env.example .env      # then fill in the values

# 3. Create the database schema
npx prisma db push        # or: npx prisma migrate dev

# 4. (optional) Seed demo applications, providers and tenants
npm run db:seed

# 5. Run
npm run dev               # http://localhost:3000
```

Sign in at `/login` with a Supabase user whose email is listed in
`SUPER_ADMIN_EMAILS`. That account is auto-provisioned as `super_admin` on
first login; removal from the allowlist blocks subsequent admin requests even
if its database role remains. **There is no default** — if `SUPER_ADMIN_EMAILS`
is empty, nobody can access the dashboard. Tenant-collected payments require a
complete tenant provider credential set; only platform-fee payments use platform
credentials.

---

## Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Development server (build output goes to `.next-dev`) |
| `npm run build` | `prisma generate` + production build |
| `npm start` | Serve the production build |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run lint` | ESLint |
| `npm run db:push` | Push the Prisma schema to the database |
| `npm run db:migrate` | Create/apply a Prisma migration |
| `npm run db:check` | Verify Prisma <-> Supabase PostgreSQL and Supabase Auth connectivity |
| `npm run db:seed` | Seed demo data (`scripts/seed.ts` — never run in production) |
| `npm run db:harden` | Enable RLS + revoke anon/authenticated grants, then verify |
| `npm run ledger:backfill` | Dry-run: which settled collections have no ledger entry (add `--apply` to write) |
| `npm run cron:setup` | Register the QStash schedules for the background workers |
| `npm test` | Unit tests (Node's built-in runner) |
| `npm run verify` | `typecheck` + `lint` + `test` — what CI runs |

---

## Environment variables

See [`.env.example`](./.env.example) for the full annotated list.

Everything marked **required in production** is asserted at boot by
`src/lib/env.ts` (wired up through `src/instrumentation.ts`). A misconfigured
deployment fails immediately instead of failing later at runtime. In particular:

- `APP_ENCRYPTION_KEY` — 64 hex chars; encrypts per-tenant provider credentials (AES-256-GCM)
- `SUPER_ADMIN_EMAILS` — dashboard allowlist; no default
- `LIVEPAY_WEBHOOK_SECRET` — ≥16 chars; webhook verification fails closed without it
- `UPSTASH_REDIS_*` — the in-memory Redis fallback is refused in production
- `CRON_SECRET` — protects the background worker endpoints
- `NEXTAUTH_URL` — public origin; part of the LivePay webhook signature string
- `PAYOUT_LEDGER_MODE` — leave at `enforce`; `shadow` is a temporary migration
  window explained in [`.env.example`](./.env.example)

---

## API overview

### Partner APIs (API key auth — `Authorization: Bearer <app api key>`)

| Endpoint | Description |
| --- | --- |
| `POST /api/payments` | Create a payment intent (idempotent via `idempotencyKey`) |
| `GET /api/payments/:reference` | Payment status; scoped to the calling application |
| `POST /api/payouts` | Pay money out of a tenant wallet (idempotent via `idempotencyKey`) |
| `GET /api/payouts` | List the caller's withdrawals, newest first |
| `GET /api/payouts/:reference` | Withdrawal status; scoped to the calling application |
| `DELETE /api/payouts/:reference` | Cancel a withdrawal that has not reached the provider |
| `POST /api/messaging/send` | Queue an SMS for delivery |

### Webhooks (signature verified, no session)

| Endpoint | Description |
| --- | --- |
| `POST /api/webhooks/livepay` | LivePay payment status callback |
| `POST /api/webhooks/africastalking` | SMS delivery report (`X-Callback-Secret`) |

### Background workers (Bearer `CRON_SECRET`, scheduled via `vercel.json`)

| Endpoint | Description |
| --- | --- |
| `POST/GET /api/cron/notifications` | Retries undelivered partner webhooks with exponential backoff |
| `POST/GET /api/cron/sync-payments` | Polls the provider for stuck pending payments |
| `POST/GET /api/cron/alerts` | Operational alerting (stuck payments, exhausted webhooks, SMS backlog) |
| `POST/GET /api/qstash/sms-cron` | Drains the SMS queue |

### Unauthenticated endpoints

| Endpoint | Description |
| --- | --- |
| `GET /api/health` | Liveness probe — DB + Redis reachability. `?deep=1` also counts stuck payments. Returns 503 when a dependency is down. |

### Admin APIs (Supabase session + `super_admin`)

| Endpoint | Description |
| --- | --- |
| `GET /api/dashboard` | Revenue/analytics aggregates |
| `GET /api/dashboard/payouts` | Withdrawal totals, failure reasons, unbacked debits |
| `GET /api/setup`, `POST /api/setup` | Applications, providers, tenants, tenant credentials |
| `GET /api/messaging/dashboard` | SMS stats |
| `POST /api/messaging/quick-send` | Send an SMS from the dashboard (rate limited) |

All admin responses are sent with `Cache-Control: no-store`, and the dashboard
refreshes by polling `/api/dashboard` rather than subscribing to Supabase
Realtime from the browser — see the security notes below.

---

## Withdrawals (send money)

A withdrawal is the mirror image of a collection: a partner application asks the
gateway to pay a customer, the money leaves the tenant's wallet, LivePay sends
it, and the partner is told the outcome by webhook. It shares the collection
stack — same API keys, same tenant credentials, same provider webhook secret,
same retry worker, same dashboard — so operating one is the same as operating
the other.

```http
POST /api/payouts
Authorization: Bearer <app api key>
Content-Type: application/json

{
  "applicationCode": "sacco",
  "tenantCode": "kampala-branch",
  "amount": 20000,
  "phoneNumber": "256772123456",
  "currency": "UGX",
  "idempotencyKey": "refund-order-8841",
  "reasonCode": "savings_withdrawal",
  "externalEntityId": "member_42",
  "description": "Savings withdrawal for member 42"
}
```

`tenantCode` is mandatory: a withdrawal leaves someone's money, so the caller has
to say whose. The wallet credited by `POST /api/payments` for that tenant is the
wallet debited here.

The reference is generated by the gateway, not supplied by the caller — every
withdrawal reference carries an `OUT` segment (`SACCO-OUT-…`) so it can never be
mistaken for a collection. Use `idempotencyKey` for your own correlation: it is
scoped per application, and repeating it returns the original withdrawal.

**Responses.** A `200` with `ambiguous: false` means the debit is committed and
the money is moving. A `200` with `ambiguous: true` means the provider call timed
out after the request was sent — the debit is still held, and the outcome is
resolved by webhook or by the polling worker. **Never retry an ambiguous
withdrawal.** Reuse the same `idempotencyKey` if the caller must repeat the call;
a duplicate returns the original with `duplicate: true`.

| Status | Meaning |
| --- | --- |
| `200` | Accepted (check `ambiguous`), or `duplicate: true` for a repeated key |
| `400` | Validation failure — bad amount, phone, currency, or missing `tenantCode` |
| `401` | Missing or unknown API key |
| `409` | Insufficient balance, out of bounds, or a **spent idempotency key** |
| `422` | The provider refused it; the debit has already been reversed |
| `503` | No active provider, or the tenant has no provider credentials |

**Idempotency rules.** Replaying a key never sends money twice. What comes back
depends on where the original ended up:

| Original state | Response |
| --- | --- |
| `success` | `200`, `duplicate: true`, the original payout |
| `pending` / `processing` | `200`, `duplicate: true`, the original payout |
| `processing` + `ambiguous: true` | `409 PAYOUT_IDEMPOTENCY_AMBIGUOUS` — money may have moved; **poll, never resend** |
| `failed` | `409 PAYOUT_IDEMPOTENCY_SPENT` — the debit was reversed; retry with a **new** key |

Concurrency safety comes from ordering: the wallet is debited with a conditional
`UPDATE ... WHERE balanceMinor >= amount` *before* the provider is called, so two
simultaneous withdrawals cannot both spend the same shillings. Every movement is
a ledger row, keyed `${payoutId}:payout_out` and `${payoutId}:payout_reversal`,
which makes settlement and reversal idempotent under webhook replay.

**Settlement.** LivePay callbacks for payouts arrive on the same
`/api/webhooks/livepay` endpoint as collections and are routed by reference —
generated withdrawal references always contain an `OUT` segment
(`APP-OUT-…`), so they cannot collide with a collection. A callback whose
amount, currency or provider transaction id does not match the stored intent is
refused (`422`/`409`) and recorded as `disputed` for an operator instead of
settling. A late "success" for a withdrawal already marked failed is recorded as
`disputed` with reason `LATE_SUCCESS_AFTER_FAILED` rather than silently crediting
or debiting again.

---

## Backfilling the ledger

`ledger_entries` is the immutable record behind every wallet balance, and it
started empty. Payments that settled before the ledger existed therefore have a
balance with no history behind it — which the withdrawal path treats as
unbacked money.

`npm run ledger:backfill` replays those settlements, but **not every `success`
payment is tenant money**. SMS bundles and account activation resolve with
platform credentials, are stamped `credentialSource: "platform-fee"`, and are
deliberately excluded from the wallet credit in `completePayment`. They are
platform revenue.

A backfill that used "status = success" as its rule would have written
**UGX 38,000** of platform revenue into tenant wallets, and money in a wallet is
money a tenant can withdraw. So eligibility is not re-implemented in SQL; both
the script and the live handler go through the same rule in
`src/lib/ledger-backfill.ts`, which is covered by
`tests/ledger-backfill.test.ts` (including an assertion that the fee-type list
has not drifted from `constants.ts`).

- `npx tsx scripts/backfill-ledger.ts` — dry run; prints eligible entries,
  totals per tenant, and every platform-fee row it refuses with the reason
- `npx tsx scripts/backfill-ledger.ts --apply` — writes the entries

It is idempotent: it keys off the same `${paymentIntentId}:payment_in`
idempotency value a live settlement writes, so a second run finds nothing.
Running it after real traffic has started is safe for the same reason.

Applied on 2026-12-01 to the `smartskoolz` project: 7 entries / UGX 13,000 for
`kun-sac` (app `sacco`), producing a balance chain of
1000 → 3000 → 5000 → 7000 → 9000 → 11000 → 13000, each entry tied to a real
payment intent. Eleven platform-fee payments (UGX 38,000) were skipped. A
re-run afterwards found 0 eligible rows.

---

## Webhook verification

Outbound partner webhooks are signed so the receiving application can verify
authenticity and reject replays:

```
X-Najiki-Timestamp: <unix ms>
X-Najiki-Signature: t=<unix ms>,v=<hmac>
```

`v = HMAC-SHA256(application_api_key, "<timestamp>.<raw request body>")`.
Reject requests whose timestamp is more than 5 minutes old.

Inbound LivePay webhooks are verified with `LIVEPAY_WEBHOOK_SECRET`, including a
5-minute replay window, and delivery is idempotent — replayed deliveries are
detected via a SHA-256 `signatureHash` on `webhook_logs` and acknowledged
without reprocessing.

---

## Deployment

1. Set every **required in production** variable from `.env.example` in your
   hosting provider's environment settings. The app refuses to boot if any are
   missing (`src/lib/env.ts`).
2. Apply the schema with migrations — never `db push` in production:

   ```bash
   npx prisma migrate deploy     # see prisma/migrations/README.md for the baseline step
   ```

3. **Harden database exposure** (this one is not optional — see below):

   ```bash
   npm run db:harden              # enables RLS, revokes anon/authenticated, then verifies
   ```

4. Deploy.
5. Register the background workers. `vercel.json` ships two *daily* crons
   because Vercel's Hobby plan rejects sub-daily expressions outright (a
   deployment with `* * * * *` fails to build). Minute-level scheduling is done
   through QStash, which works on any plan and any host:

```bash
npm run cron:setup             # creates/replaces all four QStash schedules
```

---

## Connecting Supabase & Troubleshooting

### 1. Database Connection (`DATABASE_URL` and `DIRECT_URL`)
- **Port 6543 (Transaction Pooler):** Prisma requires `?pgbouncer=true` when connecting through PgBouncer / Supavisor in transaction mode (port 6543). Without it, Prisma prepared statements fail.
  ```bash
  DATABASE_URL="postgresql://postgres.[REF]:[PASS]@aws-0-[REGION].pooler.supabase.com:6543/postgres?pgbouncer=true"
  DIRECT_URL="postgresql://postgres.[REF]:[PASS]@aws-0-[REGION].pooler.supabase.com:5432/postgres"
  ```
- **Port 5432 (Session Mode / Direct):** Used for migrations (`DIRECT_URL`) and direct queries.

### 2. Dashboard Login & Supabase Auth (`NEXT_PUBLIC_SUPABASE_*`)
- **"Failed to fetch" on `/login`:** Occurs when:
  - `NEXT_PUBLIC_SUPABASE_URL` / `NEXT_PUBLIC_SUPABASE_ANON_KEY` are missing or set to placeholder values.
  - The Supabase project is **paused** (free tier projects pause after 7 days of inactivity — restore it via the Supabase dashboard).
  - Network policies or CORS prevent reaching the Supabase Auth endpoint.
- **Local Development:** Missing Supabase Auth now fails closed by default. For a private, disposable local instance only, set `ALLOW_INSECURE_DEV_AUTH=true` to explicitly enable a synthetic dev admin. Never use this with real data, provider secrets, or a publicly reachable `next dev` server.

### 3. Verify Connection Status
Run the built-in diagnostic tool to test both Prisma database connectivity and Supabase Auth:
```bash
npm run db:check
```

6. Set `NEXTAUTH_URL` to your public HTTPS origin — it must match the URL
   registered with LivePay or webhook signatures will not verify.
7. Point Africa's Talking's delivery-report callback at
   `https://<your-domain>/api/webhooks/africastalking?key=<AFRICASTALKING_CALLBACK_SECRET>`
   and set `AFRICASTALKING_CALLBACK_SECRET`. That secret is yours to invent —
   Africa's Talking does not issue one and does not sign delivery reports, so
   the query parameter is the only credential on the callback. Make it with
   `openssl rand -hex 32` and paste the same value in both places.
8. Optionally set `ALERT_WEBHOOK_URL` (Slack/Discord/generic JSON) so
   `/api/cron/alerts` can reach a human.

### Why step 3 matters

Prisma creates every table in the `public` schema, which is the schema Supabase
exposes through its Data API. The anon key that ships to the browser can read
any table in that schema **unless RLS is enabled and denies by default** — so
`applications.api_key` (every partner's API key) and all payment rows would be
world-readable. `npm run db:harden` fixes and then *proves* the fix by querying
the Data API with the anon key.

---

## Project structure

```
src/
  app/                 Next.js App Router (pages + API routes)
  components/          UI (shadcn/ui) and app components
  hooks/               Dashboard polling (no browser-side database access)
  lib/
    auth.ts            Session + super-admin guards
    env.ts             Boot-time environment assertions
    encryption.ts      AES-256-GCM for tenant credentials
    payments.ts        Payment lifecycle, webhook signing + delivery
    payouts.ts         Withdrawal lifecycle: debit, settlement, reversal, polling
    payout-policy.ts   Amount bounds, currency and destination validation
    payout-handler.ts  /api/payouts request handling
    backoff.ts         Retry/backoff policy (unit-tested)
    rate-limit.ts      Shared Upstash limiter
    redact.ts          Phone-number masking for logs and audit payloads
    sms-store.ts       SMS records (Postgres)
    safe-fetch.ts      SSRF-guarded outbound HTTP
    webhook-hash.ts    Inbound webhook idempotency hashing (unit-tested)
    redis.ts           Upstash client (in-memory fallback in dev only)
    providers/         Payment provider adapters (LivePay)
tests/                 Unit tests (node --test, no framework)
scripts/harden-database.ts       RLS + grant hardening and verification
scripts/setup-cron-schedules.ts  QStash schedule registration
.github/workflows/ci.yml         typecheck · lint · test · build
prisma/schema.prisma   Data model
apps/, packages/       Reserved for future modular-monolith extraction (see ARCHITECTURE.md)
.zscripts/             Sandbox tooling — NOT used for production deploys
```

---

## Security notes

- Dashboard auth fails **closed**: an error in the auth check denies the request.
- All outbound webhook requests go through `safe-fetch`, which blocks private,
  loopback, link-local and cloud-metadata addresses (SSRF protection).
- Provider credentials are encrypted at rest; the service-role Supabase client
  is marked `server-only` so it can never be bundled for the browser.
- Customer phone numbers are masked in stored webhook payloads and in logs, and
  are redacted from both payment and withdrawal records once the retention
  window (`PHONE_RETENTION_DAYS`, default 90) has passed. Amounts and references
  are kept — only the identity is removed.
- Inbound provider webhooks are rate limited, size capped, and **verified before
  anything is written** — a rejected delivery cannot create or suppress an audit
  row.
- Partner API keys are opaque `Authorization: Bearer` credentials; the
  idempotency key is scoped per application so one partner can never observe
  another's payment.
- The dashboard reads data through session-gated API routes only; no
  browser-side Supabase table access (which would require either RLS-off or a
  public Realtime policy).
- Every table in `public` has Row Level Security enabled, and the `anon` and
  `authenticated` roles hold **no** table privileges except a column-limited
  `SELECT` on `admin_profiles` (`id, tenant_id, created_at, updated_at` —
  `role` excluded, no write privileges). Both walls are in place deliberately:
  a grant without a policy reaches nothing, and a policy without a grant is
  never evaluated. Verified live: `SET LOCAL role anon` then
  `SELECT count(*) FROM admin_profiles` returns 0.
- `/api/debug/livepay-ping` can fire a **real** mobile-money collect request, so
  it is super-admin only, takes no credential from the query string, returns no
  stack traces, and requires an explicit `&send=true` — a plain GET only reads
  the provider balance and reports what it would do. Its guards are asserted in
  `tests/debug-route-guards.test.ts`.
