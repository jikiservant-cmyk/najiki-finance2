'use client'

// Platform finance: what the LivePay account actually holds, what the gateway
// ledger believes it holds, and a withdrawal form that moves the platform's own
// money out.
//
// The charts are deliberately trading-terminal shaped (candles for daily
// inflow/outflow, an area for the running net position) because the question an
// operator asks here is the same one a trader asks: is the float rising or
// bleeding, and how much of it is committed?

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Navigation } from '@/components/app/navigation'
import { FloatingGeometry } from '@/components/app/floating-geometry'
import { CursorTrail } from '@/components/app/cursor-trail'

interface SeriesPoint {
  date: string
  inflow: number
  outflow: number
  net: number
  cumulativeNet: number
}

interface CandlePoint {
  date: string
  open: number
  high: number
  low: number
  close: number
  volume: number
  eventCount: number
}

interface TenantFunding {
  tenantCode: string | null
  tenantName: string | null
  applicationCode: string | null
  currency: string
  ledgerBalance: number
  credentialSource: 'tenant' | 'platform' | 'platform-env' | 'none'
  canPayOutIndependently: boolean
}

interface ForexRate {
  from: string
  to: string
  rate: number
  asOf: string
  source: string
}

interface FinanceData {
  currency: string
  /** Additive, display-only. Absent or empty when no rate is declared. */
  forex?: {
    baseCurrency: string
    displayCurrencies: string[]
    rates: ForexRate[]
    warnings: string[]
    displayOnly: true
  }
  displayTotals?: Record<string, { currency: string; rate: number; asOf: string } | null>
  windowDays: number
  generatedAt: string
  platform: {
    available: boolean
    currency: string
    balance: number | null
    accountNumber: string | null
    providerCode: string
    providerName: string
    status: string | null
    error: string | null
    checkedAt: string
    ledgerBalance: number
    difference: number | null
  }
  totals: {
    collectedInWindow: number
    paidOutTotal: number
    paidOutInWindow: number
    failedPayoutTotal: number
    failedPayoutCount: number
    pendingPayoutCount: number
    ambiguousPayoutCount: number
    inFlightAmount: number
  }
  series: SeriesPoint[]
  candles?: CandlePoint[]
  failureBreakdown: Array<{ reason: string; count: number }>
  tenants: TenantFunding[]
  unbackedPayoutCount: number
}

const fmt = (n: number | null | undefined, currency = 'UGX') => {
  if (typeof n !== 'number' || !isFinite(n)) return '—'
  const abs = Math.abs(n)
  if (abs >= 1_000_000_000) return `${currency} ${(n / 1_000_000_000).toFixed(2)}B`
  if (abs >= 1_000_000) return `${currency} ${(n / 1_000_000).toFixed(2)}M`
  if (abs >= 10_000) return `${currency} ${(n / 1_000).toFixed(1)}K`
  return `${currency} ${n.toLocaleString()}`
}

const compact = (n: number) => {
  const abs = Math.abs(n)
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (abs >= 1_000) return `${(n / 1_000).toFixed(0)}K`
  return `${n.toFixed(0)}`
}

const dayLabel = (iso: string) => {
  const d = new Date(`${iso}T00:00:00Z`)
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })
}

