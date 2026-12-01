import { createServerClient, type CookieOptions } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'
import { isSupabaseConfigured } from '@/lib/supabase-config'
import { allowInsecureDevAuth } from '@/lib/dev-auth'

/**
 * Routes that are reachable without a dashboard session.
 * Everything else requires an authenticated Supabase user.
 */
const PUBLIC_ROUTES = ['/login', '/offline']

/**
 * Build a NextResponse that carries the (possibly refreshed) request headers.
 */
function nextWithHeaders(request: NextRequest) {
  return NextResponse.next({
    request: { headers: request.headers },
  })
}

/**
 * FAIL-CLOSED helper.
 *
 * Previously the catch block returned the *unauthenticated* pass-through
 * response, which meant any error thrown during the auth check (Supabase
 * outage, TLS error, malformed cookie, network timeout) turned into a full
 * authentication bypass for both pages and API routes.
 *
 * We now deny by default and only ever allow a request through once we have
 * positively confirmed there is no session AND the route is public.
 */
function denyRequest(request: NextRequest) {
  if (request.nextUrl.pathname.startsWith('/api/')) {
    return NextResponse.json({ error: 'Authentication service unavailable' }, { status: 503 })
  }
  // Redirect page requests to the login screen rather than leaking a 500 page.
  const loginUrl = new URL('/login', request.url)
  return NextResponse.redirect(loginUrl)
}

export async function middleware(request: NextRequest) {
  let response = nextWithHeaders(request)

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY

  if (!isSupabaseConfigured(supabaseUrl, supabaseKey)) {
    // Auth is not configured. Never expose the dashboard in this state.
    if (process.env.NODE_ENV === 'production') {
      console.error('[Middleware] Supabase auth is not configured (fail-closed)')
      return NextResponse.json({ error: 'Auth not configured' }, { status: 500 })
    }
    if (allowInsecureDevAuth(process.env.NODE_ENV, process.env.ALLOW_INSECURE_DEV_AUTH)) {
      console.warn('[Middleware] Explicit insecure local dev auth is enabled')
      return response
    }
    if (PUBLIC_ROUTES.includes(request.nextUrl.pathname)) return response
    if (request.nextUrl.pathname.startsWith('/api/')) {
      return NextResponse.json({ error: 'Auth not configured' }, { status: 503 })
    }
    return NextResponse.redirect(new URL('/login', request.url))
  }

  // Cookies must only carry the Secure flag when actually served over HTTPS,
  // otherwise sessions silently fail to persist on plain-HTTP deployments.
  const isProduction = process.env.NODE_ENV === 'production'

  try {
    const supabase = createServerClient(supabaseUrl!, supabaseKey!, {
      cookies: {
        get(name: string) {
          return request.cookies.get(name)?.value
        },
        set(name: string, value: string, options: CookieOptions) {
          const cookieOptions = {
            ...options,
            sameSite: 'lax' as const,
            secure: isProduction,
          }
          request.cookies.set({ name, value, ...cookieOptions })
          response = nextWithHeaders(request)
          response.cookies.set({ name, value, ...cookieOptions })
        },
        remove(name: string, options: CookieOptions) {
          const cookieOptions = {
            ...options,
            sameSite: 'lax' as const,
            secure: isProduction,
          }
          request.cookies.set({ name, value: '', ...cookieOptions })
          response = nextWithHeaders(request)
          response.cookies.set({ name, value: '', ...cookieOptions })
        },
      },
    })

    const {
      data: { user },
    } = await supabase.auth.getUser()

    if (PUBLIC_ROUTES.includes(request.nextUrl.pathname)) {
      if (user && request.nextUrl.pathname === '/login') {
        return NextResponse.redirect(new URL('/', request.url))
      }
      return response
    }

    if (!user) {
      if (request.nextUrl.pathname.startsWith('/api/')) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
      }
      return NextResponse.redirect(new URL('/login', request.url))
    }

    return response
  } catch (err) {
    // FAIL CLOSED — see denyRequest() doc comment. Do not return `response`.
    console.error('[Middleware] Auth check failed — denying request (fail-closed):', err)
    return denyRequest(request)
  }
}

export const config = {
  /**
   * Machine-to-machine endpoints listed here authenticate themselves via
   * signature verification (webhooks) or a shared secret (cron / QStash) and
   * must stay reachable without a browser session.
   */
  matcher: [
    // Machine-to-machine paths are prefixed with a trailing slash so that a
    // future route such as /api/payments-admin cannot accidentally inherit the
    // public exemption (the previous patterns matched any prefix, e.g.
    // `api/cron` also exempted `api/crons-anything`).
    // `api/payments/intent` is the legacy SACCO alias for `api/payments` — it
    // is listed explicitly so a future matcher change cannot accidentally move
    // deposit traffic behind the Supabase session gate and re-introduce the
    // HTML 500 that surfaced as "NaJiki gateway error (Status 500)".
    //
    // `api/messaging/sms/` is the partner-facing per-message status read. It
    // authenticates with an API key like `api/messaging/send`, so it must be
    // reachable without a Supabase session; otherwise the partner receives a
    // login redirect instead of JSON — the same class of failure that hid the
    // Africa's Talking delivery-report route behind a permanent 401. The
    // trailing slash keeps `/api/messaging/sms-admin` out of the exemption.
    // `api/payouts` (the disbursement mirror of `api/payments`) authenticates
    // with the same partner API key and must be reachable without a Supabase
    // session for exactly the reason `api/payments` is: a login redirect instead
    // of JSON is what surfaced to partners as "NaJiki gateway error (500)".
    // The trailing slash keeps a future `/api/payouts-admin` out of the
    // exemption, and the bare path is listed explicitly for GET /api/payouts.
    '/((?!_next/static|_next/image|favicon.ico|manifest.json|manifest.webmanifest|sw.js|icons|logo.svg|robots.txt|api/webhooks/|api/cron/|api/qstash/|api/payments/|api/payments$|api/payments/intent|api/payouts/|api/payouts$|api/payouts/intent|api/messaging/send|api/messaging/callback|api/messaging/sms/|api/health).*)',
  ],
}
