/**
 * Backfill the wallet ledger from payments that settled before it existed.
 *
 * THE PROBLEM
 * -----------
 * `ledger_entries` started empty. Eighteen payment intents had already reached
 * `success` before the ledger began writing a `payment_in` entry per collection,
 * so those wallets have no recorded history. That makes every tenant look
 * "unbacked" to the withdrawal path (`PAYOUT_LEDGER_MODE=enforce` refuses a
 * tenant whose wallet has never collected), and it leaves `balance_minor` with
 * nothing behind it.
 *
 * THE TRAP THIS SCRIPT EXISTS TO AVOID
 * ------------------------------------
 * Not every `success` payment is tenant money. Eleven of the eighteen were
 * ACCOUNT_ACTIVATION and BUY_SMS purchases; their metadata carries
 * `credentialSource: "platform-fee"`, the handler resolved them with platform
 * credentials, and they were deliberately excluded from the wallet credit in
 * `completePayment` (`isPlatformPayment`). They are PLATFORM revenue.
 *
 * A backfill that simply summed `success` payments would have credited tenants
 * with UGX 38,000 of money the platform earned and still holds. The tenant could
 * then have withdrawn it — real money leaving the platform account on the
 * strength of a bookkeeping mistake. So the eligibility rule below mirrors the
 * one in `completePayment` exactly: tenant attached, and the payment type is not
 * in `PLATFORM_FEE_TYPES`.
 *
 * WHAT IT DOES
 * ------------
 *   1. finds `success` intents with no `${paymentIntentId}:payment_in` entry
 *   2. excludes platform-fee types (the same list the live code uses)
 *   3. writes one `credit` / `payment_in` entry per intent, with a truthful
 *      running `balance_after_minor` in settlement order
 *   4. sets each affected wallet's balance to the sum of those entries
 *
 * It is idempotent: step 1 keys off the same idempotency key a live settlement
 * would have written, so running it twice (or running it after a real settlement
 * lands) writes nothing the second time.
 *
 * USAGE
 *   npx tsx scripts/backfill-ledger.ts                 # report only (default)
 *   npx tsx scripts/backfill-ledger.ts --apply         # write it
 *   npx tsx scripts/backfill-ledger.ts --apply --json  # machine-readable
 *
 * Platform-fee payments are always skipped, with no override flag: the whole
 * point is that they are not tenant money. The rule itself lives in
 * `src/lib/ledger-backfill.ts` and is unit-tested, so the script and the tests
 * cannot drift apart.
 */

import { PrismaClient } from '@prisma/client'
import { decideBackfill } from '../src/lib/ledger-backfill'
import { toMinorUnits } from '../src/lib/money'

const prisma = new PrismaClient()

const args = new Set(process.argv.slice(2))
const APPLY = args.has('--apply')
const JSON_OUT = args.has('--json')

const toMinor = (amount: unknown, currency: string) => toMinorUnits(amount as never, currency)

interface Candidate {
  paymentIntentId: string
  reference: string
  tenantId: string
  tenantCode: string
  appCode: string
  currency: string
  amountMinor: bigint
  settledAt: Date
  paymentTypeCode: string | null
}

/**
 * Net of a wallet's ledger: credits minus debits, in minor units.
 *
 * Only `amount_minor` is summed; `balance_after_minor` is a snapshot written at
 * insert time and is deliberately not used to derive a balance.
 */
async function ledgerNetMinor(tx: { ledgerEntry: PrismaClient['ledgerEntry'] }, walletId: string): Promise<bigint> {
  const rows = await tx.ledgerEntry.groupBy({
    by: ['direction'],
    where: { walletId },
    _sum: { amountMinor: true },
  })

  let net = 0n
  for (const row of rows) {
    const sum = row._sum.amountMinor ?? 0n
    const direction = String(row.direction ?? '').toLowerCase()
    if (direction === 'credit') net += sum
    else if (direction === 'debit') net -= sum
    else throw new Error(`Unknown ledger direction "${row.direction}" on wallet ${walletId}`)
  }
  return net
}