// ── Candle chart ───────────────────────────────────────────────────────────
// Each day is a candle: the body spans inflow→outflow, so a green body means
// money came in that day and a red one means it went out. Drawn as plain SVG
// rather than a charting library so the wick/body geometry is exact and the
// component stays dependency-free.
function CandleChart({ candles }: { candles: CandlePoint[] }) {
  const [hover, setHover] = useState<number | null>(null)

  const width = 1000
  const height = 260
  const padding = { top: 16, right: 16, bottom: 26, left: 16 }
  const innerW = width - padding.left - padding.right
  const innerH = height - padding.top - padding.bottom

  // The window's true extent, including zero whenever the position went
  // negative — otherwise a trough below the axis would be clipped away.
  let lo = 0
  let hi = 0
  for (const candle of candles) {
    if (candle.low < lo) lo = candle.low
    if (candle.high > hi) hi = candle.high
  }
  const span = hi - lo || 1

  const slot = candles.length > 0 ? innerW / candles.length : innerW
  const bodyW = Math.max(1.5, Math.min(14, slot * 0.6))

  // Position is the "price": higher is better, so it maps up the canvas.
  const y = (value: number) => padding.top + innerH - ((value - lo) / span) * innerH
  const active = hover !== null ? candles[hover] : null
  const zeroY = y(0)

  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full h-[260px]"
        preserveAspectRatio="none"
        role="img"
        aria-label="Candlestick chart of the net money position"
        onMouseLeave={() => setHover(null)}
      >
        {/* Gridlines, trading-terminal style */}
        {[0, 0.25, 0.5, 0.75, 1].map((f) => (
          <line
            key={f}
            x1={padding.left}
            x2={width - padding.right}
            y1={padding.top + innerH * f}
            y2={padding.top + innerH * f}
            stroke="currentColor"
            strokeWidth={0.5}
            className="text-foreground/10"
          />
        ))}

        {/* The zero line: where the position sat before the window began */}
        <line
          x1={padding.left}
          x2={width - padding.right}
          y1={zeroY}
          y2={zeroY}
          stroke="currentColor"
          strokeWidth={1}
          strokeDasharray="4 4"
          className="text-foreground/25"
        />

        {candles.map((candle, index) => {
          const cx = padding.left + slot * index + slot / 2
          const yHigh = y(candle.high)
          const yLow = y(candle.low)
          const yOpen = y(candle.open)
          const yClose = y(candle.close)

          // A candle is green when the position closed above where it opened.
          const rising = candle.close >= candle.open
          const colour = rising ? 'oklch(0.72 0.19 155)' : 'oklch(0.65 0.21 25)'
          const bodyTop = Math.min(yOpen, yClose)
          // Flat days still need a visible tick, not nothing.
          const bodyH = Math.max(1, Math.abs(yClose - yOpen))
          const isHover = hover === index

          return (
            <g key={candle.date}>
              {/* Wick: the full high→low range the position travelled */}
              <line
                x1={cx}
                x2={cx}
                y1={yHigh}
                y2={yLow}
                stroke={colour}
                strokeWidth={0.75}
                opacity={isHover ? 0.95 : 0.5}
              />
              {/* Body: open→close */}
              <rect
                x={cx - bodyW / 2}
                y={bodyTop}
                width={bodyW}
                height={bodyH}
                fill={colour}
                opacity={isHover ? 1 : candle.eventCount === 0 ? 0.25 : 0.8}
                className="transition-opacity"
              />
              {/* Hit area for hover, wider than the body */}
              <rect
                x={padding.left + slot * index}
                y={padding.top}
                width={slot}
                height={innerH}
                fill="transparent"
                onMouseEnter={() => setHover(index)}
              />
            </g>
          )
        })}
      </svg>

      <div className="flex justify-between text-[10px] font-mono text-foreground/30 px-1">
        <span>{candles.length > 0 ? dayLabel(candles[0].date) : ''}</span>
        <span>
          {active
            ? active.eventCount === 0
              ? `${dayLabel(active.date)} · no movement · position ${compact(active.close)}`
              : `${dayLabel(active.date)} · o ${compact(active.open)} · h ${compact(active.high)} · l ${compact(active.low)} · c ${compact(active.close)}`
            : `range ${compact(lo)} → ${compact(hi)}`}
        </span>
        <span>{candles.length > 0 ? dayLabel(candles[candles.length - 1].date) : ''}</span>
      </div>
    </div>
  )
}

