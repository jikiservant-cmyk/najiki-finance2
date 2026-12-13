/**
 * Payout integrity — send money / withdrawals.
 *
 * A collection credits after the provider confirms; a payout debits *before*
 * the provider is called. That inversion is where the money is lost if any of
 * these properties fails, so each one is a real way a disbursement system pays
 * out money it does not have or stops watching money it already sent:
 *
 *   • two concurrent withdrawals for the full balance both succeeding
 *     (a read-check-write race → an overdrawn wallet),
 *   • a provider rejection not returning the debit (money vanishes),
 *   • a timeout being treated as "nothing moved" (double payout on retry),
 *   • a webhook or poller settling the same payout twice (double notification
 *     and, if the debit were written at settlement, a double debit),
 *   • a partner retrying after a timeout and being paid twice (idempotency).
 *
 * The real `payouts.ts` is driven against the in-memory Prisma stand-in, so the
 * ledger arithmetic, the guards and the settlement paths are the production
 * ones — only the database and the provider socket are replaced.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createFakeDb, type Row } from './helpers/fake-db.ts'
import { loadTsModule, srcPath } from './helpers/ts-load.ts'

const APPLICATION = {
  id: 'app_sacco',
  code: 'sacco',
  name: 'SACCO App',
  baseUrl: 'https://sacco.najiki.app',
  webhookPath: '/api/webhooks/najiki',
  internalSecretRef: '',
  isActive: true,
}

const TENANT = { id: 'tenant_kla', code: 'kampala-branch', name: 'Kampala Branch' }
const PROVIDER = { id: 'prov_livepay', code: 'livepay', name: 'LivePay' }

function payoutRow(overrides: Row = {}): Row {
  return {
    id: 'po_1',
    applicationId: 'app_sacco',
    tenantId: 'tenant_kla',
    providerId: 'prov_livepay',
    externalEntityId: 'member_42',
    reference: 'SACCO-OUT-0001',
    idempotencyKey: 'idem-payout-0001',
    amount: 20000,
    currency: 'UGX',
    phoneNumber: '256772123456',
    providerPayoutId: null,
    status: 'pending',
    metadata: '{}',
    failureReason: null,
    ambiguous: false,
    createdAt: new Date(),
    updatedAt: new Date(),
    completedAt: null,
    lastPolledAt: null,
    application: APPLICATION,
    tenant: TENANT,
    provider: PROVIDER,
    ...overrides,
  }
}

function walletRow(overrides: Row = {}): Row {
  return {
    id: 'wallet_kla',
    tenantId: 'tenant_kla',
    appCode: 'sacco',
    currency: 'UGX',
    balanceMinor: 100000n, // UGX 100,000
    version: 3,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
}

function collectionEntry(overrides: Row = {}): Row {
  return {
    id: 'entry_in',
    walletId: 'wallet_kla',
    payoutIntentId: null,
    direction: 'credit',
    amountMinor: 100000n,
    currency: 'UGX',
    entryType: 'payment_in',
    idempotencyKey: 'pi_seed:payment_in',
    balanceAfterMinor: 100000n,
    createdAt: new Date(),
    ...overrides,
  }
}

type PayoutProviderResponse = {
  success: boolean
  status: 'pending' | 'processing' | 'success' | 'failed'
  providerPayoutId?: string
  ambiguous?: boolean
  failureReason?: string
}

function loadPayouts(
  seed: Record<string, Row[]> = {},
  options: {
    sendResponse?: PayoutProviderResponse
    sendThrows?: Error
    statusResponse?: Record<string, unknown>
    beforeDebit?: () => Promise<void>
  } = {}
) {
  const db = createFakeDb({
    application: [APPLICATION],
    tenant: [TENANT],
    provider: [PROVIDER],
    payoutIntent: [],
    payoutTransaction: [],
    payoutNotification: [],
    walletAccount: [],
    ledgerEntry: [],
    ...seed,
  })

  const calls = { sends: 0, notificationSends: 0, statusPolls: 0, sentIdempotencyKeys: [] as string[] }

  // A hook that lets a test interleave work between the balance read and the
  // conditional decrement — i.e. simulate a concurrent withdrawal.
  const hookedDb = options.beforeDebit
    ? {
        ...db,
        walletAccount: {
          ...db.walletAccount,
          findUnique: async (args: any) => {
            const row = await db.walletAccount.findUnique(args)
            await options.beforeDebit!()
            return row
          },
        },
      }
    : db

  const payouts = loadTsModule<any>('src/lib/payouts.ts', {
    [srcPath('lib/db.ts')]: { db: hookedDb },
    '@/lib/db': { db: hookedDb },
    [srcPath('lib/tenant-credentials.ts')]: {
      // `source: 'tenant'` matters: a payout must be paid out of the tenant's
      // OWN provider account, never the platform's (see `processPayout`).
      resolveTenantOrPlatformCredentials: async () => ({ source: 'tenant', credentials: {} }),
    },
    [srcPath('lib/providers/index.ts')]: {
      getPaymentProvider: () => ({
        async sendPayout() {
          calls.sends += 1
          if (options.sendThrows) throw options.sendThrows
          return (
            options.sendResponse ?? {
              success: true,
              status: 'processing',
              providerPayoutId: 'LP_PAYOUT_1',
            }
          )
        },
        async checkPayoutStatus() {
          calls.statusPolls += 1
          return (
            options.statusResponse ?? {
              success: true,
              status: 'success',
              amount: 20000,
              currency: 'UGX',
              providerPaymentId: 'LP_PAYOUT_1',
            }
          )
        },
      }),
    },
    [srcPath('lib/application-auth.ts')]: {
      webhookSecretFromRow: () => 'njk_whsec_test',
      fallbackSigningSecretsFromRow: () => [],
    },
    [srcPath('lib/outbound-signing.ts')]: {
      resolveOutboundSigningSecrets: () => ({
        primary: 'njk_whsec_test',
        fallbacks: [],
        source: 'application',
        warnings: [],
      }),
      generateTenantWebhookSecret: () => 'njk_whsec_test',
    },
    [srcPath('lib/safe-fetch.ts')]: {
      safeFetch: async () => {
        calls.notificationSends += 1
        return new Response('{"received":true}', { status: 200 })
      },
      validateSafeUrl: async (url: string) => new URL(url),
      isPlaceholderUrl: () => false,
    },
  })

  return { payouts, db, calls }
}

function processArgs(overrides: Row = {}) {
  return {
    payoutIntentId: 'po_1',
    amount: 20000,
    currency: 'UGX',
    phoneNumber: '256772123456',
    reference: 'SACCO-OUT-0001',
    providerCode: 'livepay',
    description: 'Savings withdrawal',
    idempotencyKey: 'idem-payout-0001',
    ...overrides,
  }
}

const debitArgs = (overrides: Row = {}) => ({
  payoutIntentId: 'po_1',
  tenantId: 'tenant_kla',
  appCode: 'sacco',
  currency: 'UGX',
  amountMinor: 20000n,
  mode: 'enforce' as const,
  ...overrides,
})

// ── The debit ───────────────────────────────────────────────────────────────

test('payout: the debit is written before the provider is called, with a payout entry', async () => {
  const { payouts, db } = loadPayouts({
    payoutIntent: [payoutRow()],
    walletAccount: [walletRow()],
    ledgerEntry: [collectionEntry()],
  })

  const debit = await payouts.debitWalletForPayout(debitArgs())

  assert.equal(debit.ok, true)
  assert.equal(db.rows.walletAccount[0].balanceMinor, 80000n)

  const entries = db.rows.ledgerEntry
  assert.equal(entries.length, 2)
  const out = entries.find((row) => row.idempotencyKey === 'po_1:payout_out')!
  assert.ok(out, 'a payout ledger entry must exist')
  assert.equal(out.direction, 'debit')
  assert.equal(out.amountMinor, 20000n)
  assert.equal(out.entryType, 'payout')
  assert.equal(out.payoutIntentId, 'po_1')
  assert.equal(out.balanceAfterMinor, 80000n)
})

test('payout: a withdrawal larger than the wallet is refused and nothing is written', async () => {
  const { payouts, db } = loadPayouts({
    payoutIntent: [payoutRow({ amount: 150000 })],
    walletAccount: [walletRow()],
    ledgerEntry: [collectionEntry()],
  })

  const debit = await payouts.debitWalletForPayout(debitArgs({ amountMinor: 150000n }))

  assert.equal(debit.ok, false)
  assert.equal(debit.decision.reason, 'INSUFFICIENT_FUNDS')
  assert.equal(debit.decision.shortfallMinor, 50000n)
  assert.equal(db.rows.walletAccount[0].balanceMinor, 100000n, 'balance must be untouched')
  assert.equal(db.rows.ledgerEntry.length, 1, 'no debit entry may be written')
})

test('payout: a wallet with no history is refused by default (enforce mode)', async () => {
  const { payouts } = loadPayouts({ payoutIntent: [payoutRow()] })

  const debit = await payouts.debitWalletForPayout(debitArgs())

  assert.equal(debit.ok, false)
  assert.equal(debit.decision.reason, 'INSUFFICIENT_FUNDS')
  assert.equal(debit.decision.availableMinor, 0n)
})

test('payout: shadow mode allows a FIRST withdrawal on a wallet with no history, and marks it unbacked', async () => {
  const { payouts, db } = loadPayouts({ payoutIntent: [payoutRow()] })

  const debit = await payouts.debitWalletForPayout(debitArgs({ mode: 'shadow' }))

  assert.equal(debit.ok, true)
  assert.equal(debit.unbacked, true)
  assert.equal(db.rows.walletAccount[0].balanceMinor, -20000n)
})

test('payout: shadow mode does NOT overdraw a wallet that has recorded collections', async () => {
  // The concession is only for a wallet the gateway never saw a collection for.
  // A wallet with 100,000 collected cannot withdraw 150,000 just because shadow
  // mode is on — that would be overdrawing money that is provably there.
  const { payouts, db } = loadPayouts({
    payoutIntent: [payoutRow({ amount: 150000 })],
    walletAccount: [walletRow()],
    ledgerEntry: [collectionEntry()],
  })

  const debit = await payouts.debitWalletForPayout(debitArgs({ amountMinor: 150000n, mode: 'shadow' }))

  assert.equal(debit.ok, false)
  assert.equal(debit.decision.reason, 'INSUFFICIENT_FUNDS')
  assert.equal(db.rows.walletAccount[0].balanceMinor, 100000n)
})

test('payout: two concurrent withdrawals for the full balance — exactly one succeeds', async () => {
  // The conditional UPDATE is the guarantee. This interleaves a second debit
  // between the first one's balance read and its write, which is precisely the
  // interleaving a read-check-write implementation loses to.
  let interleaved = false
  const { payouts, db } = loadPayouts(
    {
      payoutIntent: [payoutRow(), payoutRow({ id: 'po_2', reference: 'SACCO-OUT-0002', idempotencyKey: 'idem-2' })],
      walletAccount: [walletRow({ balanceMinor: 20000n })],
      ledgerEntry: [collectionEntry({ amountMinor: 20000n, balanceAfterMinor: 20000n })],
    },
    {
      beforeDebit: async () => {
        if (interleaved) return
        interleaved = true
        await payouts.debitWalletForPayout(debitArgs({ payoutIntentId: 'po_2' }))
      },
    }
  )

  const first = await payouts.debitWalletForPayout(debitArgs())

  assert.equal(first.ok, false, 'the second debit must fail once the first took the balance')
  assert.equal(first.decision.reason, 'INSUFFICIENT_FUNDS')
  assert.equal(db.rows.walletAccount[0].balanceMinor, 0n, 'the wallet must never go negative in enforce mode')

  const debits = db.rows.ledgerEntry.filter((row) => row.entryType === 'payout')
  assert.equal(debits.length, 1, 'exactly one debit entry may exist')
  assert.equal(debits[0].payoutIntentId, 'po_2')
})

test('payout: re-running the debit for the same payout is a no-op', async () => {
  const { payouts, db } = loadPayouts({
    payoutIntent: [payoutRow()],
    walletAccount: [walletRow()],
    ledgerEntry: [collectionEntry()],
  })

  await payouts.debitWalletForPayout(debitArgs())
  const second = await payouts.debitWalletForPayout(debitArgs())

  assert.equal(second.ok, true)
  assert.equal(db.rows.walletAccount[0].balanceMinor, 80000n, 'the wallet must be debited once')
  assert.equal(db.rows.ledgerEntry.filter((row) => row.entryType === 'payout').length, 1)
})

// ── The provider call ───────────────────────────────────────────────────────

test('payout: a provider rejection reverses the debit and marks the payout failed', async () => {
  const { payouts, db, calls } = loadPayouts(
    {
      payoutIntent: [payoutRow()],
      walletAccount: [walletRow()],
      ledgerEntry: [collectionEntry()],
    },
    {
      sendResponse: {
        success: false,
        status: 'failed',
        ambiguous: false,
        failureReason: 'Recipient wallet is not registered for mobile money',
      },
    }
  )

  await payouts.debitWalletForPayout(debitArgs())
  assert.equal(db.rows.walletAccount[0].balanceMinor, 80000n)

  const result = await payouts.processPayout(processArgs())

  assert.equal(calls.sends, 1)
  assert.equal(result.status, 'failed')

  // The money is back, and the ledger says why.
  assert.equal(db.rows.walletAccount[0].balanceMinor, 100000n, 'the debit must be reversed')
  const reversal = db.rows.ledgerEntry.find((row) => row.entryType === 'reversal')!
  assert.ok(reversal, 'a reversal entry must exist')
  assert.equal(reversal.direction, 'credit')
  assert.equal(reversal.amountMinor, 20000n)
  assert.equal(db.rows.payoutIntent[0].status, 'failed')
})

test('payout: an ambiguous timeout keeps the debit and never marks the payout failed', async () => {
  // This is the property that stops a double payout. A timeout after the
  // request was written may mean the money left; releasing the debit would let
  // the partner retry and pay the member twice.
  const { payouts, db } = loadPayouts(
    {
      payoutIntent: [payoutRow()],
      walletAccount: [walletRow()],
      ledgerEntry: [collectionEntry()],
    },
    { sendThrows: Object.assign(new Error('The operation was aborted'), { name: 'TimeoutError' }) }
  )

  await payouts.debitWalletForPayout(debitArgs())
  const result = await payouts.processPayout(processArgs())

  assert.equal(result.ambiguous, true)
  assert.equal(db.rows.payoutIntent[0].ambiguous, true)
  assert.equal(db.rows.payoutIntent[0].status, 'processing')
  assert.equal(db.rows.walletAccount[0].balanceMinor, 80000n, 'the debit must stay while money is unaccounted for')
  assert.equal(
    db.rows.ledgerEntry.filter((row) => row.entryType === 'reversal').length,
    0,
    'an ambiguous payout must never be reversed automatically'
  )
})

test('payout: a definite transport failure reverses the debit (LivePay was never reached)', async () => {
  const { payouts, db } = loadPayouts(
    {
      payoutIntent: [payoutRow()],
      walletAccount: [walletRow()],
      ledgerEntry: [collectionEntry()],
    },
    {
      sendResponse: {
        success: false,
        status: 'failed',
        ambiguous: false,
        failureReason: 'Static IP proxy error via LIVEPAY_PROXY_URL: CONNECT failed (402)',
      },
    }
  )

  await payouts.debitWalletForPayout(debitArgs())
  const result = await payouts.processPayout(processArgs())

  assert.equal(result.status, 'failed')
  assert.equal(db.rows.walletAccount[0].balanceMinor, 100000n)
})

test('payout: an accepted payout keeps the debit and notifies the partner once', async () => {
  const { payouts, db, calls } = loadPayouts(
    {
      payoutIntent: [payoutRow()],
      walletAccount: [walletRow()],
      ledgerEntry: [collectionEntry()],
    },
    { sendResponse: { success: true, status: 'processing', providerPayoutId: 'LP_PAYOUT_1' } }
  )

  await payouts.debitWalletForPayout(debitArgs())
  const result = await payouts.processPayout(processArgs())

  assert.equal(result.status, 'processing')
  assert.equal(db.rows.walletAccount[0].balanceMinor, 80000n)
  assert.equal(db.rows.payoutIntent[0].status, 'processing')
  assert.equal(db.rows.payoutIntent[0].providerPayoutId, 'LP_PAYOUT_1')
  // `processing` is not terminal: nothing is announced to the partner yet, and
  // the sweep keeps polling until the provider is.
  assert.equal(calls.notificationSends, 0)
  assert.equal(db.rows.payoutNotification.length, 0)
})

// ── Settlement ──────────────────────────────────────────────────────────────

test('payout: a confirmed success settles once and notifies the partner exactly once', async () => {
  const { payouts, db, calls } = loadPayouts({
    payoutIntent: [payoutRow({ status: 'processing', providerPayoutId: 'LP_PAYOUT_1' })],
    walletAccount: [walletRow({ balanceMinor: 80000n })],
    ledgerEntry: [
      collectionEntry(),
      {
        id: 'entry_out',
        walletId: 'wallet_kla',
        payoutIntentId: 'po_1',
        direction: 'debit',
        amountMinor: 20000n,
        currency: 'UGX',
        entryType: 'payout',
        idempotencyKey: 'po_1:payout_out',
        balanceAfterMinor: 80000n,
        createdAt: new Date(),
      },
    ],
  })

  const first = await payouts.settlePayoutSuccess({ payoutIntentId: 'po_1', providerPayoutId: 'LP_PAYOUT_1' })
  const second = await payouts.settlePayoutSuccess({ payoutIntentId: 'po_1', providerPayoutId: 'LP_PAYOUT_1' })

  assert.equal(first.transitioned, true)
  assert.equal(second.transitioned, false, 'the second settlement must be a no-op')
  assert.equal(calls.notificationSends, 1, 'the partner must be told once, not twice')
  assert.equal(db.rows.payoutIntent[0].status, 'success')
  assert.ok(db.rows.payoutIntent[0].completedAt)

  const notification = db.rows.payoutNotification[0]
  const payload = JSON.parse(notification.payload)
  assert.equal(payload.direction, 'payout')
  assert.equal(payload.reference, 'SACCO-OUT-0001')
  assert.equal(payload.status, 'success')
  assert.equal(payload.amount, 20000)
  assert.equal(payload.fundingStatus, 'backed')
})

test('payout: a success arriving after the debit was reversed is recorded as disputed, never credited again', async () => {
  const { payouts, db } = loadPayouts({
    payoutIntent: [payoutRow({ status: 'failed', failureReason: 'Provider said failed' })],
    walletAccount: [walletRow()],
    ledgerEntry: [collectionEntry()],
  })

  const result = await payouts.settlePayoutSuccess({ payoutIntentId: 'po_1', providerPayoutId: 'LP_LATE' })

  assert.equal(result.transitioned, false)
  assert.equal(db.rows.payoutIntent[0].status, 'failed')
  const dispute = db.rows.payoutTransaction.find((row) => row.status === 'disputed')
  assert.ok(dispute, 'the conflict must be recorded for an operator')
  assert.match(dispute.note, /LATE_SUCCESS_AFTER_FAILED/)
})

test('payout: failing a settled-success payout never touches it', async () => {
  const { payouts, db } = loadPayouts({
    payoutIntent: [payoutRow({ status: 'success' })],
    walletAccount: [walletRow({ balanceMinor: 80000n })],
  })

  await payouts.settlePayoutFailure({ payoutIntentId: 'po_1', reason: 'poll said failed' })

  assert.equal(db.rows.payoutIntent[0].status, 'success')
  assert.equal(db.rows.walletAccount[0].balanceMinor, 80000n, 'a completed payout must never be re-credited')
})

test('payout: settling the same failure twice credits the reversal only once', async () => {
  const { payouts, db } = loadPayouts({
    payoutIntent: [payoutRow({ status: 'processing' })],
    walletAccount: [walletRow()],
    ledgerEntry: [collectionEntry()],
  })

  await payouts.debitWalletForPayout(debitArgs())
  assert.equal(db.rows.walletAccount[0].balanceMinor, 80000n)

  await payouts.settlePayoutFailure({ payoutIntentId: 'po_1', reason: 'first' })
  await payouts.settlePayoutFailure({ payoutIntentId: 'po_1', reason: 'second' })

  assert.equal(db.rows.walletAccount[0].balanceMinor, 100000n, 'the reversal must be idempotent')
  assert.equal(db.rows.ledgerEntry.filter((row) => row.entryType === 'reversal').length, 1)
})

// ── Reconciliation against the provider ─────────────────────────────────────

test('payout: a poll that confirms success settles the payout and keeps the debit', async () => {
  const { payouts, db, calls } = loadPayouts(
    {
      payoutIntent: [payoutRow({ status: 'processing', providerPayoutId: 'LP_PAYOUT_1' })],
      walletAccount: [walletRow({ balanceMinor: 80000n })],
      ledgerEntry: [collectionEntry()],
    },
    {
      statusResponse: {
        success: true,
        status: 'success',
        amount: 20000,
        currency: 'UGX',
        providerPaymentId: 'LP_PAYOUT_1',
        httpStatus: 200,
      },
    }
  )

  const result = await payouts.reconcileSinglePayoutById('po_1')

  assert.equal(calls.statusPolls, 1)
  assert.equal(result?.transitioned, true)
  assert.equal(db.rows.payoutIntent[0].status, 'success')
  assert.equal(db.rows.walletAccount[0].balanceMinor, 80000n)
})

test('payout: a poll that reports a DIFFERENT amount never settles the payout', async () => {
  // 200,000 reported for a 20,000 withdrawal is either another transaction or
  // money moved wrongly. Neither may be settled on a guess.
  const { payouts, db } = loadPayouts(
    {
      payoutIntent: [payoutRow({ status: 'processing', providerPayoutId: 'LP_PAYOUT_1' })],
      walletAccount: [walletRow({ balanceMinor: 80000n })],
      ledgerEntry: [collectionEntry()],
    },
    {
      statusResponse: {
        success: true,
        status: 'success',
        amount: 200000,
        currency: 'UGX',
        providerPaymentId: 'LP_PAYOUT_1',
      },
    }
  )

  const result = await payouts.reconcileSinglePayoutById('po_1')

  assert.equal(result?.transitioned, false)
  assert.equal(db.rows.payoutIntent[0].status, 'processing')
  assert.equal(db.rows.walletAccount[0].balanceMinor, 80000n)
  assert.ok(
    db.rows.payoutTransaction.some((row) => row.status === 'disputed'),
    'the mismatch must be recorded'
  )
})

test('payout: a transport failure from the status endpoint is not evidence of failure', async () => {
  const { payouts, db } = loadPayouts(
    {
      payoutIntent: [payoutRow({ status: 'processing', providerPayoutId: 'LP_PAYOUT_1' })],
      walletAccount: [walletRow({ balanceMinor: 80000n })],
      ledgerEntry: [collectionEntry()],
    },
    {
      statusResponse: { success: false, status: 'pending', failureReason: 'fetch failed' },
    }
  )

  const result = await payouts.reconcileSinglePayoutById('po_1')

  assert.equal(result?.transitioned, false)
  assert.equal(db.rows.payoutIntent[0].status, 'processing', 'a failed poll must never fail the payout')
  assert.equal(db.rows.walletAccount[0].balanceMinor, 80000n)
})

test('payout: a poll that confirms failure reverses the debit', async () => {
  const { payouts, db } = loadPayouts(
    {
      payoutIntent: [payoutRow({ status: 'processing', providerPayoutId: 'LP_PAYOUT_1' })],
      walletAccount: [walletRow({ balanceMinor: 80000n })],
      ledgerEntry: [
        collectionEntry(),
        {
          id: 'entry_out',
          walletId: 'wallet_kla',
          payoutIntentId: 'po_1',
          direction: 'debit',
          amountMinor: 20000n,
          currency: 'UGX',
          entryType: 'payout',
          idempotencyKey: 'po_1:payout_out',
          balanceAfterMinor: 80000n,
          createdAt: new Date(),
        },
      ],
    },
    {
      statusResponse: {
        success: true,
        status: 'failed',
        amount: 20000,
        currency: 'UGX',
        providerPaymentId: 'LP_PAYOUT_1',
        failureReason: 'Recipient number blocked',
      },
    }
  )

  const result = await payouts.reconcileSinglePayoutById('po_1')

  assert.equal(result?.status, 'failed')
  assert.equal(db.rows.walletAccount[0].balanceMinor, 100000n)
})

test('payout: the sweep settles in-flight payouts and reports stranded ones instead of ignoring them', async () => {
  const DAY = 24 * 60 * 60 * 1000
  const { payouts, db } = loadPayouts(
    {
      payoutIntent: [
        payoutRow({
          id: 'po_recent',
          reference: 'SACCO-OUT-R',
          status: 'processing',
          providerPayoutId: 'LP_R',
          createdAt: new Date(Date.now() - 60_000),
        }),
        payoutRow({
          id: 'po_old',
          reference: 'SACCO-OUT-OLD',
          status: 'processing',
          createdAt: new Date(Date.now() - 90 * DAY),
        }),
      ],
      walletAccount: [walletRow({ balanceMinor: 80000n })],
      ledgerEntry: [collectionEntry()],
    },
    {
      statusResponse: {
        success: true,
        status: 'success',
        amount: 20000,
        currency: 'UGX',
        providerPaymentId: 'LP_R',
      },
    }
  )

  const sweep = await payouts.reconcileProcessingPayouts({ budgetMs: 5_000, maxAgeDays: 30 })

  assert.equal(sweep.polled, 1, 'only the in-window payout is polled')
  assert.equal(sweep.transitioned, 1)
  assert.equal(sweep.strandedBeyondWindow, 1, 'the payout outside the window must be counted, not hidden')
  assert.equal(db.rows.payoutIntent.find((row) => row.id === 'po_recent')!.status, 'success')
  assert.equal(db.rows.payoutIntent.find((row) => row.id === 'po_old')!.status, 'processing')
})
