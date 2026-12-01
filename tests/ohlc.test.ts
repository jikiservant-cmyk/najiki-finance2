import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { buildCandles, candleRange } from '../src/lib/ohlc.ts'

const REPO = path.resolve(import.meta.dirname, '..')

const NOW = new Date('2026-12-01T12:00:00.000Z')

// ── The four numbers ───────────────────────────────────────────────────────

test('a day with inflow and outflow produces a real candle', () => {
  // Start at 0. +1000 takes the position to 1000, -400 back to 600.
  const candles = buildCandles(1, NOW, [
    { at: '2026-12-01T02:00:00Z', delta: 1000 },
    { at: '2026-12-01T05:00:00Z', delta: -400 },
  ])

  assert.equal(candles.length, 1)
  const [candle] = candles
  assert.equal(candle.date, '2026-12-01')
  assert.equal(candle.open, 0, 'the day opened flat')
  assert.equal(candle.high, 1000, 'the peak after the first transaction')
  assert.equal(candle.low, 0, 'it never went below the opening position')
  assert.equal(candle.close, 600, 'the position after the payout')
  assert.equal(candle.volume, 1400, 'volume counts money moved, both directions')
  assert.equal(candle.eventCount, 2)
})

test('a day that nets to zero still shows movement — the whole point of a candle', () => {
  // +500 then -500: close equals open, so a bar spanning open→close is a
  // single invisible line. The candle must still show the trip to 500.
  const candles = buildCandles(1, NOW, [
    { at: '2026-12-01T02:00:00Z', delta: 500 },
    { at: '2026-12-01T03:00:00Z', delta: -500 },
  ])

  const [candle] = candles
  assert.equal(candle.open, 0)
  assert.equal(candle.close, 0, 'it ends where it started')
  assert.equal(candle.high, 500, 'but it went up first')
  assert.equal(candle.low, 0)
  // A bar from open to close would have height 0 and render as nothing.
  assert.notEqual(candle.high - candle.low, 0)
})

test('open is yesterday close, so candles chain into one continuous series', () => {
  const candles = buildCandles(3, NOW, [
    { at: '2026-11-29T10:00:00Z', delta: 1000 },
    { at: '2026-11-30T10:00:00Z', delta: 2000 },
    { at: '2026-12-01T10:00:00Z', delta: -500 },
  ])

  assert.deepEqual(
    candles.map((c) => [c.date, c.open, c.close]),
    [
      ['2026-11-29', 0, 1000],
      ['2026-11-30', 1000, 3000],
      ['2026-12-01', 3000, 2500],
    ]
  )

  // No gap between one close and the next open.
  for (let i = 1; i < candles.length; i += 1) {
    assert.equal(candles[i].open, candles[i - 1].close, `chain broken at ${candles[i].date}`)
  }
})

test('high and low follow the path, not just the endpoints', () => {
  // Down to -300, up to 1200, back to 200. Endpoints alone would say 400.
  const candles = buildCandles(1, NOW, [
    { at: '2026-12-01T01:00:00Z', delta: 400 },
    { at: '2026-12-01T02:00:00Z', delta: -700 },
    { at: '2026-12-01T03:00:00Z', delta: 1500 },
    { at: '2026-12-01T04:00:00Z', delta: -1000 },
  ])

  const [candle] = candles
  assert.equal(candle.open, 0)
  assert.equal(candle.low, -300, 'the trough between transactions')
  assert.equal(candle.high, 1200, 'the peak between transactions')
  assert.equal(candle.close, 200)
})

test('events are ordered by time even when the caller supplies them unsorted', () => {
  // Out of order on purpose: sorted, the low is 0 and the high is 900.
  const candles = buildCandles(1, NOW, [
    { at: '2026-12-01T09:00:00Z', delta: -900 },
    { at: '2026-12-01T01:00:00Z', delta: 900 },
  ])

  const [candle] = candles
  assert.equal(candle.high, 900)
  assert.equal(candle.low, 0)
  assert.equal(candle.close, 0)
})

// ── Quiet days ─────────────────────────────────────────────────────────────

test('a quiet day is an explicit flat candle, not a skipped one', () => {
  const candles = buildCandles(3, NOW, [{ at: '2026-11-29T10:00:00Z', delta: 1000 }])

  assert.equal(candles.length, 3, 'every day in the window is present')
  const quiet = candles.slice(1)
  assert.deepEqual(
    quiet.map((c) => [c.open, c.high, c.low, c.close, c.eventCount]),
    [
      [1000, 1000, 1000, 1000, 0],
      [1000, 1000, 1000, 1000, 0],
    ],
    'a day with no activity is flat at the carried-in position'
  )
})

test('an empty window is still a full row of flat candles', () => {
  const candles = buildCandles(5, NOW, [])
  assert.equal(candles.length, 5)
  assert.ok(candles.every((c) => c.open === 0 && c.close === 0 && c.high === 0 && c.low === 0))
})

// ── Refusals ───────────────────────────────────────────────────────────────

