'use client'

import { useEffect, useState } from 'react'
import { motion } from 'framer-motion'
import { PageShell } from '@/components/app/page-shell'
import { StatCard, StatGrid } from '@/components/app/stat-card'
import { StatusBadge } from '@/components/app/status-badge'

interface PaymentIntent {
  id: string; reference: string; application: string; applicationCode: string
  tenantName: string | null; tenantCode: string | null; paymentType: string | null
  amount: number; currency: string; status: string; provider: string; providerCode: string
  phoneNumber: string | null; externalEntityId: string | null; failureReason: string | null
  createdAt: string; completedAt: string | null
}

interface DashboardData {
  recentIntents: PaymentIntent[]
  appRevenue: { code: string; name: string }[]
}

const fmt = (n: number | undefined | null) => {
  if (typeof n !== 'number' || isNaN(n)) return 'UGX 0'
  if (n >= 1000000) return `UGX ${(n / 1000000).toFixed(1)}M`
  if (n >= 1000) return `UGX ${(n / 1000).toFixed(0)}K`
  return `UGX ${n.toLocaleString()}`
}

const fmtDate = (d: string | Date | undefined | null) => {
  if (!d) return '—'
  const date = new Date(d)
  if (isNaN(date.getTime())) return '—'
  return date.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) + ' ' + date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
}

const appColors: Record<string, string> = { sacco: '#4ade80', church: '#fbbf24', school: '#fb923c' }
export default function TransactionsPage() {
  const [data, setData] = useState<DashboardData | null>(null)
  const [loading, setLoading] = useState(true)
  const [filterApp, setFilterApp] = useState('ALL')
  const [filterStatus, setFilterStatus] = useState('ALL')
  const [filterType, setFilterType] = useState('ALL')

  useEffect(() => {
    fetch('/api/dashboard')
      .then(r => r.json())
      .then(d => { setData(d); setLoading(false) })
      .catch(() => setLoading(false))
  }, [])

  const safeRecentIntents = Array.isArray(data?.recentIntents) ? data.recentIntents : []
  const payments = safeRecentIntents
  const filtered = payments.filter(p => {
    if (filterApp !== 'ALL' && p.applicationCode !== filterApp) return false
    if (filterStatus !== 'ALL' && p.status !== filterStatus) return false
    if (filterType !== 'ALL' && p.paymentType !== filterType) return false
    return true
  })

  const paymentTypes = [...new Set(payments.map(p => p.paymentType).filter((t): t is string => t !== null))]
  const totalFiltered = filtered.reduce((s, p) => s + p.amount, 0)
  const successFiltered = filtered.filter(p => p.status === 'success').length

  return (
    <PageShell
      title="Payment"
      highlight="Intents"
      subtitle="Every payment intent across applications and tenants."
    >
      <div className="space-y-4">
        <StatGrid>
          <StatCard label="Intents" value={String(filtered.length)} sub="in view" delay={0} />
          <StatCard label="Value" value={fmt(totalFiltered)} sub="total collected" delay={0.06} />
          <StatCard
            label="Successful"
            value={String(successFiltered)}
            sub="settled"
            accent="#4ade80"
            delay={0.12}
          />
        </StatGrid>

        <div className="px-6 md:px-16 lg:px-24 py-4">
          <div className="flex flex-wrap gap-3">
            <select value={filterApp} onChange={e => setFilterApp(e.target.value)} className="bg-card border border-foreground/10 px-3 py-2 text-xs font-mono text-foreground/60 focus:border-accent focus:outline-none">
              <option value="ALL">All Applications</option>
              <option value="sacco">SACCO</option>
              <option value="church">Church</option>
              <option value="school">School</option>
            </select>
            <select value={filterStatus} onChange={e => setFilterStatus(e.target.value)} className="bg-card border border-foreground/10 px-3 py-2 text-xs font-mono text-foreground/60 focus:border-accent focus:outline-none">
              <option value="ALL">All Status</option>
              <option value="success">Success</option>
              <option value="pending">Pending</option>
              <option value="processing">Processing</option>
              <option value="failed">Failed</option>
              <option value="expired">Expired</option>
            </select>
            <select value={filterType} onChange={e => setFilterType(e.target.value)} className="bg-card border border-foreground/10 px-3 py-2 text-xs font-mono text-foreground/60 focus:border-accent focus:outline-none">
              <option value="ALL">All Types</option>
              {paymentTypes.map(t => <option key={t} value={t}>{(t || '').replace(/_/g, ' ')}</option>)}
            </select>
          </div>
        </div>

        <div className="px-6 md:px-16 lg:px-24 pb-8">
          {loading ? (
            <div className="space-y-3">{Array.from({ length: 8 }).map((_, i) => <div key={i} className="h-12 bg-card border border-foreground/5 animate-pulse" />)}</div>
          ) : (
            <div className="bg-card border border-foreground/10 overflow-x-auto">
              <table className="w-full text-left">
                <thead>
                  <tr className="border-b border-foreground/10">
                    {['Reference', 'App', 'Tenant', 'Type', 'Amount', 'Provider', 'Phone', 'Entity', 'Date', 'Status'].map(h => (
                      <th key={h} className="text-[10px] font-mono tracking-[0.15em] text-foreground/30 uppercase p-3 pr-4">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((p, i) => (
                    <motion.tr key={p.id} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.02 }} className="border-b border-foreground/5 hover:bg-foreground/[0.02]">
                      <td className="text-xs font-mono text-foreground/70 p-3 pr-4">{p.reference}</td>
                      <td className="text-xs font-mono p-3 pr-4" style={{ color: appColors[p.applicationCode] }}>{p.applicationCode}</td>
                      <td className="text-xs font-mono text-foreground/50 p-3 pr-4">{p.tenantName || '—'}</td>
                      <td className="text-xs font-mono text-foreground/50 p-3 pr-4">{(p.paymentType || '').replace(/_/g, ' ')}</td>
                      <td className="text-xs font-mono p-3 pr-4">{fmt(p.amount)}</td>
                      <td className="text-xs font-mono text-foreground/50 p-3 pr-4">{p.providerCode}</td>
                      <td className="text-xs font-mono text-foreground/40 p-3 pr-4">{p.phoneNumber || '—'}</td>
                      <td className="text-xs font-mono text-foreground/40 p-3 pr-4">{p.externalEntityId || '—'}</td>
                      <td className="text-xs font-mono text-foreground/40 p-3 pr-4">{fmtDate(p.createdAt)}</td>
                      <td className="p-3">
                        <div className="flex flex-col items-start gap-1">
                          <StatusBadge status={p.status} size="sm" />
                          {p.failureReason && (
                            <span
                              title={p.failureReason}
                              className="text-[10px] font-mono text-red-400/80 max-w-[260px] truncate"
                            >
                              {p.failureReason}
                            </span>
                          )}
                        </div>
                      </td>
                    </motion.tr>
                  ))}
                </tbody>
              </table>
              {filtered.length === 0 && <div className="p-8 text-center text-sm text-foreground/30 font-mono">No payment intents match your filters</div>}
            </div>
          )}
        </div>
      </div>
    </PageShell>
  )
}
