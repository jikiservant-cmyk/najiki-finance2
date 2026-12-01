/**
 * Currency display conversion — and the boundary that makes it safe.
 *
 * The fear is specific and reasonable: add a dollar figure to a finance page,
 * and one careless import later a payout is being computed from a display rate.
 * A rate is an opinion; a balance is a fact. Mixing them revalues what a tenant
 * is owed, which is the same shape as the 100x minor-unit bug that once credited
 * every UGX wallet with a hundred times the money collected.
 *
 * So this file tests two things:
 *
 *   1. the arithmetic behaves, refuses to invent numbers, and never yields 0
 *      for an unknown rate (0 reads as "the money is gone");
 *   2. **nothing on the money path imports the module** — asserted by reading
 *      the source of every file that can debit, credit or move funds.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { loadTsModule } from './helpers/ts-load.ts'

const {
  parseDisplayRate,
  convertAmount,
  buildRateLookup,
  lookupRate,
  resolveDisplayRates,
  convertSeries,
  roundRate,
} = loadTsModule('src/lib/forex-display.ts')

const USD_UGX = {
  from: 'USD',
  to: 'UGX',
  rate: 3700,
  asOf: '2026-12-01',
  source: 'env:FOREX_RATES',
}
const UGX_USD = {
  from: 'UGX',
  to: 'USD',
  rate: 0.00027,
  asOf: '2026-12-01',
  source: 'env:FOREX_RATES',
}

// ── The boundary ───────────────────────────────────────────────────────────

const REPO = path.resolve(import.meta.dirname, '..')

/** Files that can move, debit, credit or price money. None of these may import us. */
const MONEY_PATH_FILES = [
  'src/lib/payouts.ts',
  'src/lib/payout-handler.ts',
  'src/lib/payments.ts',
  'src/lib/payment-intent-handler.ts',
  'src/lib/payout-policy.ts',
  'src/lib/money.ts',
  'src/lib/ledger-backfill.ts',
  'src/app/api/payouts/route.ts',
  'src/app/api/payments/route.ts',
  'src/app/api/dashboard/finance/withdraw/route.ts',
]

test('the money path cannot import the display-rate module', () => {
  for (const relative of MONEY_PATH_FILES) {
    const source = fs.readFileSync(path.join(REPO, relative), 'utf8')
    assert.equal(
      source.includes('forex-display'),
      false,
      `${relative} imports forex-display — a display rate must never reach a money computation`
    )
  }
})

test('the display module imports nothing at all', () => {
  // No `db`, no `money.ts`, no Prisma. If this file ever grows an import, the
  // isolation claim above stops being true by construction.
  const source = fs.readFileSync(path.join(REPO, 'src/lib/forex-display.ts'), 'utf8')
  const imports = source.match(/^\s*import\s.+$/gm) ?? []
  assert.deepEqual(imports, [], 'forex-display.ts must stay dependency-free')
})

// ── Arithmetic ─────────────────────────────────────────────────────────────

test('same currency is the identity and needs no rate configured', () => {
  // The current page is single-currency; it must keep working with FOREX_RATES unset.
  assert.equal(convertAmount(13000, 'UGX', 'UGX', null), 13000)
  assert.equal(convertAmount(0, 'USD', 'USD', null), 0)
})

test('a declared rate converts in the declared direction', () => {
  assert.equal(convertAmount(3700, 'USD', 'UGX', USD_UGX), 13_690_000)
  const usd = convertAmount(37000, 'UGX', 'USD', UGX_USD)
  assert.ok(Math.abs(usd - 9.99) < 1e-9, `37000 UGX at 0.00027 should be ~9.99 USD, got ${usd}`)
})

test('a rate is never inferred in the other direction', () => {
  // Having UGX->USD must NOT silently produce USD->UGX. A reciprocal hides the
  // fact that buy and sell sides differ, and inventing one is inventing money.
  assert.equal(convertAmount(1, 'USD', 'UGX', UGX_USD), null)
  assert.equal(convertAmount(1, 'UGX', 'USD', USD_UGX), null)
})

test('an unknown pair yields null, never 0 and never the input', () => {
  // A rendered 0 reads as "the money is gone"; the input would be a silent lie.
  assert.equal(convertAmount(5000, 'UGX', 'USD', null), null)
  assert.equal(convertAmount(5000, 'UGX', 'KES', UGX_USD), null)
  assert.equal(convertAmount(5000, 'UGX', 'USD', { ...UGX_USD, rate: 0 }), null)
  assert.equal(convertAmount(5000, 'UGX', 'USD', { ...UGX_USD, rate: -1 }), null)
  assert.equal(convertAmount(5000, 'UGX', 'USD', { ...UGX_USD, rate: NaN }), null)
})

test('a non-finite amount does not become a finite one', () => {
  assert.equal(convertAmount(NaN, 'UGX', 'USD', UGX_USD), null)
  assert.equal(convertAmount(Infinity, 'UGX', 'USD', UGX_USD), null)
})

test('currency codes are matched case-insensitively', () => {
  assert.equal(convertAmount(1000, 'ugx', 'usd', UGX_USD), 1000 * 0.00027)
})

// ── Rate parsing ───────────────────────────────────────────────────────────

test('operators can type a rate the ways humans actually type numbers', () => {
  assert.equal(parseDisplayRate('3700'), 3700)
  assert.equal(parseDisplayRate('3700.5'), 3700.5)
  assert.equal(parseDisplayRate(' 3,700 '), 3700)
  assert.equal(parseDisplayRate('0.00027'), 0.00027)
})

test('a malformed rate is rejected rather than half-read', () => {
  for (const bad of ['', '   ', 'abc', '3,7,00', '3700 UGX', '1e5', '-3700', '0', null, undefined, 'NaN']) {
    assert.equal(parseDisplayRate(bad), null, `${String(bad)} must not parse to a rate`)
  }
})

