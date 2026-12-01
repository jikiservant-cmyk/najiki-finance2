/**
 * The debug connectivity probe is the one route that can make a stranger's phone
 * ring, so its guards are asserted rather than trusted.
 *
 * A successful call to `/api/debug/livepay-ping` sends a real mobile-money
 * collect request — the destination phone gets a genuine USSD PIN prompt for a
 * real amount. That is a charge trigger, and it previously had three holes:
 *
 *   1. it accepted `?apiKey=<partner key>`, so a credential could be pasted into
 *      a URL (logging it in access logs, history and `Referer` headers), and
 *      **any** application key could invoke it;
 *   2. it charged on a bare GET, so a link preview or a typo fired a PIN prompt;
 *   3. it returned `error.stack` on failure, describing the internals to
 *      whoever probed it.
 *
 * These tests read the route source. That is deliberate: the properties are
 * about *absence* (no query-string key, no stack, no partner-key path), and an
 * absence is exactly what a runtime test cannot assert against a handler that
 * would need a database to run. A source assertion fails loudly if any of them
 * is reintroduced.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const ROUTE = path.resolve(import.meta.dirname, '..', 'src', 'app', 'api', 'debug', 'livepay-ping', 'route.ts')
const source = fs.readFileSync(ROUTE, 'utf8')

test('a partner API key in the query string is not an authentication path', () => {
  assert.equal(
    /searchParams\.get\(\s*['"]apiKey['"]\s*\)/.test(source),
    false,
    '?apiKey= must never authenticate — the key is written to logs, history and Referer headers'
  )
  assert.equal(
    /findApplicationByApiKey/.test(source),
    false,
    'a partner key must not be able to trigger a charge on a customer phone'
  )
})

test('the probe is super-admin only', () => {
  assert.match(source, /await requireSuperAdmin\(\)/, 'must require a super-admin session')
})

test('sending money is opt-in, so a bare GET cannot fire a PIN prompt', () => {
  assert.match(
    source,
    /searchParams\.get\(\s*['"]send['"]\s*\)\s*===\s*['"]true['"]/,
    'collect-money must require an explicit &send=true'
  )
})

test('a dry run is the default branch, so a mistyped URL charges nobody', () => {
  // The early return for the non-send path has to come before initiatePayment.
  const dryRunIndex = source.indexOf('if (!shouldSend)')
  const sendIndex = source.indexOf('initiatePayment')
  assert.ok(dryRunIndex > -1, 'dry-run branch must exist')
  assert.ok(sendIndex > -1, 'live send must still exist for deliberate use')
  assert.ok(
    dryRunIndex < sendIndex,
    'the dry-run return must precede initiatePayment, or a default call still charges'
  )
})

test('error responses never leak a stack trace', () => {
  assert.equal(/stack:\s*(error|err)/.test(source), false, 'returning a stack tells an attacker the internals')
  assert.match(source, /correlationId/, 'errors should carry a correlation id for the server log instead')
})
