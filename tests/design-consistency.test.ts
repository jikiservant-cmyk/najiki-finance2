/**
 * Design consistency — the checks that stop the pages drifting apart again.
 *
 * The problem these guard against is not a crash. It is that the app was built
 * page by page, and each page re-implemented the frame by hand:
 *
 *   /transactions  pt-14, 3xl→4xl heading, its own footer with `border-foreground/5`
 *   /payouts       pt-14, 3xl→4xl heading, NO footer at all
 *   /finance       pt-14, 3xl→4xl heading, NO footer at all
 *   /webhooks      pt-14, 3xl→4xl heading, its own footer
 *   /messaging     pt-16, 4xl→6xl heading, its own footer, different wording
 *   /planner       a different frame: centred narrow column, `pt-20`
 *   /setup         no Navigation rendered, `container mx-auto`, `text-3xl font-bold`
 *
 * Six page frames for one product. Nothing caught it, because "looks like a
 * different app" is not a test failure.
 *
 * These are structural assertions over the source. They are deliberately not
 * snapshot tests: what must hold is that a page *uses the shared shell* and
 * does not *re-declare* the primitives the shell owns. That is the property
 * that makes the design consistent, and it survives any amount of restyling
 * inside the shell.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { REPO_ROOT } from './helpers/ts-load.ts'

const APP = path.join(REPO_ROOT, 'src', 'app')
const read = (p: string) => fs.readFileSync(p, 'utf8')

/** Every routed page, excluding the dashboard (the reference) and non-app routes. */
const PAGES = [
  'transactions',
  'payouts',
  'finance',
  'webhooks',
  'messaging',
  'planner',
  'setup',
] as const

const pageSource = (name: string) => read(path.join(APP, name, 'page.tsx'))

// ── Every page uses the one shell ───────────────────────────────────────────

test('every page renders through PageShell', () => {
  for (const name of PAGES) {
    const src = pageSource(name)
    assert.ok(
      src.includes('PageShell'),
      `${name} must render through PageShell — see src/components/app/page-shell.tsx`
    )
    assert.ok(
      /<PageShell[\s>]/.test(src),
      `${name} imports PageShell but never renders it`
    )
  }
})

test('no page re-implements the app frame', () => {
  // These are the pieces PageShell owns. A page that renders them itself has
  // started a second frame, which is exactly how the pages diverged.
  const FRAME_OWNERS = ['Navigation', 'FloatingGeometry', 'CursorTrail']

  for (const name of PAGES) {
    const src = pageSource(name)
    for (const symbol of FRAME_OWNERS) {
      assert.ok(
        !new RegExp(`<${symbol}\\s*/?>`).test(src),
        `${name} renders <${symbol}> directly; PageShell already does`
      )
    }
  }
})

test('no page hand-rolls the footer', () => {
  for (const name of PAGES) {
    const src = pageSource(name)
    assert.ok(
      !/<footer/.test(src),
      `${name} declares its own <footer>; PageShell owns the footer`
    )
  }
})

// ── The primitives are shared, not copied ──────────────────────────────────

test('the status colour map exists exactly once', () => {
  const appsDir = path.join(REPO_ROOT, 'src')
  const offenders: string[] = []

  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (!entry.name.endsWith('.tsx')) continue
      // `status-badge.tsx` is the one definition.
      if (entry.name === 'status-badge.tsx') continue
      const src = read(full)
      if (/const statusColors\s*[:=]/.test(src)) {
        // The dashboard is the historical reference and may keep its inline
        // map until it is migrated; nothing else may add a fourth copy.
        if (full.endsWith(path.join('src', 'app', 'page.tsx'))) continue
        offenders.push(path.relative(REPO_ROOT, full))
      }
    }
  }

  walk(appsDir)
  assert.deepEqual(offenders, [], `status colours are duplicated in: ${offenders.join(', ')}`)
})

test('StatusBadge defines a distinct chip for every status the models produce', () => {
  // Structural check on the source rather than an import: the module is TSX and
  // the test runner transpiles to CJS, which cannot parse JSX. What must hold is
  // that each real status has its own entry in the map.
  const badge = read(path.join(REPO_ROOT, 'src', 'components', 'app', 'status-badge.tsx'))

  const statuses = ['success', 'pending', 'processing', 'failed', 'expired', 'cancelled', 'ambiguous']
  for (const status of statuses) {
    assert.ok(
      new RegExp(`\\b${status}:\\s*['\"]`).test(badge),
      `StatusBadge must style "${status}" explicitly`
    )
  }

  // And a neutral fallback, so an unseen status never renders with no chip.
  assert.ok(badge.includes('FALLBACK'), 'an unknown status must fall back to a neutral chip')
  assert.ok(
    badge.includes('?? FALLBACK'),
    'statusClassName must actually use the fallback'
  )
})

// ── The shell is the dashboard's design, not a new one ─────────────────────

