'use client'

/**
 * PageShell — the one page frame the whole app uses.
 *
 * Why this exists
 * ---------------
 * The dashboard (`/`) carried the app's real visual language: a kinetic hero
 * heading, `FloatingGeometry` and `CursorTrail` behind the content, wide
 * `px-6 md:px-16 lg:px-24` gutters, and a thin mono footer. Every other page
 * re-implemented that frame by hand, so it drifted:
 *
 *   /              min-h-screen, pt-16, 4xl→6xl hero, geometry, footer
 *   /transactions  min-h-screen, pt-14, 3xl→4xl hero, footer
 *   /payouts       min-h-screen, pt-14, 3xl→4xl hero, NO footer
 *   /finance       min-h-screen, pt-14, 3xl→4xl hero, NO footer
 *   /webhooks      min-h-screen, pt-14, 3xl→4xl hero, footer
 *   /messaging     min-h-screen, pt-16, 4xl→6xl hero, footer
 *   /planner       a different frame entirely: centred narrow column, pt-20
 *   /setup         no Navigation at all, `container mx-auto`, `text-3xl`
 *
 * The result looked like several apps stitched together. This component is the
 * single definition, so a page cannot drift: it gets the same background
 * layers, the same gutters, the same heading scale, the same footer — and the
 * only thing a page chooses is its own title and content.
 *
 * The dashboard's exact markup was the source of truth; nothing here is a new
 * invention. `px-6 md:px-16 lg:px-24` and `text-4xl md:text-6xl` are copied
 * from it deliberately.
 *
 * Accessibility
 * -------------
 * The animation is decoration, not meaning, so it is suppressed under
 * `prefers-reduced-motion` — framer-motion's `useReducedMotion` collapses the
 * transition to instant rather than removing the element.
 */

import { motion, useReducedMotion } from 'framer-motion'
import { Navigation } from '@/components/app/navigation'
import { CursorTrail } from '@/components/app/cursor-trail'
import { FloatingGeometry } from '@/components/app/floating-geometry'
import type { ReactNode } from 'react'

export interface PageShellProps {
  /** The last word of the heading, rendered in the primary colour. */
  title: string
  /** Rendered as the second line of the heading, in the primary colour. */
  highlight?: string
  /** One line under the heading. Keep it short — it wraps at `max-w-2xl`. */
  subtitle?: string
  /** Actions pinned to the right of the heading on wide viewports. */
  actions?: ReactNode
  children: ReactNode

  /**
   * Suppress the background geometry.
   *
   * Only for pages where the decoration would sit over dense, high-contrast
   * content (a long form, a table that fills the viewport). Defaults to on.
   */
  plain?: boolean

  /**
   * Use a narrow centred column instead of the wide layout.
   *
   * `/planner` is a single-column reading surface, and stretching it to
   * `lg:px-24` would make its line lengths unusable. This keeps the shared
   * frame (navigation, background, footer, heading scale) while honouring the
   * different measure. It is the exception, not a second default.
   */
  measure?: 'wide' | 'narrow'
}

/** The dashboard's footer, verbatim in behaviour and styling. */
function ShellFooter() {
  return (
    <footer className="px-6 md:px-16 lg:px-24 py-6 border-t border-border/30 mt-8">
      <div className="flex items-center justify-between">
        <span className="text-[10px] font-mono text-muted-foreground">Na&apos;jiki Tech — Payment Service</span>
        <span className="text-[10px] font-mono text-muted-foreground">
          {new Date().getFullYear()}
        </span>
      </div>
    </footer>
  )
}

export function PageShell({
  title,
  highlight,
  subtitle,
  actions,
  children,
  plain = false,
  measure = 'wide',
}: PageShellProps) {
  const reduced = useReducedMotion()
  const narrow = measure === 'narrow'

  /** One transition, so every page's entrance feels like the same product. */
  const enter = reduced
    ? { initial: { opacity: 1 }, animate: { opacity: 1 }, transition: { duration: 0 } }
    : {
        initial: { opacity: 0 },
        animate: { opacity: 1 },
        transition: { duration: 0.4 },
      }

  const slideUp = reduced
    ? { initial: { y: 0 }, animate: { y: 0 }, transition: { duration: 0 } }
    : {
        initial: { y: 80 },
        animate: { y: 0 },
        transition: { delay: 0.3, duration: 0.8, ease: [0.22, 1, 0.36, 1] as const },
      }

  return (
    <main className="min-h-screen relative">
      {!plain && <FloatingGeometry />}
      <CursorTrail />
      <Navigation />

      <div className="pt-16">
        {/* Hero heading — the dashboard's kinetic type, at the dashboard's scale */}
        <div
          className={
            narrow
              ? 'px-4 sm:px-6 pt-8 pb-6'
              : 'px-6 md:px-16 lg:px-24 pt-8 pb-6'
          }
        >
          <motion.div {...enter}>
            <div className="flex flex-col md:flex-row md:items-end md:justify-between gap-4">
              <div className="min-w-0">
                <div className="overflow-hidden">
                  <motion.h1
                    {...slideUp}
                    className={
                      narrow
                        ? 'text-3xl md:text-4xl font-black tracking-[-0.03em]'
                        : 'text-4xl md:text-6xl font-black tracking-[-0.03em]'
                    }
                  >
                    {title}
                    {highlight && <span className="text-primary"> {highlight}</span>}
                  </motion.h1>
                </div>
                {subtitle && (
                  <motion.p
                    initial={reduced ? { opacity: 1 } : { opacity: 0 }}
                    animate={{ opacity: 1 }}
                    transition={reduced ? { duration: 0 } : { delay: 0.45, duration: 0.5 }}
                    className="text-sm text-foreground/40 mt-2 max-w-2xl"
                  >
                    {subtitle}
                  </motion.p>
                )}
              </div>
              {actions && (
                <motion.div
                  initial={reduced ? { opacity: 1 } : { opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={reduced ? { duration: 0 } : { delay: 0.35, duration: 0.4 }}
                  className="flex flex-wrap items-center gap-2 shrink-0"
                >
                  {actions}
                </motion.div>
              )}
            </div>
          </motion.div>
        </div>

        {/* Page content, in the same gutters as the heading */}
        <div className={narrow ? 'px-4 sm:px-6 pb-8' : 'px-6 md:px-16 lg:px-24 pb-8'}>
          {children}
        </div>
      </div>

      <ShellFooter />
    </main>
  )
}

export default PageShell
