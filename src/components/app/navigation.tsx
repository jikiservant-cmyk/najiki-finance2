'use client'

import { useState, useMemo } from 'react'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { motion, AnimatePresence } from 'framer-motion'
import { createClient } from '@/lib/supabase-client'
import { LogOut } from 'lucide-react'
import { Button } from '@/components/ui/button'

const navItems = [
  { href: '/', label: 'Dashboard' },
  { href: '/messaging', label: 'Messaging' },
  { href: '/transactions', label: 'Transactions' },
  { href: '/payouts', label: 'Withdrawals' },
  { href: '/finance', label: 'Finance' },
  { href: '/planner', label: 'Planner' },
  { href: '/webhooks', label: 'Webhooks' },
  { href: '/setup', label: 'Setup' },
]

export function Navigation() {
  const pathname = usePathname()
  const router = useRouter()
  const [menuOpen, setMenuOpen] = useState(false)
  const supabase = useMemo(() => createClient(), [])

  const handleLogout = async () => {
    document.cookie = 'dev_session=; path=/; max-age=0; SameSite=Lax'
    await supabase.auth.signOut()
    router.refresh()
    router.push('/login')
  }

  return (
    <>
      <motion.nav
        initial={{ y: -60 }}
        animate={{ y: 0 }}
        transition={{ delay: 0.2, duration: 0.6, ease: [0.22, 1, 0.36, 1] }}
        className="fixed top-0 left-0 right-0 z-50 bg-background/80 backdrop-blur-xl border-b border-border/50"
      >
        <div className="flex items-center justify-between px-6 md:px-16 lg:px-24 h-16">
          <Link href="/" className="group flex items-center gap-2">
            <motion.div
              initial={{ scale: 0, rotate: -180 }}
              animate={{ scale: 1, rotate: 0 }}
              transition={{ delay: 0.4, duration: 0.5, type: 'spring', stiffness: 200 }}
              className="w-8 h-8 rounded-lg bg-primary/15 border border-primary/30 flex items-center justify-center p-1.5"
            >
              {/* The app mark, cut down to what survives at 20px. Same sprout and
                  same coin as the installed icon, so the tab, the header and the
                  home screen show one identity rather than three. */}
              <svg viewBox="0 0 100 100" fill="none" className="w-full h-full" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
              <circle cx="50" cy="48" r="27" fill="#37aee6" />
              <g transform="rotate(-20 50 48)">
                <ellipse cx="50" cy="48" rx="42" ry="15" fill="none" stroke="#a8dd35" strokeWidth="2.6" />
              </g>
              <circle cx="17" cy="60" r="3.4" fill="#a8dd35" />
              <circle cx="84" cy="33" r="3.4" fill="#a8dd35" />
              <circle cx="40" cy="49" r="10.5" fill="#ffffff" />
              <circle cx="60" cy="49" r="10.5" fill="#ffffff" />
              <circle cx="41.5" cy="50.5" r="5.6" fill="#0c2033" />
              <circle cx="61.5" cy="50.5" r="5.6" fill="#0c2033" />
              <circle cx="39.6" cy="47.5" r="2" fill="#ffffff" />
              <circle cx="59.6" cy="47.5" r="2" fill="#ffffff" />
            </svg>
            </motion.div>
            <motion.span
              initial={{ opacity: 0, x: -10 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ delay: 0.6, duration: 0.4 }}
              className="text-sm font-black tracking-tight group-hover:text-primary transition-colors"
            >
              Na&apos;jiki<span className="text-primary"> Tech</span>
            </motion.span>
          </Link>

          <div className="hidden md:flex items-center gap-1">
            {navItems.map((item, i) => (
              <motion.div
                key={item.href}
                initial={{ opacity: 0, y: -10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.7 + i * 0.08 }}
              >
                <Link
                  href={item.href}
                  className={`relative px-4 py-2 text-[11px] font-mono tracking-[0.15em] uppercase transition-all rounded-md ${
                    pathname === item.href
                      ? 'text-primary bg-primary/10'
                      : 'text-muted-foreground hover:text-foreground hover:bg-foreground/5'
                  }`}
                >
                  {item.label}
                  {pathname === item.href && (
                    <motion.div
                      layoutId="nav-active"
                      className="absolute bottom-0 left-2 right-2 h-0.5 bg-primary rounded-full"
                      transition={{ type: 'spring', stiffness: 300, damping: 30 }}
                    />
                  )}
                </Link>
              </motion.div>
            ))}
          </div>

          <div className="hidden md:flex items-center gap-3">
            <div className="w-2 h-2 rounded-full bg-emerald-400 pulse-live" />
            <span className="text-[10px] font-mono text-muted-foreground">Live</span>
            <Button variant="ghost" size="sm" onClick={handleLogout} className="flex items-center gap-2">
              <LogOut className="w-4 h-4" />
              <span className="text-[10px] font-mono tracking-[0.15em] uppercase">Logout</span>
            </Button>
          </div>

          <div className="md:hidden flex items-center gap-2">
            <Button variant="ghost" size="sm" onClick={handleLogout}>
              <LogOut className="w-4 h-4" />
            </Button>
            <button
              onClick={() => setMenuOpen(!menuOpen)}
              className="flex flex-col gap-1.5 w-6"
            >
              <motion.span animate={menuOpen ? { rotate: 45, y: 5 } : { rotate: 0, y: 0 }} className="h-px bg-foreground/70 w-full origin-center" />
              <motion.span animate={menuOpen ? { opacity: 0 } : { opacity: 1 }} className="h-px bg-foreground/70 w-full" />
              <motion.span animate={menuOpen ? { rotate: -45, y: -5 } : { rotate: 0, y: 0 }} className="h-px bg-foreground/70 w-full origin-center" />
            </button>
          </div>
        </div>
      </motion.nav>

      <AnimatePresence>
        {menuOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-40 bg-background/95 backdrop-blur-xl flex items-center justify-center md:hidden"
          >
            <div className="flex flex-col items-center gap-8">
              {navItems.map((item, i) => (
                <motion.div
                  key={item.href}
                  initial={{ opacity: 0, y: 20 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: i * 0.1 }}
                >
                  <Link
                    href={item.href}
                    onClick={() => setMenuOpen(false)}
                    className={`text-3xl font-black tracking-tight transition-colors ${
                      pathname === item.href ? 'text-primary' : 'text-foreground/50'
                    }`}
                  >
                    {item.label}
                  </Link>
                </motion.div>
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  )
}
