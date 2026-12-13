import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

/**
 * The withdraw button on the finance page is the ONLY place in the product
 * where a payout may run on the platform's own provider account.
 *
 * That is a load-bearing claim: if it stops being true, tenant money starts
 * moving through the platform account, or a dashboard click starts draining a
 * tenant's wallet. It is too important to rest on a comment, so these
 * assertions read the actual source and fail if the wiring drifts.
 *
 * They are read-only: no database, no network.
 */

const REPO = path.resolve(import.meta.dirname, '..')
const read = (relative: string) => fs.readFileSync(path.join(REPO, relative), 'utf8')

const WITHDRAW_ROUTE = 'src/app/api/dashboard/finance/withdraw/route.ts'
const PARTNER_HANDLER = 'src/lib/payout-handler.ts'
const PAYOUTS = 'src/lib/payouts.ts'

// ── The platform route touches the platform, and only the platform ─────────

test('the withdraw route authenticates as super-admin, not as a partner', () => {
  const route = read(WITHDRAW_ROUTE)
  assert.match(route, /await requireSuperAdmin\(\)/, 'a platform withdrawal must require a super-admin session')
  assert.equal(
    /requirePartner|apiKey\s*===|verifyPartnerApiKey/.test(route),
    false,
    'the platform route must never authenticate with a partner API key'
  )
})

test('the withdraw route reads credentials from platform env, never from a tenant', () => {
  const route = read(WITHDRAW_ROUTE)

  assert.match(route, /process\.env\.LIVEPAY_API_KEY/, 'must read the platform API key')
  assert.match(route, /process\.env\.LIVEPAY_ACCOUNT_NO/, 'must read the platform account number')

  // The tenant resolver is the one function that can hand back a tenant's
  // credentials. It must not be reachable from this route.
  assert.equal(
    /resolveTenantOrPlatformCredentials/.test(route),
    false,
    'the platform route must not resolve tenant credentials'
  )
  assert.equal(
    /\btenantId\s*:/.test(route.replace(/tenantId:\s*null/g, '')),
    false,
    'the payout row this route creates must carry tenantId: null'
  )
  assert.match(route, /tenantId:\s*null/, 'platform payouts have no tenant')
})

test('a platform withdrawal cannot debit a tenant wallet', () => {
  const route = read(WITHDRAW_ROUTE)

  // `debitWalletForPayout` requires a tenantId and moves wallet_accounts. If
  // this route could reach it, a dashboard click could empty a tenant's
  // balance. It must not even be imported.
  assert.equal(
    /debitWalletForPayout/.test(route),
    false,
    'the platform route must never debit a wallet — its float is the provider balance'
  )
})

test('the withdraw route refuses to send when the platform account is unconfigured', () => {
  const route = read(WITHDRAW_ROUTE)

  // Fail closed, with a code the UI can explain, rather than silently falling
  // back to anything.
  assert.match(route, /PLATFORM_CREDENTIALS_MISSING/)
  assert.match(route, /A platform withdrawal always pays from the platform account/)
})

test('the withdraw route checks the live provider balance before sending', () => {
  const route = read(WITHDRAW_ROUTE)

  // A ledger cannot know about provider fees or a top-up made in the LivePay
  // dashboard, so the pre-flight check must be the provider's own balance.
  const balanceCheck = route.indexOf('checkBalance')
  const send = route.indexOf('processPayout(')
  assert.ok(balanceCheck > -1, 'must call checkBalance')
  assert.ok(send > -1, 'must call processPayout')
  assert.ok(balanceCheck < send, 'the balance must be read BEFORE the money is sent')

  assert.match(route, /PLATFORM_BALANCE_UNAVAILABLE/, 'an unreadable balance must refuse the withdrawal')
  assert.match(route, /PLATFORM_INSUFFICIENT_BALANCE/, 'a short float must refuse the withdrawal')
})

// ── …and the partner path cannot reach the platform account ───────────────

test('a tenant payout is refused if the credentials are not the tenant own', () => {
  const payouts = read(PAYOUTS)

  // This is the mirror of the rule above: the tenant route must never pay a
  // tenant out of the platform account. `source` is what distinguishes them.
  assert.match(payouts, /resolved\.source === 'tenant'/, 'must check the credential source')
  assert.match(payouts, /TENANT_CREDENTIALS_NOT_OWNED/, 'and refuse with an explicit error')
  assert.match(payouts, /refusing to pay out of the platform account/)
})

test('the tenant guard keys off tenantId, which a platform payout never has', () => {
  const payouts = read(PAYOUTS)

  // The guard is `if (payout.tenantId && payout.providerId)`. `providerId` is
  // non-nullable in the schema, so this collapses to "if there is a tenant".
  // A platform payout sets tenantId: null and therefore falls through to the
  // platform env credentials — the intended behaviour, and the reason the two
  // paths cannot collide.
  const schema = read('prisma/schema.prisma')
  const model = /model PayoutIntent \{[\s\S]*?\n\}/.exec(schema)
  assert.ok(model, 'PayoutIntent model must exist')
  assert.match(model[0], /providerId\s+String\s+@map/, 'providerId must be required for the guard to hold')
  assert.match(model[0], /tenantId\s+String\?\s+@map/, 'tenantId must be nullable — that is what marks a platform payout')
})

