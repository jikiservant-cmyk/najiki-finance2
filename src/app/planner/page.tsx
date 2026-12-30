'use client'

import { useState, useEffect, useMemo, useCallback, useRef } from 'react'
import { PageShell } from '@/components/app/page-shell'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { plannerStreak } from '@/lib/planner-stats'
import { 
  ChevronLeft, 
  ChevronRight, 
  Calendar as CalendarIcon, 
  Download, 
  Upload, 
  BarChart2,
  CalendarDays,
  ArrowRight,
} from 'lucide-react'

export interface TaskItem {
  id: string | number
  text: string
  cat: 'skill' | 'biz' | 'ops'
  done: boolean
}

type TrackerStore = Record<string, TaskItem[]>
type PlannerNote = { day: string; wentWell: string; improve: string }
type PlannerHabit = { id: string; text: string; category: TaskItem['cat']; startDay: string; active: boolean }

function DailyNotes({ note, disabled, onChange, onSave }: { note: PlannerNote; disabled: boolean; onChange: (note: PlannerNote) => void; onSave: () => Promise<boolean> }) {
  return <section className="bg-card border border-border/70 rounded-2xl p-4 space-y-3">
    <h2 className="text-sm font-bold">Daily reflection</h2>
    <label className="block text-xs space-y-1">What went well?<textarea disabled={disabled} value={note.wentWell} maxLength={2000} onChange={(e) => onChange({ ...note, wentWell: e.target.value })} className="w-full min-h-16 rounded-lg border bg-background p-2" /></label>
    <label className="block text-xs space-y-1">What will I improve tomorrow?<textarea disabled={disabled} value={note.improve} maxLength={2000} onChange={(e) => onChange({ ...note, improve: e.target.value })} className="w-full min-h-16 rounded-lg border bg-background p-2" /></label>
    <Button type="button" size="sm" disabled={disabled} onClick={onSave}>Save reflection</Button>
  </section>
}

const STORAGE_KEY = 'discipline-tracker-v1'

const CATEGORY_CONFIG: Record<TaskItem['cat'], { name: string; color: string; bg: string; border: string }> = {
  skill: { 
    name: 'Skills', 
    color: '#3b82f6', 
    bg: 'bg-blue-500/10 text-blue-400',
    border: 'border-blue-500/30'
  },
  biz: { 
    name: 'Business', 
    color: '#f59e0b', 
    bg: 'bg-amber-500/10 text-amber-400',
    border: 'border-amber-500/30'
  },
  ops: { 
    name: 'Operations & Finance', 
    color: '#10b981', 
    bg: 'bg-emerald-500/10 text-emerald-400',
    border: 'border-emerald-500/30'
  },
}