async function main() {
  const intents = await prisma.paymentIntent.findMany({
    where: { status: 'success', tenantId: { not: null } },
    select: {
      id: true,
      reference: true,
      tenantId: true,
      status: true,
      amount: true,
      currency: true,
      completedAt: true,
      createdAt: true,
      metadata: true,
      tenant: { select: { code: true } },
      application: { select: { code: true } },
      paymentType: { select: { code: true } },
    },
    orderBy: { createdAt: 'asc' },
  })

  const existing = new Set(
    (
      await prisma.ledgerEntry.findMany({
        where: { entryType: 'payment_in' },
        select: { idempotencyKey: true },
      })
    ).map((row) => row.idempotencyKey)
  )

  const excluded: Array<{ reference: string; amountMinor: bigint; reason: string }> = []
  const candidates: Candidate[] = []

  for (const intent of intents) {
    const decision = decideBackfill({
      status: intent.status,
      tenantId: intent.tenantId,
      paymentTypeCode: intent.paymentType?.code ?? null,
      metadata: intent.metadata,
      alreadyCredited: existing.has(`${intent.id}:payment_in`),
    })

    if (decision.action === 'skip') {
      // `already-credited` is the idempotency case, not a rejection: it means a
      // previous run (or a live settlement) already wrote this entry.
      if (decision.reason !== 'already-credited') {
        excluded.push({
          reference: intent.reference,
          amountMinor: toMinor(intent.amount, intent.currency),
          reason:
            decision.reason === 'platform-fee-type'
              ? `payment type ${String(intent.paymentType?.code ?? '').toUpperCase()}`
              : decision.reason === 'platform-fee-metadata'
                ? 'metadata credentialSource=platform-fee'
                : decision.reason,
        })
      }
      continue
    }

    candidates.push({
      paymentIntentId: intent.id,
      reference: intent.reference,
      tenantId: String(intent.tenantId),
      tenantCode: intent.tenant?.code ?? '(unknown)',
      appCode: String(intent.application?.code ?? '').toLowerCase(),
      currency: intent.currency,
      amountMinor: toMinor(intent.amount, intent.currency),
      settledAt: (intent.completedAt ?? intent.createdAt) as Date,
      paymentTypeCode: intent.paymentType?.code ?? null,
    })
  }

  const totalMinor = candidates.reduce((sum, row) => sum + row.amountMinor, 0n)
  const excludedMinor = excluded.reduce((sum, row) => sum + row.amountMinor, 0n)

  const byTenant = new Map<string, { tenantCode: string; appCode: string; currency: string; count: number; totalMinor: bigint }>()
  for (const row of candidates) {
    const key = `${row.tenantId}|${row.appCode}|${row.currency}`
    const bucket = byTenant.get(key) ?? {
      tenantCode: row.tenantCode,
      appCode: row.appCode,
      currency: row.currency,
      count: 0,
      totalMinor: 0n,
    }
    bucket.count += 1
    bucket.totalMinor += row.amountMinor
    byTenant.set(key, bucket)
  }

  const report = {
    mode: APPLY ? 'apply' : 'dry-run',
    eligibleEntries: candidates.length,
    eligibleTotalMinor: totalMinor.toString(),
    excludedPlatformFeeEntries: excluded.length,
    excludedPlatformFeeTotalMinor: excludedMinor.toString(),
    tenants: [...byTenant.values()].map((bucket) => ({
      ...bucket,
      totalMinor: bucket.totalMinor.toString(),
    })),
    excluded: excluded.map((row) => ({ ...row, amountMinor: row.amountMinor.toString() })),
  }

  if (!APPLY) {
    if (JSON_OUT) console.log(JSON.stringify(report, null, 2))
    else {
      console.log(`Mode: dry run (pass --apply to write)\n`)
      console.log(`Eligible collection entries : ${report.eligibleEntries}`)
      console.log(`Eligible total (minor units): ${report.eligibleTotalMinor}`)
      console.log(`Excluded platform-fee rows  : ${report.excludedPlatformFeeEntries} (${report.excludedPlatformFeeTotalMinor} minor)`)
      for (const tenant of report.tenants) {
        console.log(`  ${tenant.tenantCode} / ${tenant.appCode} / ${tenant.currency}: ${tenant.count} entries, ${tenant.totalMinor} minor`)
      }
      if (report.excluded.length > 0) {
        console.log(`\nExcluded (never written to a tenant wallet):`)
        for (const row of report.excluded) console.log(`  ${row.reference}: ${row.amountMinor} — ${row.reason}`)
      }
    }
    await prisma.$disconnect()
    return
  }

  if (candidates.length === 0) {
    console.log('Nothing to backfill — every settled collection already has a ledger entry.')
    await prisma.$disconnect()
    return
  }

  await prisma.$transaction(
    async (tx) => {
      // Order per wallet so `balance_after_minor` is a real running balance.
      const ordered = [...candidates].sort((a, b) => a.settledAt.getTime() - b.settledAt.getTime())
      const running = new Map<string, bigint>()

      for (const row of ordered) {
        const key = `${row.tenantId}|${row.appCode}|${row.currency}`

        const wallet = await tx.walletAccount.upsert({
          where: {
            tenantId_appCode_currency: {
              tenantId: row.tenantId,
              appCode: row.appCode,
              currency: row.currency,
            },
          },
          update: {},
          create: {
            tenantId: row.tenantId,
            appCode: row.appCode,
            currency: row.currency,
            balanceMinor: 0n,
            version: 0,
          },
        })

        // Continue from the wallet's real ledger, not from zero. A wallet may
        // already hold entries (a partial earlier run, or live settlements that
        // landed after the scan above), and restarting the running total at 0
        // would write a balance chain that contradicts the money actually there.
        let baseline = running.get(key)
        if (baseline === undefined) {
          baseline = await ledgerNetMinor(tx, wallet.id)
        }

        const balanceAfterMinor = baseline + row.amountMinor
        running.set(key, balanceAfterMinor)

        await tx.ledgerEntry.create({
          data: {
            walletId: wallet.id,
            paymentIntentId: row.paymentIntentId,
            direction: 'credit',
            amountMinor: row.amountMinor,
            currency: row.currency,
            entryType: 'payment_in',
            idempotencyKey: `${row.paymentIntentId}:payment_in`,
            balanceAfterMinor,
            createdAt: row.settledAt,
          },
        })
      }

      // The wallet balance is the ledger's net, never a separately accumulated
      // figure: recomputing it from the entries that now exist makes the two
      // halves provably agree instead of trusting this script's arithmetic.
      for (const key of running.keys()) {
        const [tenantId, appCode, currency] = key.split('|')
        const wallet = await tx.walletAccount.findUniqueOrThrow({
          where: { tenantId_appCode_currency: { tenantId, appCode, currency } },
          select: { id: true },
        })
        await tx.walletAccount.update({
          where: { id: wallet.id },
          data: { balanceMinor: await ledgerNetMinor(tx, wallet.id), version: { increment: 1 } },
        })
      }
    },
    { timeout: 120_000 }
  )

  if (JSON_OUT) console.log(JSON.stringify(report, null, 2))
  else {
    console.log(`Backfilled ${candidates.length} collection entries (${totalMinor} minor units).`)
    for (const tenant of report.tenants) {
      console.log(`  ${tenant.tenantCode} / ${tenant.appCode} / ${tenant.currency}: ${tenant.count} entries, ${tenant.totalMinor} minor`)
    }
    console.log(`\nSkipped ${excluded.length} platform-fee payments (${excludedMinor} minor) — that is platform revenue, not tenant money.`)
  }

  await prisma.$disconnect()
}

main().catch(async (error) => {
  console.error('Backfill failed:', error)
  await prisma.$disconnect()
  process.exit(1)
})