test('PageShell copies the dashboard frame rather than inventing one', () => {
  const shell = read(path.join(REPO_ROOT, 'src', 'components', 'app', 'page-shell.tsx'))

  // The dashboard's gutters and heading scale, verbatim.
  assert.ok(
    shell.includes('px-6 md:px-16 lg:px-24'),
    'the shell must use the dashboard gutters'
  )
  assert.ok(
    shell.includes('text-4xl md:text-6xl'),
    'the shell must use the dashboard heading scale'
  )
  assert.ok(
    shell.includes('tracking-[-0.03em]'),
    'the shell must use the dashboard heading tracking'
  )
  // The dashboard footer's tokens, and not the drift ones.
  assert.ok(shell.includes('border-border/30'), 'the shell footer must use border-border/30')
  assert.ok(
    !shell.includes('border-foreground/5'),
    'the shell must not use the drifted footer token'
  )
})

test('StatCard keeps the dashboard tile markup', () => {
  const card = read(path.join(REPO_ROOT, 'src', 'components', 'app', 'stat-card.tsx'))

  assert.ok(card.includes('stat-card'), 'the dashboard .stat-card class must be preserved')
  assert.ok(card.includes('bg-card'), 'the tile background must come from the theme token')
  assert.ok(card.includes('border-border/50'), 'the tile border must match the dashboard')
  assert.ok(card.includes('tracking-[0.2em]'), 'the small-caps label tracking must match')
  assert.ok(card.includes('text-xl md:text-2xl'), 'the value scale must match the dashboard')
})

// ── Accessibility ──────────────────────────────────────────────────────────

test('the shell honours prefers-reduced-motion', () => {
  const shell = read(path.join(REPO_ROOT, 'src', 'components', 'app', 'page-shell.tsx'))
  assert.ok(
    shell.includes('useReducedMotion'),
    'decorative motion must be suppressible — see the a11y note in the component header'
  )
})

// ── No page re-declares a card vocabulary ───────────────────────────────────
//
// `/finance` had invented a second card style — `border-foreground/10
// bg-card/60`, square, used seven times — inside a shell whose cards are
// `bg-card border border-border/50 rounded-xl`. Soft frame, hard-edged
// internals: the page read as a different product even after it was moved onto
// the shared shell.
//
// These assertions are about the *tokens*, because that is what drifted. A page
// is free to lay its content out however it needs; it is not free to invent a
// third card or a fourth heading label.

test('no page re-declares a card style outside Panel', () => {
  const offenders: string[] = []

  for (const name of PAGES) {
    const src = pageSource(name)
    // The square variant that drifted on /finance.
    if (src.includes('bg-card/60')) offenders.push(`${name}: bg-card/60`)
    // A bordered surface that is not the shared Panel.
    const squareBorder = /className="[^"]*border border-foreground\/10[^"]*"/
    if (squareBorder.test(src)) offenders.push(`${name}: border-foreground/10 box`)
  }

  assert.deepEqual(offenders, [], `cards must come from Panel: ${offenders.join(', ')}`)
})

test('no page double-applies the shell gutters', () => {
  // PageShell already wraps content in `px-6 md:px-16 lg:px-24`. A page that
  // repeats it on an inner div gets doubled padding, which is what /finance did
  // in seven places after it was first moved onto the shell.
  const offenders: string[] = []

  for (const name of PAGES) {
    const src = pageSource(name)
    if (src.includes('px-6 md:px-16 lg:px-24')) offenders.push(name)
  }

  assert.deepEqual(offenders, [], `PageShell owns the gutters: ${offenders.join(', ')}`)
})

test('section headings use the one label style', () => {
  // The app's section label is `text-[10px] font-mono tracking-[0.2em]
  // uppercase`. `/finance` was using `tracking-widest` at `text-xs`, which is
  // visibly wider and larger than every other label in the product.
  const offenders: string[] = []

  for (const name of PAGES) {
    const src = pageSource(name)
    if (src.includes('tracking-widest')) offenders.push(name)
  }

  assert.deepEqual(
    offenders,
    [],
    `use tracking-[0.2em] for labels, not tracking-widest: ${offenders.join(', ')}`
  )
})

test('Panel and StatCard agree on the dashboard card tokens', () => {
  const panel = read(path.join(REPO_ROOT, 'src', 'components', 'app', 'panel.tsx'))
  const card = read(path.join(REPO_ROOT, 'src', 'components', 'app', 'stat-card.tsx'))

  for (const [name, src] of [
    ['Panel', panel],
    ['StatCard', card],
  ] as const) {
    assert.ok(src.includes('bg-card'), `${name} must use the bg-card token`)
    assert.ok(src.includes('border-border/50'), `${name} must use the dashboard border token`)
    assert.ok(src.includes('rounded-xl'), `${name} must use the dashboard radius`)
  }
})
