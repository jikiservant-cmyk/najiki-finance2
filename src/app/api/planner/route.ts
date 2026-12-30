import { NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/auth'
import { db } from '@/lib/db'
import { readJsonWithLimit } from '@/lib/request-body'
import { derivedPlannerId, legacyPlannerId, plannerMutation } from '@/lib/planner'

export const dynamic = 'force-dynamic'
const MAX_BODY_BYTES = 2 * 1024 * 1024

function errorResponse(error: unknown) {
  const message = error instanceof Error ? error.message : ''
  if (message === 'Unauthorized') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (message.includes('Forbidden')) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  console.error('[planner] Request failed:', error)
  return NextResponse.json({ error: 'Planner database unavailable. Your browser backup has not been changed.' }, { status: 503 })
}

export async function GET() {
  try {
    const user = await requireSuperAdmin()
    const tasks = await db.plannerTask.findMany({
      where: { ownerId: user.id },
      select: { id: true, day: true, text: true, category: true, done: true },
      orderBy: [{ day: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      take: 10001,
    })
    if (tasks.length > 10000) return NextResponse.json({ error: 'Planner is too large to display safely.' }, { status: 409 })
    const [notes, habits] = await Promise.all([
      db.plannerNote.findMany({ where: { ownerId: user.id }, select: { day: true, wentWell: true, improve: true }, take: 10001 }),
      db.plannerHabit.findMany({ where: { ownerId: user.id }, select: { id: true, text: true, category: true, startDay: true, active: true }, orderBy: { createdAt: 'asc' }, take: 501 }),
    ])
    if (notes.length > 10000 || habits.length > 500) return NextResponse.json({ error: 'Planner is too large to display safely.' }, { status: 409 })
    return NextResponse.json({ tasks, notes, habits }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) { return errorResponse(error) }
}

export async function POST(request: Request) {
  try {
    const user = await requireSuperAdmin()
    // Cookie-authenticated writes require a non-simple header; browsers cannot
    // send it cross-origin without an approved CORS preflight.
    if (request.headers.get('x-planner-request') !== '1' || request.headers.get('sec-fetch-site') === 'cross-site') {
      return NextResponse.json({ error: 'Invalid request' }, { status: 403 })
    }
    const body = await readJsonWithLimit(request, MAX_BODY_BYTES)
    if (!body.ok) return NextResponse.json({ error: 'Invalid or oversized request' }, { status: body.reason === 'too-large' ? 413 : 400 })
    const parsed = plannerMutation.safeParse(body.data)
    if (!parsed.success) return NextResponse.json({ error: 'Invalid planner task or import data' }, { status: 400 })
    const input = parsed.data
    if (input.action === 'add') {
      // Client supplies a UUID, so a repeated request cannot create a second task.
      const task = await db.plannerTask.upsert({
        where: { ownerId_id: { ownerId: user.id, id: input.id } },
        create: { ownerId: user.id, id: input.id, day: input.day, text: input.text, category: input.category },
        update: {},
        select: { id: true, day: true, text: true, category: true, done: true },
      })
      return NextResponse.json({ task })
    }
    if (input.action === 'toggle') {
      const result = await db.plannerTask.updateMany({ where: { ownerId: user.id, id: input.id }, data: { done: input.done } })
      if (!result.count) return NextResponse.json({ error: 'Task not found' }, { status: 404 })
      return NextResponse.json({ success: true })
    }
    if (input.action === 'delete') {
      await db.plannerTask.deleteMany({ where: { ownerId: user.id, id: input.id } })
      return NextResponse.json({ success: true })
    }
    if (input.action === 'note') {
      await db.plannerNote.upsert({
        where: { ownerId_day: { ownerId: user.id, day: input.day } },
        create: { ownerId: user.id, day: input.day, wentWell: input.wentWell, improve: input.improve },
        update: { wentWell: input.wentWell, improve: input.improve },
      })
      return NextResponse.json({ success: true })
    }
    if (input.action === 'carry') {
      const source = await db.plannerTask.findUnique({ where: { ownerId_id: { ownerId: user.id, id: input.id } } })
      if (!source || source.done) return NextResponse.json({ error: 'Unfinished task not found' }, { status: 404 })
      const next = new Date(`${source.day}T00:00:00.000Z`)
      next.setUTCDate(next.getUTCDate() + 1)
      if (next.toISOString().slice(0, 10) !== input.day) return NextResponse.json({ error: 'Can only copy to the next day' }, { status: 400 })
      const id = derivedPlannerId('carry', source.id, input.day)
      await db.plannerTask.upsert({ where: { ownerId_id: { ownerId: user.id, id } }, create: { ownerId: user.id, id, day: input.day, text: source.text, category: source.category }, update: {} })
      return NextResponse.json({ success: true })
    }
    if (input.action === 'habit-add') {
      const existing = await db.plannerHabit.findUnique({ where: { ownerId_id: { ownerId: user.id, id: input.id } } })
      if (!existing && await db.plannerHabit.count({ where: { ownerId: user.id } }) >= 50) return NextResponse.json({ error: 'Habit limit reached (50)' }, { status: 409 })
      await db.plannerHabit.upsert({ where: { ownerId_id: { ownerId: user.id, id: input.id } }, create: { ownerId: user.id, id: input.id, text: input.text, category: input.category, startDay: input.day }, update: {} })
      return NextResponse.json({ success: true })
    }
    if (input.action === 'habit-active') {
      const result = await db.plannerHabit.updateMany({ where: { ownerId: user.id, id: input.id }, data: { active: input.active } })
      if (!result.count) return NextResponse.json({ error: 'Habit not found' }, { status: 404 })
      return NextResponse.json({ success: true })
    }
    if (input.action === 'habits-prepare') {
      const count = await db.$transaction(async (tx) => {
        const habits = await tx.plannerHabit.findMany({ where: { ownerId: user.id, active: true, startDay: { lte: input.day } }, take: 51 })
        if (habits.length > 50) throw new Error('Habit limit exceeded')
        let prepared = 0
        for (const habit of habits) {
          const occurrence = await tx.plannerHabitOccurrence.createMany({ data: [{ ownerId: user.id, habitId: habit.id, day: input.day }], skipDuplicates: true })
          if (occurrence.count) {
            await tx.plannerTask.create({ data: { ownerId: user.id, id: derivedPlannerId('habit', habit.id, input.day), day: input.day, text: habit.text, category: habit.category } })
            prepared++
          }
        }
        return prepared
      }, { timeout: 20000 })
      return NextResponse.json({ prepared: count })
    }
    // An explicit import only inserts missing tasks; it never overwrites the
    // current database copy or removes the original browser backup.
    const rows = input.tasks.map(({ day, task }) => ({ ownerId: user.id, id: legacyPlannerId(day, task.id), day, text: task.text, category: task.cat, done: task.done }))
    if (new Set(rows.map((row) => row.id)).size !== rows.length) {
      return NextResponse.json({ error: 'Browser backup has duplicate task IDs. Download the backup and contact support before importing.' }, { status: 400 })
    }
    const result = rows.length ? await db.plannerTask.createMany({ data: rows, skipDuplicates: true }) : { count: 0 }
    return NextResponse.json({ imported: result.count, attempted: rows.length })
  } catch (error) { return errorResponse(error) }
}
