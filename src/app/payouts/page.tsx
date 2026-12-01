'use client'

import { useCallback, useEffect, useState } from 'react'
import { Navigation } from '@/components/app/navigation'
import { FloatingGeometry } from '@/components/app/floating-geometry'
import { CursorTrail } from '@/components/app/cursor-trail'

interface WalletRow {
  walletId: string
  tenantCode: string | null
  tenantName: string | null
  applicationCode: string | null
  appCode: string
  currency: string
  balance: number
  balanceMinor: string
  updatedAt: string
}

interface PayoutRow {
  payoutId: string
  reference: string
  status: string
  amount: number
  currency: string
  phoneNumber: string | null
  tenantCode: string | null
  tenantName: string | null
  applicationCode: string | null
  providerCode: string | null
  externalEntityId: string | null
  providerPayoutId: string | null
  ambiguous: boolean
  fundingStatus: 'backed' | 'unbacked'
  failureReason: string | null
  createdAt: string
  completedAt: string | null
}

interface PayoutDashboardData {
  currency: string
  wallets: WalletRow[]
  payouts: PayoutRow[]
  statusCounts: Record<string, number>
  totalPaidOut: number
  unbackedPayoutCount: number
  ambiguousPayoutCount: number
}

const fmt = (n: number | undefined | null, currency = 'UGX') => {
  if (typeof n !== 'number' || isNaN(n)) return `${currency} 0`
  if (Math.abs(n) >= 1_000_000) return `${currency} ${(n / 1_000_000).toFixed(2)}M`
  return `${currency} ${n.toLocaleString()}`
}

const fmtDate = (d: string | Date | undefined | null) => {
  if (!d) return '—'
  const date = new Date(d)
  if (isNaN(date.getTime())) return '—'
  return (
    date.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) +
    ' ' +
    date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  )
}

const statusColors: Record<string, string> = {
  success: 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/20',
  pending: 'bg-amber-500/15 text-amber-400 border border-amber-500/20',
  processing: 'bg-sky-500/15 text-sky-400 border border-sky-500/20',
  failed: 'bg-red-500/15 text-red-400 border border-red-500/20',
}