test('unparseable dates are skipped rather than piled onto today', () => {
  const candles = buildCandles(1, NOW, [
    { at: 'not a date', delta: 1000 },
    { at: null, delta: 1000 },
    { at: undefined, delta: 1000 },
    { at: '2026-12-01T05:00:00Z', delta: 250 },
  ])

  const [candle] = candles
  assert.equal(candle.close, 250, 'only the one real event counted')
  assert.equal(candle.eventCount, 1)
})

test('zero and non-finite deltas do not create phantom volume', () => {
  const candles = buildCandles(1, NOW, [
    { at: '2026-12-01T01:00:00Z', delta: 0 },
    { at: '2026-12-01T02:00:00Z', delta: Number.NaN },
    { at: '2026-12-01T03:00:00Z', delta: 100 },
  ])

  const [candle] = candles
  assert.equal(candle.volume, 100)
  assert.equal(candle.eventCount, 1)
})

test('a nonsensical window is clamped to one day, never zero or negative', () => {
  assert.equal(buildCandles(0, NOW, []).length, 1)
  assert.equal(buildCandles(-30, NOW, []).length, 1)
  assert.equal(buildCandles(2.7, NOW, []).length, 2)
})

// ── Range ──────────────────────────────────────────────────────────────────

test('the range covers every wick in the window', () => {
  const candles = buildCandles(2, NOW, [
    { at: '2026-11-30T01:00:00Z', delta: 5000 },
    { at: '2026-12-01T01:00:00Z', delta: -1000 },
  ])
  const { min, max } = candleRange(candles)

  assert.equal(max, 5000, 'the highest wick')
  assert.equal(min, 0, 'never negative, so the floor is zero')
})

test('the range includes zero when the position goes negative', () => {
  const candles = buildCandles(1, NOW, [{ at: '2026-12-01T01:00:00Z', delta: -1200 }])
  const { min, max } = candleRange(candles)

  assert.equal(min, -1200, 'the trough must be visible')
  assert.equal(max, 0, 'and so must the zero line it crossed')
})

test('a flat window still yields a drawable range', () => {
  const { min, max } = candleRange(buildCandles(3, NOW, []))
  assert.equal(min, 0)
  assert.equal(max, 1, 'a zero-height range would divide by zero')
})

test('an empty candle list still yields a drawable range', () => {
  const { min, max } = candleRange([])
  assert.equal(min, 0)
  assert.equal(max, 1)
})

// ── Wiring ─────────────────────────────────────────────────────────────────
//
// The maths above is only useful if the page draws it. The chart used to be
// fed a two-number series and called "candles", which is what made this module
// necessary; these assertions keep it from quietly drifting back.

test('the finance page feeds the candle chart four numbers, not two', () => {
  const page = fs.readFileSync(path.join(REPO, 'src/app/finance/page.tsx'), 'utf8')

  // The call site must pass the OHLC-derived points.
  assert.match(page, /<CandleChart candles=\{candlePoints\}/, 'CandleChart must be fed candlePoints')
  assert.equal(
    /<CandleChart series=/.test(page),
    false,
    'CandleChart must never be fed the inflow/outflow series — that is a bar chart'
  )

  // And it must actually read all four of open/high/low/close.
  for (const field of ['open', 'high', 'low', 'close']) {
    assert.match(page, new RegExp(`candle\\.${field}\\b`), `the chart must use candle.${field}`)
  }

  // The body is open→close and the wick is high→low: that distinction is the
  // entire difference between a candle and a bar.
  assert.match(page, /Math\.min\(yOpen, yClose\)/, 'body must span open to close')
  assert.match(page, /y1=\{yHigh\}/, 'wick must start at the high')
  assert.match(page, /y2=\{yLow\}/, 'wick must end at the low')
})

test('the API builds candles from the same rows as the series', () => {
  const route = fs.readFileSync(
    path.join(REPO, 'src/app/api/dashboard/finance/route.ts'),
    'utf8'
  )

  // Both charts must read the same rows, or they can disagree about the same
  // window — and two charts on one page disagreeing is worse than one chart.
  assert.match(route, /buildCandles\(days, now, candleEvents\)/)
  assert.match(route, /inCurrency\(paymentRows\)\.map/, 'inflows come from paymentRows')
  assert.match(route, /inCurrency\(payoutRows\)\.map/, 'outflows come from payoutRows')
  assert.match(route, /delta: -Math\.abs/, 'a payout must move the position down')
  assert.match(route, /\bcandles,\n/, 'candles must be in the response body')
})

test('candles scale with the display currency like everything else', () => {
  const page = fs.readFileSync(path.join(REPO, 'src/app/finance/page.tsx'), 'utf8')

  // A candle must keep its shape in USD; only its labels change. If any one of
  // the four were left unscaled the candles would visibly deform.
  const memo = /const candlePoints = useMemo<CandlePoint\[\]>\(\(\) => \{[\s\S]*?\n  \}, \[data\?\.candles, activeRate\]\)/.exec(page)
  assert.ok(memo, 'the candlePoints memo must exist')
  for (const field of ['open', 'high', 'low', 'close']) {
    assert.match(memo[0], new RegExp(`${field}: candle\\.${field} \\* activeRate\\.rate`), `${field} must scale`)
  }
})