function dateToKey(d: Date): string {
  const yyyy = d.getFullYear()
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd}`
}

function keyToDate(key: string): Date {
  const [y, m, d] = key.split('-').map(Number)
  return new Date(y, m - 1, d)
}

function formatDayTitle(d: Date): string {
  return d.toLocaleDateString('en-US', {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
  })
}

function calculatePercentage(tasks: TaskItem[]): number {
  if (!tasks || tasks.length === 0) return 0
  const completed = tasks.filter((t) => t.done).length
  return Math.round((completed / tasks.length) * 100)
}

export default function PlannerPage() {
  const [data, setData] = useState<TrackerStore>({})
  const [notes, setNotes] = useState<Record<string, PlannerNote>>({})
  const [noteDrafts, setNoteDrafts] = useState<Record<string, PlannerNote>>({})
  const [habits, setHabits] = useState<PlannerHabit[]>([])
  const [habitText, setHabitText] = useState('')
  const [habitCat, setHabitCat] = useState<TaskItem['cat']>('skill')
  const pendingHabit = useRef<{ signature: string; id: string } | null>(null)
  const preparedDay = useRef('')
  const [todayKey, setTodayKey] = useState(() => dateToKey(new Date()))
  const [isLoaded, setIsLoaded] = useState(false)
  const [saving, setSaving] = useState(false)
  const busy = useRef(false)
  const pendingAdd = useRef<{ signature: string; id: string } | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [legacyAvailable, setLegacyAvailable] = useState(false)
  const [currentDate, setCurrentDate] = useState<Date>(new Date())
  
  // Task input state
  const [inputText, setInputText] = useState('')
  const [selectedCat, setSelectedCat] = useState<TaskItem['cat']>('skill')

  // History / Date Explorer drawer state
  const [showHistory, setShowHistory] = useState(false)

  const currentKey = useMemo(() => dateToKey(currentDate), [currentDate])
  useEffect(() => { const timer = setInterval(() => setTodayKey(dateToKey(new Date())), 60000); return () => clearInterval(timer) }, [])
  const isToday = currentKey === todayKey

  // Existing browser data remains untouched until the user explicitly imports it.
  // A failed database request never replaces or deletes that backup.
  useEffect(() => {
    try { setLegacyAvailable(localStorage.getItem(STORAGE_KEY) !== null) } catch { /* storage unavailable */ }
  }, [])

  const loadTasks = useCallback(async () => {
    const response = await fetch('/api/planner', { cache: 'no-store' })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error || 'Could not load planner')
    const next: TrackerStore = {}
    for (const task of result.tasks) {
      ;(next[task.day] ||= []).push({ id: task.id, text: task.text, cat: task.category, done: task.done })
    }
    setData(next)
    setNotes(Object.fromEntries((result.notes as PlannerNote[]).map((note) => [note.day, note])))
    setHabits(result.habits as PlannerHabit[])
  }, [])

  useEffect(() => {
    let active = true
    loadTasks().catch((err) => { if (active) setError(err.message || 'Could not load planner') })
      .finally(() => { if (active) setIsLoaded(true) })
    return () => { active = false }
  }, [loadTasks])

  const perform = useCallback(async (payload: unknown, success?: string) => {
    if (busy.current) return false
    busy.current = true
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const response = await fetch('/api/planner', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-planner-request': '1' },
        body: JSON.stringify(payload),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || 'Could not save task')
      await loadTasks()
      if (success) setNotice(success)
      return true
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save task')
      return false
    } finally {
      busy.current = false
      setSaving(false)
    }
  }, [loadTasks])

  // Prepare today's daily habits only when the planner is opened; never backfill missed days.
  useEffect(() => {
    if (!isLoaded || error || saving || preparedDay.current === todayKey) return
    preparedDay.current = todayKey
    void perform({ action: 'habits-prepare', day: todayKey }).then((ok) => { if (!ok) preparedDay.current = '' })
  }, [isLoaded, error, saving, todayKey, perform])

  const addHabit = async (e: React.FormEvent) => {
    e.preventDefault()
    const text = habitText.trim()
    if (!text || saving || error) return
    const signature = JSON.stringify([text, habitCat, todayKey])
    if (!pendingHabit.current || pendingHabit.current.signature !== signature) pendingHabit.current = { signature, id: crypto.randomUUID() }
    const ok = await perform({ action: 'habit-add', id: pendingHabit.current.id, day: todayKey, text, category: habitCat })
    if (ok) {
      pendingHabit.current = null
      setHabitText('')
      const prepared = await perform({ action: 'habits-prepare', day: todayKey })
      if (!prepared) preparedDay.current = ''
    }
  }

  const importLegacy = async () => {
    try {
      const stored = localStorage.getItem(STORAGE_KEY)
      if (!stored) throw new Error('No browser backup found on this device.')
      const parsed = JSON.parse(stored)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Browser backup is not a valid planner.')
      const tasks = Object.entries(parsed).flatMap(([day, items]) => {
        if (!Array.isArray(items)) throw new Error('Browser backup is not a valid planner.')
        return items.map((task) => ({ day, task }))
      })
      if (!window.confirm(`Import ${tasks.length} browser tasks into your account? Existing database tasks will not be overwritten. Your browser copy stays in place.`)) return
      await perform({ action: 'import', tasks }, 'Browser tasks imported. Your original browser backup was kept.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not read browser backup')
    }
  }

  const exportLegacy = () => {
    try {
      const stored = localStorage.getItem(STORAGE_KEY)
      if (!stored) throw new Error('No browser backup found on this device.')
      const url = URL.createObjectURL(new Blob([stored], { type: 'application/json' }))
      const link = document.createElement('a')
      link.href = url
      link.download = `planner-browser-backup-${todayKey}.json`
      link.click()
      URL.revokeObjectURL(url)
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not export browser backup') }
  }

  // Current day tasks and metrics
  const currentTasks = useMemo(() => {
    return data[currentKey] || []
  }, [data, currentKey])

  const totalPercentage = useMemo(() => {
    return calculatePercentage(currentTasks)
  }, [currentTasks])

  const completedToday = currentTasks.filter((task) => task.done).length
  const streak = useMemo(() => plannerStreak(data, todayKey), [data, todayKey])

  // Category counts and percentages
  const categoryStats = useMemo(() => {
    const categories: TaskItem['cat'][] = ['skill', 'biz', 'ops']
    return categories.map((cat) => {
      const tasks = currentTasks.filter((t) => t.cat === cat)
      const done = tasks.filter((t) => t.done).length
      const pct = calculatePercentage(tasks)
      return {
        cat,
        config: CATEGORY_CONFIG[cat],
        tasks,
        total: tasks.length,
        done,
        pct,
      }
    })
  }, [currentTasks])

  const handleAddTask = async (e?: React.FormEvent) => {
    e?.preventDefault()
    const text = inputText.trim()
    if (!text || !isLoaded || error || saving) return
    const signature = JSON.stringify([currentKey, text, selectedCat])
    if (!pendingAdd.current || pendingAdd.current.signature !== signature) pendingAdd.current = { signature, id: crypto.randomUUID() }
    const added = await perform({ action: 'add', id: pendingAdd.current.id, day: currentKey, text, category: selectedCat })
    if (added) { pendingAdd.current = null; setInputText('') }
  }

  const handleToggleTask = async (id: string | number, done: boolean) => {
    if (saving || error) return
    await perform({ action: 'toggle', id: String(id), done })
  }

  const handleDeleteTask = async (id: string | number) => {
    if (saving || error) return
    await perform({ action: 'delete', id: String(id) })
  }

  // Day navigation
  const handlePrevDay = () => {
    const next = new Date(currentDate)
    next.setDate(next.getDate() - 1)
    setCurrentDate(next)
  }

  const handleNextDay = () => {
    const next = new Date(currentDate)
    next.setDate(next.getDate() + 1)
    setCurrentDate(next)
  }

  const handleGoToToday = () => {
    setCurrentDate(new Date())
  }

  const handleSelectDateString = (dateStr: string) => {
    if (!dateStr) return
    setCurrentDate(keyToDate(dateStr))
  }

  // 7 Days Performance Columns
  const last7Days = useMemo(() => {
    const days: { date: Date; key: string; pct: number; total: number; isSelected: boolean }[] = []
    for (let i = 6; i >= 0; i--) {
      const d = new Date(currentDate)
      d.setDate(d.getDate() - i)
      const k = dateToKey(d)
      const tasks = data[k] || []
      const pct = calculatePercentage(tasks)
      days.push({
        date: d,
        key: k,
        pct,
        total: tasks.length,
        isSelected: k === currentKey,
      })
    }
    return days
  }, [currentDate, data, currentKey])

  const weeklyStats = useMemo(() => {
    const tasks = last7Days.flatMap((day) => data[day.key] || [])
    return {
      total: tasks.length,
      done: tasks.filter((task) => task.done).length,
      categories: (['skill', 'biz', 'ops'] as const).map((cat) => {
        const group = tasks.filter((task) => task.cat === cat)
        return { cat, total: group.length, done: group.filter((task) => task.done).length }
      }),
    }
  }, [last7Days, data])

  // All recorded dates list for historical organization
  const recordedDatesList = useMemo(() => {
    const keys = Array.from(new Set([...Object.keys(data).filter((k) => (data[k] || []).length > 0), ...Object.keys(notes).filter((k) => notes[k].wentWell || notes[k].improve)]))
    keys.sort((a, b) => b.localeCompare(a)) // Newest dates first
    return keys.map((k) => {
      const tasks = data[k] || []
      const pct = calculatePercentage(tasks)
      const done = tasks.filter((t) => t.done).length
      return {
        key: k,
        date: keyToDate(k),
        tasks,
        total: tasks.length,
        done,
        pct,
        isCurrent: k === currentKey,
      }
    })
  }, [data, notes, currentKey])

  // Export data
  const handleExportData = () => {
    const jsonStr = JSON.stringify(data, null, 2)
    const blob = new Blob([jsonStr], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `discipline-tracker-data-${todayKey}.json`
    a.click()
    URL.revokeObjectURL(url)
  }

  const exportFullBackup = () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify({ version: 1, tasks: data, notes, habits }, null, 2)], { type: 'application/json' }))
    const link = document.createElement('a')
    link.href = url
    link.download = `planner-full-backup-${todayKey}.json`
    link.click()
    URL.revokeObjectURL(url)
  }

  return (
    <PageShell
      title="Discipline"
      highlight="Tracker"
      subtitle="Daily habits and execution, organised by date."
      measure="narrow"
    >
      <div className="space-y-4">
        <p className="text-xs text-muted-foreground">Tasks are saved privately to your account in the database.</p>
        {error && <div role="alert" className="rounded-xl border border-rose-500/40 p-3 text-sm text-rose-400">{error} <button type="button" className="underline" onClick={() => { setError(''); setIsLoaded(false); loadTasks().catch((err) => setError(err.message)).finally(() => setIsLoaded(true)) }}>Retry loading</button></div>}
        {notice && <p role="status" className="text-sm text-emerald-400">{notice}</p>}
        {legacyAvailable && <div className="rounded-xl border border-amber-500/40 p-3 text-xs space-y-2">
          <p>Existing tasks were found in this browser. Import them to your account; the browser copy will be kept. Repeat imports add missing tasks and can restore tasks you deleted from the database.</p>
          <div className="flex gap-2 flex-wrap"><Button type="button" size="sm" variant="outline" disabled={!isLoaded || saving || !!error} onClick={importLegacy}><Upload className="w-3.5 h-3.5 mr-1" /> Import browser tasks</Button><Button type="button" size="sm" variant="outline" onClick={exportLegacy}><Download className="w-3.5 h-3.5 mr-1" /> Download browser backup</Button></div>
        </div>}
        <div className="flex items-center justify-between px-1">
          <div />

          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setShowHistory(!showHistory)}
              className="text-xs h-8 px-2.5 gap-1.5 border-border/80 text-muted-foreground hover:text-foreground"
            >
              <CalendarDays className="w-3.5 h-3.5" />
              <span>{showHistory ? 'Hide Dates' : 'All Dates'}</span>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={handleExportData}
              title="Backup your tasks to JSON"
              className="text-xs h-8 px-2 text-muted-foreground hover:text-foreground"
            >
              <Download className="w-3.5 h-3.5" />
            </Button>
          </div>
        </div>

        {/* ===================================================================
           1. DATE NAVIGATION CARD
           =================================================================== */}
        <div className="bg-card border border-border/70 rounded-2xl p-4 shadow-xs flex items-center justify-between gap-3">
          <Button
            type="button"
            variant="outline"
            size="icon"
            onClick={handlePrevDay}
            aria-label="Previous day"
            className="h-9 w-9 rounded-xl border-border/70 text-muted-foreground hover:text-foreground shrink-0"
          >
            <ChevronLeft className="w-4 h-4" />
          </Button>

          <div className="text-center flex-1 min-w-0">
            <h2 className="text-base sm:text-lg font-bold tracking-tight text-foreground truncate">
              {formatDayTitle(currentDate)}
            </h2>
            <div className="flex items-center justify-center gap-2 mt-0.5">
              <span className="text-xs text-muted-foreground font-medium">
                {isToday ? 'Today' : currentKey}
              </span>
              {!isToday && (
                <button
                  type="button"
                  onClick={handleGoToToday}
                  className="text-xs text-primary hover:underline font-semibold"
                >
                  Return to Today
                </button>
              )}
            </div>
          </div>

          <Button
            type="button"
            variant="outline"
            size="icon"
            onClick={handleNextDay}
            aria-label="Next day"
            className="h-9 w-9 rounded-xl border-border/70 text-muted-foreground hover:text-foreground shrink-0"
          >
            <ChevronRight className="w-4 h-4" />
          </Button>
        </div>

        {/* Quick Date Selector Input (Direct date picker) */}
        <div className="flex items-center justify-between px-2 text-xs text-muted-foreground">
          <span className="flex items-center gap-1 font-medium">
            <CalendarIcon className="w-3.5 h-3.5" /> Jump to specific date:
          </span>
          <input
            type="date"
            value={currentKey}
            onChange={(e) => handleSelectDateString(e.target.value)}
            className="bg-card border border-border/70 rounded-lg px-2 py-1 text-xs text-foreground outline-none focus:border-primary"
          />
        </div>

        <section className="bg-card border border-border/70 rounded-2xl p-4 space-y-1">
          <h2 className="text-sm font-bold">Daily summary</h2>
          <p className="text-xs text-muted-foreground">{currentTasks.length} planned · {completedToday} completed · {currentTasks.length - completedToday} remaining · {totalPercentage}%</p>
          <p className="text-xs text-muted-foreground">Current streak: {streak} {streak === 1 ? 'day' : 'days'}. A day counts when it has at least one task and all are complete; an empty or incomplete day breaks it. Today may still be in progress.</p>
        </section>
        {isLoaded && <DailyNotes note={noteDrafts[currentKey] || notes[currentKey] || { day: currentKey, wentWell: '', improve: '' }} disabled={saving || !!error} onChange={(note) => setNoteDrafts((drafts) => ({ ...drafts, [currentKey]: note }))} onSave={async () => { const note = noteDrafts[currentKey] || notes[currentKey] || { day: currentKey, wentWell: '', improve: '' }; return perform({ action: 'note', ...note }, 'Reflection saved.') }} />}
        <section className="bg-card border border-border/70 rounded-2xl p-4 space-y-3">
          <h2 className="text-sm font-bold">Daily habits</h2>
          <p className="text-xs text-muted-foreground">Active habits prepare one task for today when you open the planner. Missed days are not backfilled. Pausing does not delete existing tasks. Maximum 50 habits.</p>
          <form onSubmit={addHabit} className="flex gap-2 flex-wrap">
            <Input value={habitText} onChange={(e) => setHabitText(e.target.value)} maxLength={120} placeholder="Add a daily habit..." aria-label="Daily habit" className="flex-1 min-w-[140px]" />
            <select aria-label="Habit category" value={habitCat} onChange={(e) => setHabitCat(e.target.value as TaskItem['cat'])} className="rounded-lg border bg-background px-2 text-xs"><option value="skill">Skill</option><option value="biz">Business</option><option value="ops">Operations</option></select>
            <Button type="submit" size="sm" disabled={!isLoaded || saving || !!error || !habitText.trim()}>Add habit</Button>
          </form>
          {habits.map((habit) => <div key={habit.id} className="flex items-center gap-2 text-xs"><span className="flex-1 break-words">{habit.text} · {CATEGORY_CONFIG[habit.category].name} · {habit.active ? 'Active' : 'Paused'}</span><Button type="button" size="sm" variant="outline" disabled={!isLoaded || saving || !!error} onClick={async () => { if (await perform({ action: 'habit-active', id: habit.id, active: !habit.active }) && !habit.active) { if (!await perform({ action: 'habits-prepare', day: todayKey })) preparedDay.current = '' } }}>{habit.active ? 'Pause' : 'Resume'}</Button></div>)}
          <Button type="button" size="sm" variant="outline" disabled={!isLoaded || !!error} onClick={exportFullBackup}>Download planner data</Button>
          <p className="text-xs text-muted-foreground">Download includes saved tasks, reflections and habit settings (not unsaved edits). The app cannot import this file yet.</p>
        </section>

        {/* ===================================================================
           2. BIG CIRCULAR RING & CATEGORY PROGRESS CARD
           =================================================================== */}
        <div className="bg-card border border-border/70 rounded-2xl p-5 shadow-xs flex items-center gap-6">
          {/* SVG Ring (radius 40, circumference 251.3) */}
          <div className="relative w-24 h-24 shrink-0 flex items-center justify-center">
            <svg className="w-24 h-24 -rotate-90" viewBox="0 0 96 96">
              {/* Background Track */}
              <circle
                cx="48"
                cy="48"
                r="40"
                fill="none"
                stroke="currentColor"
                strokeWidth="10"
                className="text-muted/20"
              />
              {/* Animated Progress Arc */}
              <circle
                cx="48"
                cy="48"
                r="40"
                fill="none"
                stroke="currentColor"
                strokeWidth="10"
                strokeLinecap="round"
                strokeDasharray="251.3"
                strokeDashoffset={251.3 * (1 - totalPercentage / 100)}
                className="text-emerald-500 transition-all duration-500 ease-out"
              />
            </svg>
            <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
              <span className="text-xl font-bold tracking-tight text-foreground tabular-nums">
                {totalPercentage}%
              </span>
              <span className="text-[10px] text-muted-foreground font-medium uppercase tracking-wider">
                Total
              </span>
            </div>
          </div>

          {/* Category Progress Bars */}
          <div className="flex-1 space-y-3">
            {categoryStats.map(({ cat, config, total, done, pct }) => (
              <div key={cat} className="space-y-1">
                <div className="flex items-center justify-between text-xs font-medium">
                  <span className="text-foreground flex items-center gap-1.5">
                    <span
                      className="w-2 h-2 rounded-full shrink-0"
                      style={{ backgroundColor: config.color }}
                    />
                    {config.name}
                  </span>
                  <span className="text-muted-foreground tabular-nums text-[11px]">
                    {done}/{total} · {pct}%
                  </span>
                </div>
                <div className="h-2 w-full bg-muted/25 rounded-full overflow-hidden">
                  <div
                    className="h-full rounded-full transition-all duration-500 ease-out"
                    style={{
                      width: `${pct}%`,
                      backgroundColor: config.color,
                    }}
                  />
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* ===================================================================
           3. ADD TASK CARD (Frictionless input + category select + Add button)
           =================================================================== */}
        <div className="bg-card border border-border/70 rounded-2xl p-4 shadow-xs">
          <form onSubmit={handleAddTask} className="flex gap-2 flex-wrap sm:flex-nowrap">
            <Input
              id="inp"
              placeholder="Add a task..."
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              maxLength={120}
              className="flex-1 min-w-[140px] h-10 text-xs bg-background border-border/80 rounded-xl"
            />
            <select
              id="cat"
              value={selectedCat}
              onChange={(e) => setSelectedCat(e.target.value as TaskItem['cat'])}
              className="h-10 px-3 text-xs bg-background border border-border/80 rounded-xl text-foreground outline-none shrink-0"
            >
              <option value="skill">Skill</option>
              <option value="biz">Business</option>
              <option value="ops">Operations</option>
            </select>
            <Button
              id="addbtn"
              type="submit"
              disabled={!isLoaded || saving || !!error}
              className="h-10 px-5 text-xs font-semibold rounded-xl shrink-0"
            >
              Add
            </Button>
          </form>
        </div>

        {/* ===================================================================
           4. CATEGORIZED TASK BOARDS (Skills, Business, Operations)
           =================================================================== */}
        {categoryStats.map(({ cat, config, tasks }) => (
          <div
            key={cat}
            className="bg-card border border-border/70 rounded-2xl p-4 sm:p-5 shadow-xs space-y-3"
          >
            <div className="flex items-center justify-between border-b border-border/40 pb-2.5">
              <h2 className="text-xs uppercase tracking-wider font-bold text-muted-foreground flex items-center gap-1.5">
                <span
                  className="w-2.5 h-2.5 rounded-full"
                  style={{ backgroundColor: config.color }}
                />
                {config.name}
              </h2>
              <span className="text-xs text-muted-foreground tabular-nums">
                {tasks.filter((t) => t.done).length}/{tasks.length} Done
              </span>
            </div>

            {tasks.length === 0 ? (
              <p className="text-xs text-muted-foreground py-2 text-center">
                No tasks yet.
              </p>
            ) : (
              <div className="divide-y divide-border/30">
                {tasks.map((task) => (
                  <div
                    key={task.id}
                    className="flex items-center gap-3 py-2.5 group transition-colors"
                  >
                    <input
                      type="checkbox"
                      checked={task.done}
                      disabled={!isLoaded || saving || !!error}
                      onChange={() => handleToggleTask(task.id, !task.done)}
                      className="w-4 h-4 rounded text-emerald-500 accent-emerald-500 cursor-pointer shrink-0"
                    />
                    <span
                      className={`flex-1 text-xs break-words transition-all ${
                        task.done
                          ? 'line-through text-muted-foreground'
                          : 'text-foreground font-medium'
                      }`}
                    >
                      {task.text}
                    </span>
                    {!task.done && <button type="button" disabled={!isLoaded || saving || !!error} className="text-xs text-primary hover:underline" onClick={() => { const next = new Date(currentDate); next.setDate(next.getDate() + 1); void perform({ action: 'carry', id: String(task.id), day: dateToKey(next) }, 'Copied to the next day; the original remains here.') }}>Copy to next day</button>}
                    <button
                      type="button"
                      disabled={!isLoaded || saving || !!error}
                      onClick={() => handleDeleteTask(task.id)}
                      aria-label="Delete task"
                      className="text-muted-foreground hover:text-rose-400 p-1 text-lg leading-none transition-colors opacity-70 group-hover:opacity-100"
                    >
                      &times;
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}

        {/* ===================================================================
           5. LAST 7 DAYS HISTORY BAR CHART CARD
           =================================================================== */}
        <div className="bg-card border border-border/70 rounded-2xl p-5 shadow-xs">
          <div className="flex items-center justify-between mb-2 border-b border-border/40 pb-2">
            <h2 className="text-xs uppercase tracking-wider font-bold text-muted-foreground flex items-center gap-1.5">
              <BarChart2 className="w-3.5 h-3.5" /> Last 7 Days
            </h2>
            <span className="text-[11px] text-muted-foreground">Seven days ending on selected date · click a day</span>
          </div>

          <p className="text-xs text-muted-foreground mt-3">{weeklyStats.done}/{weeklyStats.total} tasks completed across these seven days</p>
          <div className="flex flex-wrap gap-x-4 gap-y-1 mt-1 text-xs text-muted-foreground">{weeklyStats.categories.map((group) => <span key={group.cat}>{CATEGORY_CONFIG[group.cat].name}: {group.done}/{group.total}</span>)}</div>
          <div className="flex items-end gap-2 h-28 pt-4">
            {last7Days.map((col) => {
              return (
                <div
                  key={col.key}
                  onClick={() => setCurrentDate(new Date(col.date))}
                  className={`flex-1 flex flex-col items-center justify-end h-full text-[11px] cursor-pointer group transition-all ${
                    col.isSelected ? 'text-primary font-bold' : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  <small className="text-[10px] tabular-nums mb-1 font-mono">
                    {col.total > 0 ? `${col.pct}%` : ''}
                  </small>
                  <div
                    className={`w-full rounded-t-md transition-all duration-300 ${
                      col.isSelected
                        ? 'bg-emerald-500 ring-2 ring-foreground/40'
                        : col.pct > 0
                        ? 'bg-emerald-500/80 group-hover:bg-emerald-500'
                        : 'bg-muted/30'
                    }`}
                    style={{ height: `${Math.max(col.pct, 3)}%` }}
                  />
                  <span className="mt-2 text-[10px] font-medium uppercase">
                    {col.date.toLocaleDateString('en-US', { weekday: 'short' })}
                  </span>
                </div>
              )
            })}
          </div>
        </div>

        {/* ===================================================================
           6. ALL DATES & HISTORICAL ARCHIVE (Organized basing on dates)
           =================================================================== */}
        {showHistory && (
          <div className="bg-card border border-border/70 rounded-2xl p-5 shadow-xs space-y-3">
            <div className="flex items-center justify-between border-b border-border/40 pb-2.5">
              <h2 className="text-xs uppercase tracking-wider font-bold text-muted-foreground flex items-center gap-1.5">
                <CalendarDays className="w-3.5 h-3.5" /> All Recorded Dates ({recordedDatesList.length})
              </h2>
              <span className="text-xs text-muted-foreground">Ordered newest first</span>
            </div>

            {recordedDatesList.length === 0 ? (
              <p className="text-xs text-muted-foreground py-4 text-center">
                No recorded tasks found yet. Add some tasks above!
              </p>
            ) : (
              <div className="divide-y divide-border/30 max-h-64 overflow-y-auto">
                {recordedDatesList.map((entry) => (
                  <div
                    key={entry.key}
                    onClick={() => {
                      setCurrentDate(entry.date)
                      setShowHistory(false)
                    }}
                    className={`py-2.5 px-2 flex items-center justify-between text-xs rounded-lg cursor-pointer transition-colors ${
                      entry.isCurrent
                        ? 'bg-primary/10 text-primary font-semibold'
                        : 'hover:bg-muted/40 text-foreground'
                    }`}
                  >
                    <div className="flex items-center gap-2">
                      <span className="tabular-nums font-mono">{entry.key}</span>
                      <span className="text-muted-foreground text-[11px]">
                        ({entry.date.toLocaleDateString('en-US', { weekday: 'short' })})
                      </span>
                    </div>

                    <div className="flex items-center gap-3">
                      <span className="text-muted-foreground tabular-nums">
                        {entry.done}/{entry.total} tasks
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold tabular-nums ${
                          entry.pct === 100
                            ? 'bg-emerald-500/20 text-emerald-400'
                            : entry.pct > 0
                            ? 'bg-amber-500/20 text-amber-400'
                            : 'bg-muted text-muted-foreground'
                        }`}
                      >
                        {entry.pct}%
                      </span>
                      <ArrowRight className="w-3 h-3 text-muted-foreground" />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </PageShell>
  )
}