test('an absurd rate is refused so the chart cannot show nonsense', () => {
  assert.equal(parseDisplayRate('0.0000000001'), null) // below MIN_SANE_RATE
  assert.equal(parseDisplayRate('999999999999'), null) // above MAX_SANE_RATE
})

test('rates are rounded so the UI never shows 3700.0000000001', () => {
  assert.equal(roundRate(3700.0000000001), 3700)
  assert.equal(roundRate(0.0002700000004), 0.00027)
})

// ── Env parsing ────────────────────────────────────────────────────────────

test('a well-formed env string produces usable rates', () => {
  const result = resolveDisplayRates('UGX>USD=0.00027,USD>UGX=3700', '2026-12-01')
  assert.equal(result.rates.length, 2)
  assert.deepEqual(result.availableTargets, ['UGX', 'USD'])
  assert.deepEqual(result.warnings, [])
  assert.equal(result.rates[0].asOf, '2026-12-01')
})

test('an undated rate is refused, because an unlabelled rate is a silent assumption', () => {
  const result = resolveDisplayRates('UGX>USD=0.00027', null)
  assert.equal(result.rates.length, 0)
  assert.equal(result.warnings.length, 1)
})

test('unset rates are not an error — the page simply stays single-currency', () => {
  const result = resolveDisplayRates(undefined, undefined)
  assert.deepEqual(result.rates, [])
  assert.deepEqual(result.warnings, [])
})

test('malformed entries are reported, and the good ones still load', () => {
  const result = resolveDisplayRates('UGX>USD=0.00027,nonsense,UGX>UGX=1,USD>KES=abc', '2026-12-01')
  assert.equal(result.rates.length, 1, 'only the valid rate survives')
  assert.equal(result.warnings.length, 3, 'each rejected entry is reported, not swallowed')
})

// ── Series conversion ──────────────────────────────────────────────────────

const series = [
  { date: '2026-11-28', inflow: 1000, outflow: 0, net: 1000, cumulativeNet: 1000 },
  { date: '2026-11-29', inflow: 10500, outflow: 0, net: 10500, cumulativeNet: 11500 },
]

test('a series converts on the requested fields and keeps the originals', () => {
  const result = convertSeries(series, ['inflow', 'outflow', 'net', 'cumulativeNet'], 'UGX', 'USD', UGX_USD)
  assert.ok(result)
  assert.equal(result.rate.from, 'UGX')
  assert.ok(Math.abs(result.points[1].inflow - 10500 * 0.00027) < 1e-9)
  // Non-converted fields survive, so the UI can show either currency.
  assert.equal(result.points[1].date, '2026-11-29')
})

test('a series that cannot be converted returns null rather than a row of zeros', () => {
  assert.equal(convertSeries(series, ['inflow'], 'UGX', 'USD', null), null)
  assert.equal(convertSeries(series, ['inflow'], 'UGX', 'KES', UGX_USD), null)
})

test('a same-currency series passes through untouched', () => {
  const result = convertSeries(series, ['inflow'], 'UGX', 'UGX', null)
  assert.ok(result)
  assert.equal(result.points[0].inflow, 1000)
  assert.equal(result.rate, null, 'no rate is reported when none was needed')
})

// ── The lookup ─────────────────────────────────────────────────────────────

test('the lookup resolves only declared directions', () => {
  const lookup = buildRateLookup([UGX_USD])
  assert.ok(lookupRate(lookup, 'UGX', 'USD'))
  assert.equal(lookupRate(lookup, 'USD', 'UGX'), null)
  assert.equal(lookupRate(lookup, 'ugx', 'usd').rate, 0.00027)
})

test('a same-currency "rate" is not storable, because the identity already exists', () => {
  const lookup = buildRateLookup([{ ...UGX_USD, to: 'UGX' }])
  assert.equal(lookup.size, 0)
})

// ── The page boundary ──────────────────────────────────────────────────────
//
// The unit tests above prove the arithmetic. This proves the *wiring*: the
// finance page converts numbers for its charts and cards, and does not convert
// the one thing that becomes a real movement of money.

test('the withdraw form posts the stored currency, never the display currency', () => {
  const page = fs.readFileSync(path.join(REPO, 'src/app/finance/page.tsx'), 'utf8')

  // The POST body must reference `currency` (what the server reported) and must
  // not reference the display-only state. If this ever becomes `shownCurrency`,
  // typing "10" while viewing USD would send a withdrawal of 10 UGX — or worse,
  // an amount converted at a rate the operator picked off a chart.
  const body = /body:\s*JSON\.stringify\(\{([^}]*)\}\)/.exec(page)
  assert.ok(body, 'withdraw POST body must exist')
  assert.match(body[1], /\bcurrency\b/, 'the POST must send a currency')
  assert.equal(
    /shownCurrency/.test(body[1]),
    false,
    'the withdraw POST must never use shownCurrency — that is a display-only value'
  )

  // And the amount input is labelled with the stored currency, so what the
  // operator types is unambiguous.
  assert.match(page, /amount \(\{currency\}\)/, 'the amount field must be labelled with the stored currency')
})

test('every display conversion is gated on an active rate', () => {
  const page = fs.readFileSync(path.join(REPO, 'src/app/finance/page.tsx'), 'utf8')

  // `show()` returns the input untouched when no rate applies, and `displaySeries`
  // returns the original array by reference. Pin both, because "convert with a
  // null rate" silently multiplying by undefined is how a chart shows NaN.
  assert.match(page, /if \(!activeRate\) return value/, 'show() must pass through without a rate')
  assert.match(page, /if \(!activeRate\) return series/, 'displaySeries must pass through without a rate')
})
