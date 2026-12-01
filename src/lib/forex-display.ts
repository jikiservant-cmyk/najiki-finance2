/**
 * Currency display conversion — for charts and labels ONLY.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * THE RULE, STATED FIRST BECAUSE EVERYTHING HERE DEPENDS ON IT
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * This module converts amounts for DISPLAY. It must never be used to:
 *
 *   • decide a payout amount            (that is `src/lib/payouts.ts`)
 *   • write a `ledger_entries` row      (entries are in the stored currency)
 *   • change `wallet_accounts.balance_minor`
 *   • alter what a provider is asked to send
 *
 * The reason is not fussiness. A wallet holds a real balance in one currency.
 * If a display rate could reach the money path, then a rate update would silently
 * revalue what a tenant is owed — the same class of mistake as the 100x
 * minor-unit bug that once credited every UGX wallet with a hundred times the
 * money collected. So the boundary is enforced by construction:
 *
 *   • this file imports nothing. No `db`, no `money.ts`, no Prisma types.
 *   • nothing in `payouts.ts`, `payments.ts` or any route imports it. The only
 *     caller is the finance dashboard, whose output is a chart.
 *   • the currencies it converts *from* are the ones already stored; it never
 *     tells the database what currency to store.
 *
 * A payout is still requested, debited and sent in the wallet's own currency,
 * down to the minor unit. The dollar figure on the chart is an annotation on
 * top of that, not an input to it.
 *
 * ── Why a rate, and where it comes from ────────────────────────────────────
 *
 * The rate is supplied by the caller (operator-configured env, see
 * `resolveDisplayRates`). It is deliberately NOT fetched from a live forex API:
 *
 *   • a network call inside a finance read adds a failure mode to a page that
 *     must still render the ledger when the internet is down;
 *   • a live rate that moves would make a historical chart shift under the
 *     operator's feet — the same 90 days of UGX data would draw a different
 *     line each refresh, which is worse than useless for spotting a trend;
 *   • a stale-but-declared rate is honest and labelled; a silent live one is not.
 *
 * Every conversion therefore carries the rate and its "as of" stamp so the UI
 * can say exactly what it assumed.
 */

/** A rate that converts FROM `from` INTO `to`. */
export interface DisplayRate {
  from: string
  to: string
  /** How many `to` units one `from` unit is worth. 1 USD = 3,700 UGX ⇒ 3700. */
  rate: number
  /** ISO date the rate is declared to be good for (`YYYY-MM-DD`). */
  asOf: string
  /** Where it came from, for the UI label. e.g. `env:FOREX_RATE_UGX_USD`. */
  source: string
}

export const RATE_DECIMALS = 6
export const MIN_SANE_RATE = 1e-9
export const MAX_SANE_RATE = 1e9

/**
 * Parse one rate out of an environment string.
 *
 * Accepts the ways an operator actually types a number: `3700`, `3700.5`,
 * `3,700`, ` 3700 `. Returns `null` for anything else — never a partial number
 * and never 0, because a 0 rate would render every amount as zero and a
 * malformed rate must not look like "the money is gone".
 */
export function parseDisplayRate(raw: string | null | undefined): number | null {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return null

  // Thousands separators are tolerated, but only in the shape a human writes
  // them: groups of exactly three after the first digit group. A blanket
  // `replace(/,/g, '')` would turn the typo `3,7,00` into `3700` and silently
  // invent a rate out of a mis-typed number, which is precisely the kind of
  // plausible-looking wrong value this module exists to avoid.
  const text = /^\d{1,3}(,\d{3})+(\.\d+)?$/.test(trimmed)
    ? trimmed.replace(/,/g, '')
    : trimmed

  // Plain decimal only: no exponents, no currency symbols, no trailing junk.
  if (!/^\d+(\.\d+)?$/.test(text)) return null

  const value = Number(text)
  if (!Number.isFinite(value) || value <= 0) return null
  if (value < MIN_SANE_RATE || value > MAX_SANE_RATE) return null
  return value
}

/** Round to a fixed number of decimals so the UI never shows 3700.0000000001. */
export function roundRate(value: number): number {
  const factor = 10 ** RATE_DECIMALS
  return Math.round(value * factor) / factor
}

/**
 * Convert an amount between two currencies using a single declared rate.
 *
 * Returns `null` when the conversion is not defined — same currency needs no
 * conversion, and a missing/invalid rate must produce an absent number rather
 * than a fabricated one.
 */
export function convertAmount(
  amount: number,
  from: string,
  to: string,
  rate: DisplayRate | null
): number | null {
  if (!Number.isFinite(amount)) return null

  const fromCode = String(from ?? '').trim().toUpperCase()
  const toCode = String(to ?? '').trim().toUpperCase()
  if (!fromCode || !toCode) return null

  // Same currency: the identity is exact, and it must not depend on a rate
  // being configured. This is the path the current single-currency page uses.
  if (fromCode === toCode) return amount

  if (!rate) return null
  if (String(rate.from).toUpperCase() !== fromCode) return null
  if (String(rate.to).toUpperCase() !== toCode) return null
  if (!Number.isFinite(rate.rate) || rate.rate <= 0) return null

  return amount * rate.rate
}

