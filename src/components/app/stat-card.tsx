'use client'

/**
 * StatCard — the metric tile the dashboard uses, extracted so every page can
 * read a number the same way.
 *
 * The dashboard defined this inline (`src/app/page.tsx`). Other pages did not
 * have it at all, so they improvised: `/payouts` renders its totals as a row of
 * bare `font-mono` spans separated by pipe characters, `/finance` has its own
 * bordered blocks, and `/transactions` has none. Three ways to show a number in
 * one product.
 *
 * The markup, the entrance animation and the `text-[10px] font-mono
 * tracking-[0.2em] uppercase` label are lifted from the dashboard unchanged —
 * that page is the reference, not this file.
 */

import { motion, useReducedMotion } from 'framer-motion'

export interface StatCardProps {
  /** Small caps label above the value. */
  label: string
  /** Already formatted, e.g. `UGX 1.2M`. This component never formats money. */
  value: string
  /** Optional one-liner under the value. */
  sub?: string
  /** CSS colour for the value. Falls back to the inherited foreground. */
  accent?: string
  /** Stagger index; each card enters slightly after the one before it. */
  delay?: number
}

export function StatCard({ label, value, sub, accent, delay = 0 }: StatCardProps) {
  const reduced = useReducedMotion()

  return (
    <motion.div
      initial={reduced ? { opacity: 1 } : { opacity: 0, y: 30, scale: 0.95 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={
        reduced
          ? { duration: 0 }
          : { delay, duration: 0.5, ease: [0.22, 1, 0.36, 1] as const }
      }
      className="stat-card p-4 md:p-5 bg-card border border-border/50 rounded-xl"
    >
      <span className="text-[10px] font-mono tracking-[0.2em] text-muted-foreground uppercase">
        {label}
      </span>
      <motion.div
        initial={reduced ? { opacity: 1 } : { opacity: 0, x: -10 }}
        animate={{ opacity: 1, x: 0 }}
        transition={reduced ? { duration: 0 } : { delay: delay + 0.2, duration: 0.4 }}
        className="text-xl md:text-2xl font-black tracking-tight mt-1"
        style={accent ? { color: accent } : {}}
      >
        {value}
      </motion.div>
      {sub && (
        <span className="text-[10px] font-mono text-muted-foreground mt-1 block">{sub}</span>
      )}
    </motion.div>
  )
}

/** A responsive row of StatCards with consistent gaps. */
export function StatGrid({ children }: { children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-2 md:grid-cols-4 gap-3 md:gap-4">
      {children}
    </div>
  )
}

export default StatCard