export default function PayoutsPage() {
  const [data, setData] = useState<PayoutDashboardData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [filterStatus, setFilterStatus] = useState('ALL')

  const load = useCallback(() => {
    setLoading(true)
    fetch('/api/dashboard/payouts')
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        return r.json()
      })
      .then((d: PayoutDashboardData) => {
        setData(d)
        setError(null)
        setLoading(false)
      })
      .catch((e) => {
        setError(e instanceof Error ? e.message : 'Could not load withdrawals')
        setLoading(false)
      })
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const payouts = Array.isArray(data?.payouts) ? data!.payouts : []
  const filtered = payouts.filter((p) => filterStatus === 'ALL' || p.status === filterStatus)
  const totalFiltered = filtered.reduce((sum, p) => sum + p.amount, 0)
  const currency = data?.currency ?? 'UGX'

  return (
    <main className="min-h-screen relative">
      <FloatingGeometry />
      <CursorTrail />
      <Navigation />
      <div className="pt-14">
        <div className="px-6 md:px-16 lg:px-24 pt-8 pb-4">
          <div className="flex flex-col md:flex-row md:items-end md:justify-between gap-4">
            <div>
              <h1 className="text-3xl md:text-4xl font-black tracking-tight">Withdrawals</h1>
              <p className="text-sm text-foreground/40 mt-1">
                Send-money requests and the tenant wallets they were paid out of
              </p>
            </div>
            <div className="flex flex-wrap gap-4 text-sm font-mono">
              <span className="text-foreground/40">{filtered.length} results</span>
              <span className="text-foreground/20">|</span>
              <span className="text-accent/70">{fmt(totalFiltered, currency)}</span>
              <span className="text-foreground/20">|</span>
              <span className="text-green-400/70">{data?.statusCounts?.success ?? 0} paid out</span>
              <button
                onClick={load}
                className="text-foreground/50 hover:text-accent underline underline-offset-4"
                type="button"
              >
                refresh
              </button>
            </div>
          </div>
        </div>

        {(error || (data && (data.unbackedPayoutCount > 0 || data.ambiguousPayoutCount > 0))) && (
          <div className="px-6 md:px-16 lg:px-24 py-2 space-y-2">
            {error && (
              <div className="border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-300 font-mono">
                Could not load withdrawals: {error}
              </div>
            )}
            {data && data.ambiguousPayoutCount > 0 && (
              <div className="border border-sky-500/30 bg-sky-500/10 px-4 py-3 text-sm text-sky-200 font-mono">
                {data.ambiguousPayoutCount} withdrawal(s) may have moved money but are not confirmed yet.
                They reconcile automatically — do not retry them.
              </div>
            )}
            {data && data.unbackedPayoutCount > 0 && (
              <div className="border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-200 font-mono">
                {data.unbackedPayoutCount} withdrawal(s) were paid out of a wallet with no recorded
                collections (PAYOUT_LEDGER_MODE=shadow). Those balances are not fully verifiable.
              </div>
            )}
          </div>
        )}

        <div className="px-6 md:px-16 lg:px-24 py-4">
          <div className="flex flex-wrap gap-3">
            <select
              value={filterStatus}
              onChange={(e) => setFilterStatus(e.target.value)}
              className="bg-card border border-foreground/10 px-3 py-2 text-xs font-mono text-foreground/60 focus:border-accent focus:outline-none"
            >
              <option value="ALL">ALL STATUSES</option>
              {['pending', 'processing', 'success', 'failed'].map((s) => (
                <option key={s} value={s}>
                  {s.toUpperCase()}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Wallet balances */}
        <div className="px-6 md:px-16 lg:px-24 py-4">
          <h2 className="text-xs font-mono uppercase tracking-widest text-foreground/40 mb-3">
            Tenant wallets
          </h2>
          {loading && <p className="text-sm text-foreground/40 font-mono">loading…</p>}
          {!loading && (data?.wallets?.length ?? 0) === 0 && (
            <p className="text-sm text-foreground/40 font-mono">
              No wallet balances recorded yet — wallets open when a collection settles or a withdrawal is paid.
            </p>
          )}
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
            {(data?.wallets ?? []).map((wallet) => (
              <div key={wallet.walletId} className="border border-foreground/10 bg-card/60 p-4">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-sm font-semibold truncate">
                    {wallet.tenantName ?? wallet.tenantCode ?? 'Tenant'}
                  </span>
                  <span className="text-[10px] font-mono uppercase text-foreground/40">
                    {wallet.applicationCode ?? wallet.appCode}
                  </span>
                </div>
                <div
                  className={`mt-2 text-2xl font-mono ${
                    wallet.balance < 0 ? 'text-red-400' : 'text-emerald-400'
                  }`}
                >
                  {fmt(wallet.balance, wallet.currency)}
                </div>
                <div className="mt-1 text-[10px] font-mono text-foreground/30">
                  {wallet.balanceMinor} minor · updated {fmtDate(wallet.updatedAt)}
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Withdrawals */}
        <div className="px-6 md:px-16 lg:px-24 py-4 pb-24">
          <h2 className="text-xs font-mono uppercase tracking-widest text-foreground/40 mb-3">
            Withdrawal requests
          </h2>
          <div className="overflow-x-auto border border-foreground/10">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-[10px] font-mono uppercase tracking-widest text-foreground/40 border-b border-foreground/10">
                  <th className="text-left px-3 py-2">Reference</th>
                  <th className="text-left px-3 py-2">Tenant</th>
                  <th className="text-right px-3 py-2">Amount</th>
                  <th className="text-left px-3 py-2">Destination</th>
                  <th className="text-left px-3 py-2">Status</th>
                  <th className="text-left px-3 py-2">Created</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((p) => (
                  <tr key={p.payoutId} className="border-b border-foreground/5 hover:bg-foreground/[0.02]">
                    <td className="px-3 py-2 font-mono text-xs">
                      {p.reference}
                      {p.fundingStatus === 'unbacked' && (
                        <span className="ml-2 text-[9px] uppercase text-amber-400 border border-amber-500/30 px-1">
                          unbacked
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-xs text-foreground/60">
                      {p.tenantName ?? p.tenantCode ?? '—'}
                      {p.applicationCode && (
                        <span className="ml-1 text-[10px] text-foreground/30">· {p.applicationCode}</span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-right font-mono text-xs">{fmt(p.amount, p.currency)}</td>
                    <td className="px-3 py-2 font-mono text-xs text-foreground/50">
                      {p.phoneNumber ?? '—'}
                      {p.providerCode && (
                        <span className="block text-[10px] text-foreground/30">{p.providerCode}</span>
                      )}
                    </td>
                    <td className="px-3 py-2">
                      <span
                        className={`text-[10px] font-mono uppercase px-2 py-0.5 rounded-sm ${
                          statusColors[p.status] ?? 'bg-zinc-500/15 text-zinc-400 border border-zinc-500/20'
                        }`}
                      >
                        {p.status}
                      </span>
                      {p.ambiguous && (
                        <span className="ml-2 text-[9px] font-mono uppercase text-sky-400">ambiguous</span>
                      )}
                      {p.failureReason && (
                        <span className="block text-[10px] text-red-400/70 mt-1 max-w-[280px] truncate" title={p.failureReason}>
                          {p.failureReason}
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2 font-mono text-[10px] text-foreground/40">{fmtDate(p.createdAt)}</td>
                  </tr>
                ))}
                {!loading && filtered.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-3 py-8 text-center text-xs font-mono text-foreground/40">
                      No withdrawals yet. Partners create them with POST /api/payouts.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </main>
  )
}
