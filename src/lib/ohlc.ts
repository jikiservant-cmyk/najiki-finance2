/**
 * Open/high/low/close candles for the money position.
 *
 * Why this exists: the finance page's "candles" were bars spanning inflow to
 * outflow, which is not a candlestick — a candle encodes *movement within a
 * period*, and a two-number bar has no open, high or low to encode. This
 * module computes the four numbers honestly from the one series the data can
 * actually produce: the running net position.
 *
 * The position is a price in the candlestick sense — it starts each day at
 * whatever yesterday left, and every transaction moves it. So:
 *
 *   open  = where the position stood when the day began
 *   close = where it stood when the day ended
 *   high  = the highest it reached after any single transaction that day
 *   low   = the lowest it reached after any single transaction that day
 *
 * That is why high/low are not simply max(open, close): on a day that took in
 * 1,000 and paid out 1,000 the close equals the open and a bar chart shows
 * nothing, while the candle correctly shows the position rising and falling
 * back. Collapsing that to a bar is losing information, not simplifying it.
 *
 * The deltas must arrive in chronological order within a day to make high/low
 * meaningful, so this sorts defensively rather than trusting the caller.
 */

export interface CandleEvent {
  /** When the money moved. Anything unparseable is skipped, not guessed at. */
  at: Date | string | null | undefined
  /** Signed: positive for money in, negative for money out. */
  delta: number
}

export interface Candle {
  /** UTC day, `YYYY-MM-DD`. */
  date: string
  open: number
  high: number
  low: number
  close: number
  /** Total money that moved during the day, absolute value. */
  volume: number
  /** How many transactions shaped this candle. */
  eventCount: number
}

const DAY_MS = 24 * 60 * 60 * 1000

const dayKey = (value: Date | string): string => {
  const date = value instanceof Date ? value : new Date(value)
  return date.toISOString().slice(0, 10)
}

/**
 * Build one candle per day for the last `days` days, ending at `now`.
 *
 * Days with no activity are emitted as explicit flat candles (open = high =
 * low = close = the position carried in), never skipped: a chart that omits
 * quiet days draws a straight line through an outage and hides it.
 */
export function buildCandles(days: number, now: Date, events: CandleEvent[]): Candle[] {
  const span = Math.max(1, Math.floor(days))

  // Bucket by day first, keeping each day's events in time order.
  const byDay = new Map<string, Array<{ at: number; delta: number }>>()
  for (const event of events) {
    if (event.at === null || event.at === undefined) continue

    const when = event.at instanceof Date ? event.at : new Date(event.at)
    const time = when.getTime()
    if (!Number.isFinite(time)) continue

    const delta = Number(event.delta)
    if (!Number.isFinite(delta) || delta === 0) continue

    const key = when.toISOString().slice(0, 10)
    const bucket = byDay.get(key)
    if (bucket) bucket.push({ at: time, delta })
    else byDay.set(key, [{ at: time, delta }])
  }

  const candles: Candle[] = []
  let position = 0

  for (let i = span - 1; i >= 0; i -= 1) {
    const day = new Date(now.getTime() - i * DAY_MS)
    const key = dayKey(day)

    // The position carried in from yesterday is the open, and it is also the
    // high and low until something moves.
    let high = position
    let low = position
    let volume = 0

    const dayEvents = byDay.get(key)
    if (dayEvents && dayEvents.length > 0) {
      dayEvents.sort((a, b) => a.at - b.at)
      for (const event of dayEvents) {
        position += event.delta
        volume += Math.abs(event.delta)
        if (position > high) high = position
        if (position < low) low = position
      }
    }

    candles.push({
      date: key,
      open: candles.length === 0 ? 0 : candles[candles.length - 1].close,
      high,
      low,
      close: position,
      volume,
      eventCount: dayEvents?.length ?? 0,
    })
  }

  return candles
}

/**
 * The price range a candlestick chart must show: the extremes of every wick
 * across the whole window, always including zero when the position ever
 * touches it (and 0 as the floor when it never goes negative).
 */
export function candleRange(candles: Candle[]): { min: number; max: number } {
  if (candles.length === 0) return { min: 0, max: 1 }

  let min = Infinity
  let max = -Infinity
  for (const candle of candles) {
    if (candle.low < min) min = candle.low
    if (candle.high > max) max = candle.high
  }

  if (!Number.isFinite(min) || !Number.isFinite(max)) return { min: 0, max: 1 }
  if (min > 0) min = 0
  if (max < 0) max = 0
  if (min === max) max = min + 1

  return { min, max }
}
