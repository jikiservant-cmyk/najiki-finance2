# Money paths — verification record

**Commit:** `050c0db` · **Date:** 2026-12-05 · **Question:** are the money paths sound, or is something broken?

**Answer: sound.** 196 money-path tests pass, and — the part that matters — **the suite was proven
able to fail**. Six deliberate mutations were introduced into the money code and every one that
touched a real guarantee was caught. All mutations were reverted; `git status` is clean.

---

## 1. Every money-path file passes in isolation

Run per-file, not just as part of the suite, so a file-level pass proves the assertions ran:

| File | Tests | Result |
|---|---:|---|
| `money.test.ts` | 31 | pass |
| `money-integrity.test.ts` | 10 | pass |
| `payout-integrity.test.ts` | 20 | pass |
| `payout-route.test.ts` | 29 | pass |
| `payout-loss-paths.test.ts` | 14 | pass |
| `payout-webhook.test.ts` | 9 | pass |
| `payout-policy.test.ts` | 16 | pass |
| `payout-rejections.test.ts` | 6 | pass |
| `payout-livepay.test.ts` | 11 | pass |
| `platform-withdraw-behaviour.test.ts` | 12 | pass |
| `platform-withdraw.test.ts` | 12 | pass |
| `ledger-backfill.test.ts` | 13 | pass |
| `deposit-resilience.test.ts` | 13 | pass |
| **Total** | **196** | **196 pass, 0 fail** |

Full suite: **639 pass, 0 fail.**

---

## 2. Mutations — the suite was made to fail

A green suite proves nothing on its own. Each mutation below was applied, the tests run, then the
file restored and byte-compared against the backup.

| # | Mutation | Where | Caught by | Tests failed |
|---|---|---|---|---|
| 1 | **Overdraft guard removed** — deleted `{ gte: amountMinor }` so a wallet can go negative | `payouts.ts:147` | `payout-integrity` | 1 |
| 2 | **Idempotency disabled** — `existing = null`, so a replayed key sends twice | `payout-handler.ts:163` | `payout-route` | 1 |
| 3 | **Refund neutered** — reversal writes `increment: 0` | `payouts.ts:288` | 4 files | **9** |
| 4 | **Failure-after-success guard removed** — a late failure callback can reverse a settled payout | `payouts.ts:528` | `payout-loss-paths` | 2 |
| 5 | **Provider error treated as failure** — dropped the `success !== true` check | `payment-security.ts:14` | `security-regressions` | 1 |
| 6 | **Atomicity broken** — ledger write throws after the balance already moved | `payouts.ts:201` | `payout-integrity` | 8+ |

Exact test names that fired:

```
#1  payout: two concurrent withdrawals for the full balance — exactly one succeeds
#2  route: the same idempotency key returns the SAME payout and never sends twice
#3  payout: a provider rejection reverses the debit and marks the payout failed
    payout: settling the same failure twice credits the reversal only once
    route: a provider rejection refunds the debit and returns 422 with debitReversed
    cancel: cancelling twice credits the money back only once          (+5 more)
#4  loss: a failure callback for an already-SUCCEEDED payout does not refund the wallet
    loss: repeating that failure callback does not pile up duplicate disputes
#5  only an explicitly successful provider response can settle a payment
#6  payout: the debit is written before the provider is called, with a payout entry
```

A **control mutation** (an inert comment added to the same function) produced 20/20 pass, confirming
the suite fails on the defect and not on the act of editing.

---

## 3. Live HTTP probe

| Request | Result | Correct? |
|---|---|---|
| `POST /api/payments`, no auth | `401` missing authorization | ✅ |
| `POST /api/payments/intent`, no auth | `401` | ✅ |
| `POST /api/payouts`, no auth | `401` | ✅ |
| `POST /api/payouts/intent`, no auth | `401` | ✅ |
| Malformed JSON | `400 Invalid JSON body` | ✅ |
| 200 KB body | `413 Payload too large` | ✅ |
| Valid body, missing required fields | `400` + field-level details | ✅ |

### A finding, and its honest scope

`POST /api/payouts` with a **bad-but-well-formed body** returns **500**, not 401:

```
TypeError: db.application.findFirst is not a function
    at findApplicationByApiKey (src/lib/application-auth.ts:109)
```

Root cause: `@prisma/client` is **not generated** in this sandbox (`prisma generate` cannot reach
`binaries.prisma.sh`), so `db` is a stub that rejects every call. Confirmed directly — instantiating
`PrismaClient` throws *"did not initialize yet"*.

**This is environmental, not a money-path defect.** It is also a useful negative result: because no
DB call can succeed here, **no live money path can execute in this environment at all**. Live HTTP
testing proves the auth and validation layers and nothing more.

Two real notes worth keeping:

- Validation runs **before** authentication (`payment-intent-handler.ts:156` before `:158`), so a bad
  key with an invalid body gets a `400` describing schema fields. That is not a meaningful leak —
  the schema is public in every SDK and no tenant data is touched — but it does mean the layers are
  ordered "cheap validation, then auth" rather than "auth, then everything".
- The 500 leaks nothing: the response body is the generic `Internal server error`.

---

## 4. What is proven vs. not proven

**Proven (executed):**
- Wallet debits are atomic and cannot overdraw under concurrency.
- A repeated idempotency key never sends money twice.
- Refunds fire exactly once, across provider rejection, transport failure, cancel and poll paths.
- A late failure callback cannot claw back a settled payout.
- A provider error is never mistaken for a payment failure.
- Unauthenticated access to all four money endpoints is refused.
- Oversized and malformed bodies are rejected before they reach money logic.

**Not proven here, and why:**
- **Real end-to-end movement of money against Postgres.** Blocked by the missing Prisma engine in
  this sandbox. The tests exercise the real handlers, real schemas and real ledger arithmetic through
  a fake DB — everything except the database engine itself.
- **The deployed environment.** Provider credentials, LivePay connectivity and Supabase are outside
  this sandbox.
- `payout-policy`, `payout-livepay` and `payout-rejections` pass but were not mutation-tested;
  the six targeted above cover the paths where a defect costs money rather than correctness.

To close the gap, the same suite should be run where `prisma generate` succeeds — that is the one
remaining step between "the logic is proven" and "the system is proven".
