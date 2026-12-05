'use client'

/**
 * StatusBadge — one status, one look, on every page.
 *
 * The app rendered payment status in four places, each with its own copy of the
 * colour map, and they had already drifted:
 *
 *   /payouts        4 statuses  (no expired / cancelled)
 *   /transactions   badge radius `rounded-sm`, no `tracking-wider`
 *   /messaging      a third copy, its own radius
 *   /               the reference implementation, radius `rounded-md`
 *
 * So an `expired` payment was grey on the dashboard and uncoloured on the
 * withdrawals page, and the same `success` chip had a different corner radius
 * depending on which table you were reading. Nobody chose that; it accreted.
 *
 * The dashboard's map is the source of truth here — it was the most complete.
 * `payouts` gains `expired` / `cancelled` / `ambiguous` for free, which is a
 * correctness improvement as well as a visual one: a payout that settles
 * `ambiguous` used to render with no chip at all.
 */

const STATUS_STYLES: Record<string, string> = {
  success: 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/20',
  pending: 'bg-amber-500/15 text-amber-400 border border-amber-500/20',
  processing: 'bg-sky-500/15 text-sky-400 border border-sky-500/20',
  failed: 'bg-red-500/15 text-red-400 border border-red-500/20',
  expired: 'bg-zinc-500/15 text-zinc-400 border border-zinc-500/20',
  cancelled: 'bg-zinc-500/15 text-zinc-400 border border-zinc-500/20',
  // Payouts can settle in a state where the provider's answer was never
  // readable. It is neither a failure nor a success, so it gets neither colour.
  ambiguous: 'bg-violet-500/15 text-violet-300 border border-violet-500/20',
}

/** The neutral chip, used for any status this map has not seen. */
const FALLBACK = 'bg-zinc-500/15 text-zinc-400 border border-zinc-500/20'

export function statusClassName(status: string | null | undefined): string {
  const key = String(status ?? '').toLowerCase()
  return STATUS_STYLES[key] ?? FALLBACK
}

export interface StatusBadgeProps {
  status: string | null | undefined
  /** `sm` for dense tables, `md` for header/detail views. */
  size?: 'sm' | 'md'
  className?: string
}

export function StatusBadge({ status, size = 'md', className = '' }: StatusBadgeProps) {
  const label = String(status ?? 'unknown')
  const sizing =
    size === 'sm'
      ? 'text-[10px] px-2 py-0.5 rounded-sm'
      : 'text-[10px] px-2.5 py-1 rounded-md'

  return (
    <span
      className={`inline-block font-mono tracking-wider whitespace-nowrap ${sizing} ${statusClassName(label)} ${className}`}
    >
      {label}
    </span>
  )
}

export default StatusBadge
