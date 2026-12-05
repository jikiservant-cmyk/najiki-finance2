/**
 * The Na'jiki mark — a brain with big eyes, orbited by a lime ring.
 *
 * Deliberately has no `'use client'` and no hooks: the animation is pure CSS
 * (see the `nj-*` rules in globals.css), so this renders on the server and ships
 * zero JavaScript. That matters because it appears in the root layout, which
 * every page pays for.
 *
 * Before this existed the mark was pasted into three files by hand, which is why
 * a single brand change used to take three edits and could drift between them.
 *
 * The burst of life is in three details, each doing a different job:
 *   • the orbit carries a travelling highlight — the "technology" signal,
 *   • the eyes blink on an unhurried 6-second cycle — the "alive" signal,
 *   • the whole character drifts a couple of pixels — the "hand-placed" signal.
 * All three are disabled under `prefers-reduced-motion`.
 */

type BrandMarkProps = {
  className?: string
  /**
   * Turn on the orbit signal, the blink and the float. Off by default so a mark
   * used as a static asset (print, export, a dense table row) stays still.
   */
  animated?: boolean
  /** Accessible name. Omit to render the mark as decorative. */
  title?: string
}

export function BrandMark({ className, animated = false, title }: BrandMarkProps) {
  const classes = ['nj-mark', animated ? 'nj-mark--animated' : null, className]
    .filter(Boolean)
    .join(' ')

  return (
    <svg
      viewBox="0 0 100 100"
      fill="none"
      className={classes}
      xmlns="http://www.w3.org/2000/svg"
      role={title ? 'img' : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
    >
      <g className="nj-float">
        {/* orbit, behind the head so the ring passes around it */}
        <g transform="rotate(-20 50 48)">
          <ellipse
            cx="50"
            cy="48"
            rx="42"
            ry="15"
            fill="none"
            stroke="#a8dd35"
            strokeWidth="2.6"
          />
          {/* A separate dashed pass over the same ellipse. Animating its
              dash offset is what makes a spark appear to travel the ring. */}
          <ellipse
            className="nj-orbit-signal"
            cx="50"
            cy="48"
            rx="42"
            ry="15"
            fill="none"
            stroke="#e8ffa3"
            strokeWidth="2.6"
            strokeLinecap="round"
          />
        </g>

        {/* the head */}
        <circle cx="50" cy="48" r="27" fill="#37aee6" />
        <circle cx="50" cy="48" r="27" fill="none" stroke="#1c86bd" strokeWidth="1.4" opacity="0.55" />

        {/* orbit nodes, drawn over the head so the ring reads as circling it */}
        <circle cx="17" cy="60" r="3.4" fill="#a8dd35" />
        <circle cx="84" cy="33" r="3.4" fill="#a8dd35" />

        {/* eyes — grouped so one transform blinks both together */}
        <g className="nj-eyes">
          <circle cx="40" cy="49" r="10.5" fill="#ffffff" />
          <circle cx="60" cy="49" r="10.5" fill="#ffffff" />
          <circle cx="41.5" cy="50.5" r="5.6" fill="#0c2033" />
          <circle cx="61.5" cy="50.5" r="5.6" fill="#0c2033" />
          <circle cx="39.6" cy="47.5" r="2" fill="#ffffff" />
          <circle cx="59.6" cy="47.5" r="2" fill="#ffffff" />
        </g>
      </g>
    </svg>
  )
}
