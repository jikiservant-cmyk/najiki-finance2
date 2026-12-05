'use client'

import { useState, useMemo, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { createClient, isBrowserSupabaseConfigured } from '@/lib/supabase-client'
import { getFriendlyAuthErrorMessage } from '@/lib/supabase-config'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardDescription, CardHeader, CardTitle, CardFooter } from '@/components/ui/card'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Loader2, AlertCircle, Info } from 'lucide-react'
import { FloatingGeometry } from '@/components/app/floating-geometry'
import { BrandMark } from '@/components/app/brand-mark'

export default function LoginPage() {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [isConfigured, setIsConfigured] = useState(true)

  const router = useRouter()
  const supabase = useMemo(() => createClient(), [])

  useEffect(() => {
    setIsConfigured(isBrowserSupabaseConfigured())
  }, [])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setLoading(true)
    setError(null)

    if (!isBrowserSupabaseConfigured()) {
      setError(
        'Supabase Auth is not configured. Please configure NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY in your .env file.'
      )
      setLoading(false)
      return
    }

    try {
      const { error: signInError } = await supabase.auth.signInWithPassword({
        email,
        password,
      })

      if (signInError) {
        throw new Error(signInError.message)
      }

      router.refresh()
      router.push('/')
    } catch (err) {
      const friendlyMessage = getFriendlyAuthErrorMessage(
        err,
        process.env.NEXT_PUBLIC_SUPABASE_URL
      )
      setError(friendlyMessage)
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="relative min-h-screen flex items-center justify-center overflow-hidden bg-background px-4 py-8">
      {/* Same drifting currency symbols the dashboard uses, so signing in feels
          like arriving at the app rather than at a separate screen. */}
      <FloatingGeometry />

      {/* A soft emerald wash. This exists to give the card something to be
          translucent *against* — a semi-transparent panel over a flat colour
          looks identical to an opaque one. */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-0 bg-[radial-gradient(ellipse_at_50%_0%,oklch(0.72_0.19_155/0.20),transparent_62%)]"
      />

      <Card
        className={[
          // 34%: the panel is now unmistakably glass — the wash reads through it
          // and the drifting symbols are visible behind the form. Kept off the
          // floor at 30% because below that the field edges and the helper text
          // start competing with the background instead of sitting on top of it.
          // The blur stays, which is what keeps the text legible at this opacity:
          // it softens what is behind the card rather than hiding it.
          'relative z-10 w-full max-w-md',
          'bg-card/34 backdrop-blur-md backdrop-saturate-150',
          // No outline. `border-0` cancels the border Card applies in its own
          // base classes, and dropping the inset ring removes the hairline that
          // was tracing the edge. The depth now comes only from the shadow, so
          // the panel reads as a lit surface floating over the wash rather than
          // a box drawn on top of it.
          'border-0 ring-0 shadow-2xl shadow-black/50',
        ].join(' ')}
      >
        <CardHeader className="text-center">
          <div className="flex items-center justify-center mb-4">
            <BrandMark animated className="h-14 w-14" />
          </div>
          <CardTitle className="text-2xl font-bold">Na&apos;jiki Finance</CardTitle>
          <CardDescription>
            Sign in to access the payment and messaging gateway
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {!isConfigured && (
            <Alert className="border-amber-500/30 bg-amber-500/10 text-amber-200">
              <Info className="h-4 w-4 text-amber-400" />
              <AlertTitle className="text-amber-300 font-semibold text-xs tracking-wider uppercase">
                Supabase Auth Not Configured
              </AlertTitle>
              <AlertDescription className="text-xs text-amber-200/90 mt-1">
                <code>NEXT_PUBLIC_SUPABASE_URL</code> and <code>NEXT_PUBLIC_SUPABASE_ANON_KEY</code> are missing or set to placeholder values.
              </AlertDescription>
            </Alert>
          )}

          {error && (
            <Alert variant="destructive">
              <AlertCircle className="h-4 w-4" />
              <AlertTitle className="text-xs font-semibold uppercase tracking-wider">
                Authentication Error
              </AlertTitle>
              <AlertDescription className="text-xs mt-1 leading-relaxed whitespace-pre-wrap">
                {error}
              </AlertDescription>
            </Alert>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="email">Email</Label>
              <Input
                id="email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                placeholder="admin@example.com"
                disabled={loading}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="password">Password</Label>
              <Input
                id="password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                placeholder="••••••••"
                disabled={loading}
              />
            </div>
            <Button type="submit" className="w-full" disabled={loading}>
              {loading ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Signing in...
                </>
              ) : (
                'Sign In'
              )}
            </Button>
          </form>
        </CardContent>
        <CardFooter className="justify-center border-0 pt-1">
          <p className="text-[11px] text-muted-foreground font-mono text-center">
            Na&apos;jiki Finance v0.2.0 • Unified Gateway
          </p>
        </CardFooter>
      </Card>
    </div>
  )
}