/**
 * Build the lookup the dashboard uses.
 *
 * Rates are declared per direction (`UGX->USD` and `USD->UGX` are separate
 * entries, because an operator may only know one). The inverse is NOT inferred:
 * a reciprocal looks harmless but hides the fact that buy and sell sides differ,
 * and inventing one would be the first step towards inventing money.
 */
export function buildRateLookup(rates: DisplayRate[]): Map<string, DisplayRate> {
  const lookup = new Map<string, DisplayRate>()
  for (const rate of rates) {
    const from = String(rate.from).toUpperCase()
    const to = String(rate.to).toUpperCase()
    if (!from || !to || from === to) continue
    lookup.set(`${from}->${to}`, rate)
  }
  return lookup
}

/** Resolve a conversion, or `null` if no declared rate covers it. */
export function lookupRate(
  lookup: Map<string, DisplayRate>,
  from: string,
  to: string
): DisplayRate | null {
  return lookup.get(`${String(from).toUpperCase()}->${String(to).toUpperCase()}`) ?? null
}

export interface ResolvedRates {
  /** Declared rates only. Absence is meaningful. */
  rates: DisplayRate[]
  /** Currencies with at least one declared rate. */
  availableTargets: string[]
  /** Human-readable problems, surfaced in the UI rather than swallowed. */
  warnings: string[]
}

/**
 * Read display rates out of the environment.
 *
 * Format: `FOREX_RATES="UGX>USD=0.00027,USD>UGX=3700"` plus
 * `FOREX_RATES_AS_OF="2026-12-01"`.
 *
 * Flat `FROM>TO=RATE` pairs rather than JSON because this is set in a Vercel
 * dashboard field by a human, and a JSON typo there fails silently at boot
 * while a missing pair here simply shows no dollar figure.
 */
export function resolveDisplayRates(
  raw: string | null | undefined,
  asOf: string | null | undefined
): ResolvedRates {
  const warnings: string[] = []
  const rates: DisplayRate[] = []
  const stamp = String(asOf ?? '').trim()

  if (!/^\d{4}-\d{2}-\d{2}$/.test(stamp)) {
    if (String(raw ?? '').trim()) {
      warnings.push('FOREX_RATES_AS_OF is missing or not YYYY-MM-DD — rates treated as undated and not shown')
    }
    return { rates: [], availableTargets: [], warnings }
  }

  for (const chunk of String(raw ?? '').split(',')) {
    const entry = chunk.trim()
    if (!entry) continue

    const match = /^([A-Za-z]{3})\s*>\s*([A-Za-z]{3})\s*=\s*(.+)$/.exec(entry)
    if (!match) {
      warnings.push(`ignored malformed rate "${entry}" — expected FROM>TO=RATE`)
      continue
    }

    const from = match[1].toUpperCase()
    const to = match[2].toUpperCase()
    const value = parseDisplayRate(match[3])

    if (from === to) {
      warnings.push(`ignored rate "${entry}" — FROM and TO are the same currency`)
      continue
    }
    if (value === null) {
      warnings.push(`ignored rate "${entry}" — ${match[3].trim()} is not a positive number`)
      continue
    }

    rates.push({ from, to, rate: roundRate(value), asOf: stamp, source: `env:FOREX_RATES` })
  }

  const availableTargets = Array.from(new Set(rates.map((r) => r.to))).sort()
  return { rates, availableTargets, warnings }
}

/**
 * Convert a series of points into a display currency.
 *
 * Returns the converted points plus the rate used, or `null` when the series
 * cannot be converted. Each point keeps its original fields, so the UI can show
 * either currency without re-deriving anything.
 */
export function convertSeries<T extends { date: string }>(
  points: T[],
  fields: Array<keyof T>,
  from: string,
  to: string,
  rate: DisplayRate | null
): { points: Array<Record<string, unknown>>; rate: DisplayRate | null } | null {
  if (!lookupIsUsable(from, to, rate)) return null

  const converted = points.map((point) => {
    const out: Record<string, unknown> = { ...point }
    for (const field of fields) {
      const raw = point[field] as unknown
      const value = typeof raw === 'number' ? raw : Number(raw)
      const result = convertAmount(value, from, to, rate)
      out[field as string] = result
    }
    return out
  })

  return { points: converted, rate: from.toUpperCase() === to.toUpperCase() ? null : rate }
}

function lookupIsUsable(from: string, to: string, rate: DisplayRate | null): boolean {
  const f = String(from ?? '').toUpperCase()
  const t = String(to ?? '').toUpperCase()
  if (!f || !t) return false
  if (f === t) return true
  if (!rate) return false
  return (
    String(rate.from).toUpperCase() === f &&
    String(rate.to).toUpperCase() === t &&
    Number.isFinite(rate.rate) &&
    rate.rate > 0
  )
}
