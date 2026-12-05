'use client'

/**
 * Panel — the card container, matching the dashboard's vocabulary.
 *
 * The dashboard's cards are `bg-card border border-border/50 rounded-xl`. That
 * is the app's card language, and it is the only one anybody chose
 * deliberately.
 *
 * `/finance` had invented a second, conflicting one: `border-foreground/10
 * bg-card/60` with square corners, used seven times. Sitting next to a shell
 * that rounds its corners, the page read as a different product — soft frame,
 * hard-edged internals.
 *
 * This exists so a page cannot invent a third. `rounded-xl` and
 * `border-border/50` are not configurable: `tests/design-consistency.test.ts`
 * asserts no page reintroduces the square variant.
 *
 * `title` renders in the dashboard's small-caps mono label style
 * (`text-[10px] font-mono tracking-[0.2em] uppercase`), which is what every
 * section header in the app should look like.
 */

import type { ReactNode } from 'react'

export interface PanelProps {
  /** Small-caps section label. Omit for a bare container. */
  title?: string
  /** Optional caption under the title, or a meta line beside it. */
  description?: ReactNode
  /** Right-aligned content in the header (a legend, a badge, a control). */
  aside?: ReactNode
  /** `padded` for prose and small content, `flush` for tables that fill it. */
  padding?: 'padded' | 'flush'
  /** Tighter padding, for dense metric rows. */
  dense?: boolean
  className?: string
  children: ReactNode
}

export function Panel({
  title,
  description,
  aside,
  padding = 'padded',
  dense = false,
  className = '',
  children,
}: PanelProps) {
  const hasHeader = Boolean(title || aside)

  return (
    <section
      className={`bg-card border border-border/50 rounded-xl overflow-hidden ${className}`}
    >
      {hasHeader && (
        <header
          className={`flex items-start justify-between gap-3 ${
            dense ? 'px-4 pt-4' : 'px-4 md:px-5 pt-4 md:pt-5'
          }`}
        >
          <div className="min-w-0">
            {title && (
              <h2 className="text-[10px] font-mono tracking-[0.2em] uppercase text-muted-foreground">
                {title}
              </h2>
            )}
            {description && (
              <p className="text-[11px] font-mono text-muted-foreground/70 mt-1.5 leading-relaxed">
                {description}
              </p>
            )}
          </div>
          {aside && <div className="shrink-0">{aside}</div>}
        </header>
      )}

      <div
        className={
          padding === 'flush'
            ? ''
            : dense
              ? 'px-4 py-3'
              : `px-4 md:px-5 ${hasHeader ? 'pt-3' : 'pt-4 md:pt-5'} pb-4 md:pb-5`
        }
      >
        {children}
      </div>
    </section>
  )
}

/**
 * The value line inside a Panel — the dashboard's `text-2xl font-black`
 * treatment, as opposed to `/finance`'s `font-mono text-3xl`.
 */
export function PanelValue({
  value,
  tone,
  loading = false,
  size = 'md',
}: {
  value: ReactNode
  tone?: string
  loading?: boolean
  size?: 'sm' | 'md' | 'lg'
}) {
  const scale =
    size === 'lg'
      ? 'text-2xl md:text-3xl'
      : size === 'sm'
        ? 'text-lg md:text-xl'
        : 'text-xl md:text-2xl'

  return (
    <div className={`${scale} font-black tracking-tight tabular-nums ${tone ?? ''}`}>
      {loading ? '…' : value}
    </div>
  )
}

export default Panel