test('the partner handler debits a wallet; the platform route does not', () => {
  const handler = read(PARTNER_HANDLER)

  // Exactly one caller may move tenant money, and it is the partner handler.
  // Only call sites count. `lib/payouts.ts` is where the function is *defined*,
  // so it necessarily contains the name; what matters is who invokes it.
  const callers = fs
    .readdirSync(path.join(REPO, 'src'), { recursive: true })
    .map(String)
    .filter((file) => file.endsWith('.ts') || file.endsWith('.tsx'))
    .filter((file) => {
      const source = read(path.join('src', file))
      return source.includes('debitWalletForPayout(') && !source.includes('export async function debitWalletForPayout(')
    })
    .map((file) => file.replace(/\\/g, '/'))
    .sort()

  assert.deepEqual(
    callers,
    ['lib/payout-handler.ts'],
    'only the partner payout handler may debit a wallet'
  )
  assert.match(handler, /tenantId:\s*tenant\.id/, 'and it must debit the authenticated tenant')
})

// ── The page can only reach the platform route ────────────────────────────

test('the finance page posts its withdrawal to the platform route', () => {
  const page = read('src/app/finance/page.tsx')

  assert.match(
    page,
    /fetch\(\s*['"]\/api\/dashboard\/finance\/withdraw['"]/,
    'the withdraw form must post to the platform withdraw route'
  )
  assert.equal(
    /fetch\(\s*['"]\/api\/payouts['"]/.test(page),
    false,
    'the finance page must never call the partner payout route'
  )
})

test('the page states whose money is being moved, next to the button', () => {
  const page = read('src/app/finance/page.tsx')

  // The heading and the explanatory line are the operator's only warning that
  // this is platform money, not a tenant's. If either is softened the button
  // becomes ambiguous, which is how the wrong account gets drained.
  assert.match(page, /Withdraw from the platform account/, 'the heading must name the platform account')
  assert.match(page, /Sends money out of the platform&apos;s own/, 'must say the money is the platform\'s own')
  assert.match(
    page,
    /never touches a tenant&apos;s account or wallet/,
    'must say explicitly that no tenant balance is involved'
  )

  // And the amount field must be labelled with the STORED currency, so an
  // operator viewing USD cannot misread the unit of the amount they type.
  assert.match(page, /amount \(\{currency\}\)/, 'the amount field must show the stored currency')
})

test('the withdraw result surfaces ambiguity instead of implying success', () => {
  const page = read('src/app/finance/page.tsx')

  // `ambiguous` means the money may already have left and the provider's answer
  // was unclear. An operator must not be shown a plain success in that case.
  assert.match(page, /ambiguous/, 'the page must handle the ambiguous answer')
  assert.match(
    page,
    /result\.ambiguous|ambiguous\b/,
    'ambiguity must reach the operator'
  )
})

// ── A tenant payout is never verified against the platform account ────────

test('the poll path refuses to reconcile a tenant payout on platform credentials', () => {
  const payouts = read(PAYOUTS)

  // `processPayout` guards this on the send path. The reconcile path used to
  // resolve credentials and use them without checking whose they were, so a
  // tenant payout missing from Setup would be polled on the platform account —
  // and a same-reference hit there would confirm a payout the platform never
  // sent, settling it against the platform's float.
  assert.match(
    payouts,
    /source !== 'tenant'\s*\)?\s*\{\s*$/m,
    'the poll path must reject a non-tenant credential source'
  )
  assert.match(payouts, /RECONCILE_CREDENTIALS_NOT_OWNED/, 'and name the refusal for the logs')

  // Every resolution site must be followed by an ownership check, close to the
  // call. A bare file-wide count of `source === 'tenant'` was too weak a proxy:
  // unrelated code that inspects a source string inflates the count and hides a
  // missing guard, so each resolution is checked by looking at the code that
  // follows it.
  const resolutionOffsets: number[] = []
  const resolutionPattern = /resolveTenantOrPlatformCredentials\(/g
  let match: RegExpExecArray | null
  while ((match = resolutionPattern.exec(payouts)) !== null) resolutionOffsets.push(match.index)

  assert.ok(resolutionOffsets.length > 0, 'the poll path must resolve credentials somewhere')
  for (const offset of resolutionOffsets) {
    const nearby = payouts.slice(offset, offset + 1200)
    assert.match(
      nearby,
      /source\s*(===|!==)\s*'tenant'/,
      `every credential resolution needs an ownership check nearby (none within 1200 chars of offset ${offset})`
    )
  }
})