// ── Area chart ─────────────────────────────────────────────────────────────
function AreaChart({ series }: { series: SeriesPoint[] }) {
  const [hover, setHover] = useState<number | null>(null)
  const width = 1000
  const height = 180
  const padding = { top: 12, right: 8, bottom: 8, left: 8 }
  const innerW = width - padding.left - padding.right
  const innerH = height - padding.top - padding.bottom

  const values = series.map((p) => p.cumulativeNet)
  const min = Math.min(0, ...values)
  const max = Math.max(1, ...values)
  const span = max - min || 1

  const x = (i: number) => padding.left + (series.length <= 1 ? innerW / 2 : (i / (series.length - 1)) * innerW)
  const y = (v: number) => padding.top + innerH - ((v - min) / span) * innerH

  const line = series.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(2)},${y(p.cumulativeNet).toFixed(2)}`).join(' ')
  const area = `${line} L${x(series.length - 1).toFixed(2)},${y(min).toFixed(2)} L${x(0).toFixed(2)},${y(min).toFixed(2)} Z`

  const last = series.length > 0 ? series[series.length - 1] : null
  const first = series.length > 0 ? series[0] : null
  const rising = !first || !last || last.cumulativeNet >= 0
  const stroke = rising ? 'oklch(0.72 0.19 155)' : 'oklch(0.65 0.21 25)'

  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full h-[180px]"
        preserveAspectRatio="none"
        role="img"
        aria-label="Cumulative net position"
        onMouseLeave={() => setHover(null)}
      >
        <defs>
          <linearGradient id="finance-area" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={stroke} stopOpacity="0.35" />
            <stop offset="100%" stopColor={stroke} stopOpacity="0" />
          </linearGradient>
        </defs>
        <line
          x1={padding.left}
          x2={width - padding.right}
          y1={y(0)}
          y2={y(0)}
          stroke="currentColor"
          strokeWidth={0.75}
          strokeDasharray="4 4"
          className="text-foreground/20"
        />
        {series.length > 1 && <path d={area} fill="url(#finance-area)" />}
        {series.length > 1 && <path d={line} fill="none" stroke={stroke} strokeWidth={2} />}
        {hover !== null && series[hover] && (
          <g>
            <line
              x1={x(hover)}
              x2={x(hover)}
              y1={padding.top}
              y2={padding.top + innerH}
              stroke="currentColor"
              strokeWidth={0.75}
              className="text-foreground/30"
            />
            <circle cx={x(hover)} cy={y(series[hover].cumulativeNet)} r={4} fill={stroke} />
          </g>
        )}
        {series.map((p, i) => (
          <rect
            key={p.date}
            x={padding.left + (i / Math.max(1, series.length)) * innerW}
            y={padding.top}
            width={innerW / Math.max(1, series.length)}
            height={innerH}
            fill="transparent"
            onMouseEnter={() => setHover(i)}
          />
        ))}
      </svg>
      <div className="flex justify-between text-[10px] font-mono text-foreground/30 px-1">
        <span>{first ? dayLabel(first.date) : ''}</span>
        <span className={rising ? 'text-emerald-400/70' : 'text-red-400/70'}>
          {hover !== null && series[hover]
            ? `${dayLabel(series[hover].date)} · net ${compact(series[hover].cumulativeNet)}`
            : `net position ${last ? compact(last.cumulativeNet) : '0'}`}
        </span>
        <span>{last ? dayLabel(last.date) : ''}</span>
      </div>
    </div>
  )
}

// ── Page ───────────────────────────────────────────────────────────────────
export default function FinancePage() {
  const [data, setData] = useState<FinanceData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [windowDays, setWindowDays] = useState(30)
  // Display currency. '' means the stored currency — the default, and the only
  // option until an operator declares a dated rate in FOREX_RATES.
  const [displayCurrency, setDisplayCurrency] = useState<string>('')

  // Withdrawal form
  const [amount, setAmount] = useState('')
  const [phone, setPhone] = useState('')
  const [description, setDescription] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [result, setResult] = useState<any>(null)
  const [formError, setFormError] = useState<string | null>(null)

  const load = useCallback(() => {
    setLoading(true)
    fetch(`/api/dashboard/finance?days=${windowDays}`)
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        return r.json()
      })
      .then((d: FinanceData) => {
        setData(d)
        setError(null)
        setLoading(false)
      })
      .catch((e) => {
        setError(e instanceof Error ? e.message : 'Could not load finance data')
        setLoading(false)
      })
  }, [windowDays])

  useEffect(() => {
    load()
  }, [load])

  const currency = data?.currency ?? 'UGX'
  const series = useMemo(() => (Array.isArray(data?.series) ? data!.series : []), [data])

  // ── Display-currency layer ────────────────────────────────────────────────
  // Everything below converts a number for RENDERING. The values in `data`
  // remain in the stored currency, and no payout, debit or ledger write reads
  // from here. If no rate is declared, `activeRate` is null and every helper
  // returns the original number untouched.
  const forexOptions = useMemo(() => {
    if (!data?.forex || data.forex.displayOnly !== true) return []
    return (data.forex.displayCurrencies ?? []).filter((c) => c !== currency)
  }, [data, currency])

  const activeRate = useMemo<ForexRate | null>(() => {
    if (!displayCurrency || displayCurrency === currency) return null
    const declared = data?.forex?.rates ?? []
    return (
      declared.find(
        (r) =>
          r.from.toUpperCase() === currency.toUpperCase() &&
          r.to.toUpperCase() === displayCurrency.toUpperCase()
      ) ?? null
    )
  }, [data, displayCurrency, currency])

  /** Convert for display. Returns the input unchanged when no rate applies. */
  const show = useCallback(
    (value: number | null | undefined): number | null | undefined => {
      if (value === null || value === undefined) return value
      if (!activeRate) return value
      return value * activeRate.rate
    },
    [activeRate]
  )

  /**
   * The series the charts draw. Same shape, values converted for display only.
   * When no rate is active this is the original array by reference — no copy,
   * no rounding, nothing to drift from the server's numbers.
   */
  // Candles scale by the same display rate as everything else. The four
  // numbers scale together, so the candle keeps its shape and only its label
  // changes — which is the point of a display-only conversion.
  const candlePoints = useMemo<CandlePoint[]>(() => {
    const source = data?.candles ?? []
    if (!activeRate) return source
    return source.map((candle) => ({
      ...candle,
      open: candle.open * activeRate.rate,
      high: candle.high * activeRate.rate,
      low: candle.low * activeRate.rate,
      close: candle.close * activeRate.rate,
      volume: candle.volume * activeRate.rate,
    }))
  }, [data?.candles, activeRate])

  const displaySeries = useMemo<SeriesPoint[]>(() => {
    if (!activeRate) return series
    return series.map((point) => ({
      ...point,
      inflow: point.inflow * activeRate.rate,
      outflow: point.outflow * activeRate.rate,
      net: point.net * activeRate.rate,
      cumulativeNet: point.cumulativeNet * activeRate.rate,
    }))
  }, [series, activeRate])

  const shownCurrency = activeRate ? displayCurrency : currency
  /** Formats for display. Never used to compute anything that is written. */
  const fmtShow = useCallback(
    (value: number | null | undefined) => fmt(show(value) as number, shownCurrency),
    [show, shownCurrency]
  )

  const balance = data?.platform?.balance ?? null
  const difference = data?.platform?.difference ?? null
  const providerEmpty = balance !== null && balance <= 0

  const submitWithdrawal = async (e: React.FormEvent) => {
    e.preventDefault()
    setFormError(null)
    setResult(null)

    const parsed = Number(amount)
    if (!isFinite(parsed) || parsed <= 0) {
      setFormError('Enter an amount greater than zero.')
      return
    }

    setSubmitting(true)
    try {
      const response = await fetch('/api/dashboard/finance/withdraw', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount: parsed, phoneNumber: phone, currency, description }),
      })
      const json = await response.json().catch(() => ({}))
      if (!response.ok) {
        setFormError(json.error || `HTTP ${response.status}`)
      } else {
        setResult(json)
        setAmount('')
        setDescription('')
        load()
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Withdrawal failed')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <main className="min-h-screen relative">
      <FloatingGeometry />
      <CursorTrail />
      <Navigation />
      <div className="pt-14">
        {/* Header */}
        <div className="px-6 md:px-16 lg:px-24 pt-8 pb-4">
          <div className="flex flex-col md:flex-row md:items-end md:justify-between gap-4">
            <div>
              <h1 className="text-3xl md:text-4xl font-black tracking-tight">Finance</h1>
              <p className="text-sm text-foreground/40 mt-1">
                The platform&apos;s own LivePay float — what it holds, what it owes, and paying it out
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3 text-sm font-mono">
              <span className="text-foreground/40">{windowDays}d</span>
              {[7, 30, 90].map((d) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => setWindowDays(d)}
                  className={`px-2 py-1 border ${
                    windowDays === d
                      ? 'border-accent/50 text-accent bg-accent/10'
                      : 'border-foreground/10 text-foreground/40 hover:text-foreground/70'
                  }`}
                >
                  {d}d
                </button>
              ))}
              {forexOptions.length > 0 && (
                <span className="flex items-center gap-1 ml-2 pl-3 border-l border-foreground/10">
                  <span className="text-foreground/30 text-[10px] uppercase tracking-widest">view in</span>
                  {[currency, ...forexOptions].map((code) => (
                    <button
                      key={code}
                      type="button"
                      onClick={() => setDisplayCurrency(code === currency ? '' : code)}
                      className={`px-2 py-1 border text-[11px] ${
                        (displayCurrency || currency) === code
                          ? 'border-emerald-500/40 text-emerald-400 bg-emerald-500/10'
                          : 'border-foreground/10 text-foreground/40 hover:text-foreground/70'
                      }`}
                    >
                      {code}
                    </button>
                  ))}
                </span>
              )}
              <button
                onClick={load}
                className="text-foreground/50 hover:text-accent underline underline-offset-4"
                type="button"
              >
                refresh
              </button>
            </div>
          </div>
        </div>

        {activeRate && (
          <div className="px-6 md:px-16 lg:px-24 py-2">
            <div className="border border-amber-500/25 bg-amber-500/5 px-4 py-2 text-[11px] font-mono text-amber-400/80 flex flex-wrap gap-x-3">
              <span>
                Viewing in {shownCurrency} at 1 {currency} = {activeRate.rate} {shownCurrency}
              </span>
              <span className="text-amber-400/50">rate as of {activeRate.asOf}</span>
              <span className="text-amber-400/50">
                estimate only — balances, payouts and the ledger stay in {currency}
              </span>
            </div>
          </div>
        )}

        {error && (
          <div className="px-6 md:px-16 lg:px-24 py-2">
            <div className="border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-300 font-mono">
              Could not load finance data: {error}
            </div>
          </div>
        )}

        {/* Live balance + ledger */}
        <div className="px-6 md:px-16 lg:px-24 py-4">
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
            <div className="border border-foreground/10 bg-card/60 p-5 lg:col-span-1">
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-mono uppercase tracking-widest text-foreground/40">
                  {data?.platform?.providerName ?? 'LivePay'} balance
                </span>
                <span
                  className={`text-[10px] font-mono px-1.5 py-0.5 border ${
                    data?.platform?.available
                      ? 'border-emerald-500/30 text-emerald-400 bg-emerald-500/10'
                      : 'border-amber-500/30 text-amber-400 bg-amber-500/10'
                  }`}
                >
                  {loading ? 'checking' : data?.platform?.available ? 'live' : 'unavailable'}
                </span>
              </div>
              <div
                className={`mt-3 text-3xl md:text-4xl font-mono tracking-tight ${
                  providerEmpty ? 'text-red-400' : balance === null ? 'text-foreground/40' : 'text-foreground'
                }`}
              >
                {loading ? '…' : balance === null ? '—' : fmtShow(balance)}
              </div>
              <div className="mt-2 text-[11px] font-mono text-foreground/40 space-y-1">
                <div>
                  account {data?.platform?.accountNumber ? `${data.platform.accountNumber.slice(0, 4)}••••${data.platform.accountNumber.slice(-2)}` : '—'}
                  {data?.platform?.status ? ` · ${data.platform.status}` : ''}
                </div>
                {data?.platform?.error && <div className="text-amber-400/80">{data.platform.error}</div>}
                {!loading && balance !== null && data?.platform?.checkedAt && (
                  <div className="text-foreground/25">
                    read {new Date(data.platform.checkedAt).toLocaleTimeString('en-GB')}
                  </div>
                )}
              </div>
            </div>

            <div className="border border-foreground/10 bg-card/60 p-5">
              <span className="text-[10px] font-mono uppercase tracking-widest text-foreground/40">
                Gateway ledger
              </span>
              <div className="mt-3 text-3xl md:text-4xl font-mono tracking-tight text-foreground/80">
                {loading ? '…' : fmtShow(data?.platform?.ledgerBalance)}
              </div>
              <p className="mt-2 text-[11px] font-mono text-foreground/40 leading-relaxed">
                What the gateway records as owed across tenant wallets. Legitimately differs from the
                provider float (fees, top-ups, transfers made in the LivePay dashboard).
              </p>
            </div>

            <div className="border border-foreground/10 bg-card/60 p-5">
              <span className="text-[10px] font-mono uppercase tracking-widest text-foreground/40">
                Difference
              </span>
              <div
                className={`mt-3 text-3xl md:text-4xl font-mono tracking-tight ${
                  difference === null
                    ? 'text-foreground/40'
                    : difference < 0
                      ? 'text-red-400'
                      : 'text-emerald-400'
                }`}
              >
                {loading || difference === null
                  ? '—'
                  : `${difference >= 0 ? '+' : ''}${fmtShow(difference)}`}
              </div>
              <p className="mt-2 text-[11px] font-mono text-foreground/40 leading-relaxed">
                {difference === null
                  ? 'Unavailable until the provider balance can be read.'
                  : difference < 0
                    ? 'The provider holds LESS than the ledger owes. A withdrawal may fail — check for failed payouts or manual transfers out.'
                    : 'The provider holds at least what the ledger owes. Headroom covers fees and in-flight withdrawals.'}
              </p>
            </div>
          </div>
        </div>

        {/* Trading-style charts */}
        <div className="px-6 md:px-16 lg:px-24 py-4">
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
            <div className="border border-foreground/10 bg-card/60 p-5">
              <div className="flex items-center justify-between mb-2">
                <h2 className="text-xs font-mono uppercase tracking-widest text-foreground/40">
                  Position · candlesticks
                </h2>
                <div className="flex items-center gap-3 text-[10px] font-mono">
                  <span className="flex items-center gap-1 text-emerald-400/70">
                    <span className="w-2 h-2 bg-emerald-400/70 inline-block" /> closed up
                  </span>
                  <span className="flex items-center gap-1 text-red-400/70">
                    <span className="w-2 h-2 bg-red-400/70 inline-block" /> closed down
                  </span>
                </div>
              </div>
              {loading ? (
                <p className="text-sm text-foreground/40 font-mono h-[260px] flex items-center">loading…</p>
              ) : candlePoints.length === 0 ? (
                <p className="text-sm text-foreground/40 font-mono h-[260px] flex items-center">
                  No movement in this window.
                </p>
              ) : (
                <CandleChart candles={candlePoints} />
              )}
            </div>

            <div className="border border-foreground/10 bg-card/60 p-5">
              <div className="flex items-center justify-between mb-2">
                <h2 className="text-xs font-mono uppercase tracking-widest text-foreground/40">
                  Net position · cumulative
                </h2>
                <span className="text-[10px] font-mono text-foreground/30">inflow − outflow</span>
              </div>
              {loading ? (
                <p className="text-sm text-foreground/40 font-mono h-[180px] flex items-center">loading…</p>
              ) : series.length === 0 ? (
                <p className="text-sm text-foreground/40 font-mono h-[180px] flex items-center">
                  No movement in this window.
                </p>
              ) : (
                <AreaChart series={displaySeries} />
              )}
            </div>
          </div>
        </div>

        {/* Totals */}
        <div className="px-6 md:px-16 lg:px-24 py-4">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            {[
              { label: `collected · ${windowDays}d`, value: fmtShow(data?.totals?.collectedInWindow), tone: 'text-emerald-400/80' },
              { label: `paid out · ${windowDays}d`, value: fmtShow(data?.totals?.paidOutInWindow), tone: 'text-red-400/80' },
              { label: `in flight${activeRate ? ` · ${shownCurrency}` : ''}`, value: fmtShow(data?.totals?.inFlightAmount), tone: 'text-sky-400/80' },
              { label: 'failed payouts', value: String(data?.totals?.failedPayoutCount ?? 0), tone: 'text-amber-400/80' },
            ].map((card) => (
              <div key={card.label} className="border border-foreground/10 bg-card/60 p-4">
                <div className="text-[10px] font-mono uppercase tracking-widest text-foreground/40">
                  {card.label}
                </div>
                <div className={`mt-2 text-xl font-mono ${card.tone}`}>{loading ? '…' : card.value}</div>
              </div>
            ))}
          </div>
        </div>

        {/* Withdraw from the platform */}
        <div className="px-6 md:px-16 lg:px-24 py-4">
          <div className="border border-foreground/10 bg-card/60 p-5">
            <div className="flex flex-col md:flex-row md:items-start md:justify-between gap-4">
              <div>
                <h2 className="text-xs font-mono uppercase tracking-widest text-foreground/40">
                  Withdraw from the platform account
                </h2>
                <p className="text-[11px] font-mono text-foreground/40 mt-1 max-w-2xl leading-relaxed">
                  Sends money out of the platform&apos;s own {data?.platform?.providerName ?? 'LivePay'}{' '}
                  account. This never touches a tenant&apos;s account or wallet — those withdraw through{' '}
                  <span className="text-foreground/60">/api/payouts</span> using their own credentials.
                </p>
              </div>
            </div>

            <form onSubmit={submitWithdrawal} className="mt-4 grid grid-cols-1 md:grid-cols-4 gap-3">
              <div>
                <label className="text-[10px] font-mono uppercase tracking-widest text-foreground/40">
                  amount ({currency})
                </label>
                <input
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  inputMode="numeric"
                  placeholder="50000"
                  className="mt-1 w-full bg-background border border-foreground/10 px-3 py-2 text-sm font-mono focus:border-accent focus:outline-none"
                />
              </div>
              <div>
                <label className="text-[10px] font-mono uppercase tracking-widest text-foreground/40">
                  destination phone
                </label>
                <input
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="0772123456"
                  className="mt-1 w-full bg-background border border-foreground/10 px-3 py-2 text-sm font-mono focus:border-accent focus:outline-none"
                />
              </div>
              <div>
                <label className="text-[10px] font-mono uppercase tracking-widest text-foreground/40">
                  description
                </label>
                <input
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Float top-up to bank"
                  className="mt-1 w-full bg-background border border-foreground/10 px-3 py-2 text-sm font-mono focus:border-accent focus:outline-none"
                />
              </div>
              <div className="flex items-end">
                <button
                  type="submit"
                  disabled={submitting || providerEmpty}
                  className="w-full border border-accent/40 bg-accent/10 text-accent px-3 py-2 text-xs font-mono uppercase tracking-widest hover:bg-accent/20 disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {submitting ? 'sending…' : 'send'}
                </button>
              </div>
            </form>

            {formError && (
              <div className="mt-3 border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300 font-mono">
                {formError}
              </div>
            )}

            {result && (
              <div className="mt-3 border border-foreground/10 bg-background/60 px-3 py-2 text-xs font-mono space-y-1">
                <div className="text-foreground/60">
                  {result.reference} · {result.status} · {fmt(result.amount, result.currency)}
                </div>
                {result.ambiguous ? (
                  <div className="text-amber-400">
                    The outcome is unconfirmed — the money MAY have left. Do not send it again; it
                    reconciles automatically and can be polled by reference.
                  </div>
                ) : result.failureReason ? (
                  <div className="text-red-300">{result.failureReason}</div>
                ) : (
                  <div className="text-emerald-400/80">Accepted by the provider.</div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Tenant funding posture */}
        <div className="px-6 md:px-16 lg:px-24 py-4 pb-16">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-xs font-mono uppercase tracking-widest text-foreground/40">
              Tenant funding posture
            </h2>
            <span className="text-[10px] font-mono text-foreground/30">
              who can pay out on their own account
            </span>
          </div>
          {loading ? (
            <p className="text-sm text-foreground/40 font-mono">loading…</p>
          ) : (data?.tenants?.length ?? 0) === 0 ? (
            <p className="text-sm text-foreground/40 font-mono">
              No tenant wallets yet — they open when a collection settles or a withdrawal is paid.
            </p>
          ) : (
            <div className="overflow-x-auto border border-foreground/10">
              <table className="w-full text-xs font-mono">
                <thead>
                  <tr className="text-foreground/40 uppercase tracking-widest text-[10px] border-b border-foreground/10">
                    <th className="text-left px-3 py-2">tenant</th>
                    <th className="text-left px-3 py-2">app</th>
                    <th className="text-right px-3 py-2">ledger</th>
                    <th className="text-left px-3 py-2">credentials</th>
                    <th className="text-left px-3 py-2">payout</th>
                  </tr>
                </thead>
                <tbody>
                  {(data?.tenants ?? []).map((tenant) => (
                    <tr key={`${tenant.applicationCode}-${tenant.tenantCode}`} className="border-b border-foreground/5">
                      <td className="px-3 py-2 text-foreground/80">
                        {tenant.tenantName ?? tenant.tenantCode ?? '—'}
                      </td>
                      <td className="px-3 py-2 text-foreground/40">{tenant.applicationCode ?? '—'}</td>
                      <td className="px-3 py-2 text-right text-foreground/70">
                        {fmt(tenant.ledgerBalance, tenant.currency)}
                      </td>
                      <td className="px-3 py-2">
                        <span
                          className={`px-1.5 py-0.5 border text-[10px] ${
                            tenant.credentialSource === 'tenant'
                              ? 'border-emerald-500/30 text-emerald-400 bg-emerald-500/10'
                              : 'border-amber-500/30 text-amber-400 bg-amber-500/10'
                          }`}
                        >
                          {tenant.credentialSource}
                        </span>
                      </td>
                      <td className="px-3 py-2">
                        {tenant.canPayOutIndependently ? (
                          <span className="text-emerald-400/80">own account</span>
                        ) : (
                          <span className="text-red-400/80">refused · set up in Setup</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </main>
  )
}
