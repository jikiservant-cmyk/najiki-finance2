import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { loadTsModule, srcPath } from './helpers/ts-load.ts'

function setup() {
  let owner = 'alice'
  const rows: any[] = []
  const notes: any[] = []
  const habits: any[] = []
  const occurrences: any[] = []
  const plannerTask = {
    async findMany({ where }: any) { return rows.filter((r) => r.ownerId === where.ownerId) },
    async findUnique({ where }: any) { return rows.find((r) => r.ownerId === where.ownerId_id.ownerId && r.id === where.ownerId_id.id) || null },
    async create({ data }: any) { rows.push({ ...data, done: false }); return data },
    async upsert({ where, create }: any) {
      let row = rows.find((r) => r.ownerId === where.ownerId_id.ownerId && r.id === where.ownerId_id.id)
      if (!row) { row = { ...create, done: false }; rows.push(row) }
      return row
    },
    async updateMany({ where, data }: any) {
      const row = rows.find((r) => r.ownerId === where.ownerId && r.id === where.id)
      if (row) Object.assign(row, data)
      return { count: row ? 1 : 0 }
    },
    async deleteMany({ where }: any) {
      const index = rows.findIndex((r) => r.ownerId === where.ownerId && r.id === where.id)
      if (index !== -1) rows.splice(index, 1)
      return { count: index !== -1 ? 1 : 0 }
    },
    async createMany({ data }: any) {
      let count = 0
      for (const row of data) if (!rows.some((r) => r.ownerId === row.ownerId && r.id === row.id)) { rows.push(row); count++ }
      return { count }
    },
  }
  const plannerNote = {
    async findMany({ where }: any) { return notes.filter((n) => n.ownerId === where.ownerId) },
    async upsert({ where, create, update }: any) {
      let item = notes.find((n) => n.ownerId === where.ownerId_day.ownerId && n.day === where.ownerId_day.day)
      if (!item) { item = { ...create }; notes.push(item) } else Object.assign(item, update)
      return item
    },
  }
  const plannerHabit = {
    async findMany({ where }: any) { return habits.filter((h) => h.ownerId === where.ownerId && (where.active === undefined || h.active === where.active) && (!where.startDay || h.startDay <= where.startDay.lte)) },
    async findUnique({ where }: any) { return habits.find((h) => h.ownerId === where.ownerId_id.ownerId && h.id === where.ownerId_id.id) || null },
    async count({ where }: any) { return habits.filter((h) => h.ownerId === where.ownerId).length },
    async upsert({ where, create }: any) { let item = await this.findUnique({ where }); if (!item) { item = { ...create, active: true }; habits.push(item) } return item },
    async updateMany({ where, data }: any) { const item = habits.find((h) => h.ownerId === where.ownerId && h.id === where.id); if (item) Object.assign(item, data); return { count: item ? 1 : 0 } },
  }
  const plannerHabitOccurrence = {
    async createMany({ data }: any) { const row = data[0]; if (occurrences.some((o) => o.ownerId === row.ownerId && o.habitId === row.habitId && o.day === row.day)) return { count: 0 }; occurrences.push(row); return { count: 1 } },
  }
  const db = { plannerTask, plannerNote, plannerHabit, plannerHabitOccurrence, async $transaction(fn: any) { return fn({ plannerTask, plannerHabit, plannerHabitOccurrence }) } }
  const route = loadTsModule<any>('src/app/api/planner/route.ts', {
    [srcPath('lib/db.ts')]: { db },
    [srcPath('lib/auth.ts')]: { requireSuperAdmin: async () => {
      if (!owner) throw new Error('Unauthorized')
      return { id: owner }
    } },
  })
  const post = (body: unknown, headers: Record<string, string> = { 'x-planner-request': '1' }) => route.POST(new Request('https://test.local/api/planner', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }))
  return { route, post, rows, notes, habits, occurrences, setOwner: (value: string) => { owner = value } }
}

const add = { action: 'add', id: 'c0541eaa-8be5-4492-a9b7-1202e0f47de1', day: '2026-12-30', text: 'Read', category: 'skill' }

test('planner is private to its authenticated owner and requires the write header', async () => {
  const s = setup()
  assert.equal((await s.post(add, {})).status, 403)
  assert.equal((await s.post(add, { 'x-planner-request': '1', 'sec-fetch-site': 'cross-site' })).status, 403)
  assert.equal((await s.post(add)).status, 200)
  s.setOwner('bob')
  assert.deepEqual((await (await s.route.GET()).json()).tasks, [])
  assert.equal((await s.post({ action: 'toggle', id: add.id, done: true })).status, 404)
  await s.post({ action: 'delete', id: add.id })
  assert.equal(s.rows.length, 1)
  s.setOwner('')
  assert.equal((await s.route.GET()).status, 401)
  assert.equal((await s.post(add)).status, 401)
})

test('retries and explicit legacy imports do not duplicate or overwrite tasks', async () => {
  const s = setup()
  await s.post(add)
  await s.post(add)
  const old = { action: 'import', tasks: [{ day: '2026-12-29', task: { id: 101, text: 'Old task', cat: 'biz', done: false } }] }
  assert.equal((await (await s.post(old)).json()).imported, 1)
  assert.equal((await (await s.post(old)).json()).imported, 0)
  assert.equal(s.rows.length, 2)
  const legacy = s.rows.find((r) => r.id.startsWith('legacy_'))
  await s.post({ action: 'toggle', id: legacy.id, done: true })
  await s.post(old)
  assert.equal(legacy.done, true)
  const duplicate = { action: 'import', tasks: [...old.tasks, ...old.tasks] }
  assert.equal((await s.post(duplicate)).status, 400)
  assert.equal(s.rows.length, 2)
})

test('invalid dates, oversized tasks and malformed imports are rejected', async () => {
  const s = setup()
  assert.equal((await s.post({ ...add, day: '2026-02-30' })).status, 400)
  assert.equal((await s.post({ ...add, text: 'x'.repeat(121) })).status, 400)
  assert.equal((await s.post({ action: 'import', tasks: [{ day: '2026-01-01', task: { id: 1, text: 'x', cat: 'invalid', done: false } }] })).status, 400)
  assert.equal(s.rows.length, 0)
})

test('planner migration is public-only, locked down, and leaves existing browser data untouched', async () => {
  const migration = await readFile('prisma/migrations/20261230_planner_tasks/migration.sql', 'utf8')
  const page = await readFile('src/app/planner/page.tsx', 'utf8')
  assert.match(migration, /CREATE TABLE public\."planner_tasks"/)
  assert.match(migration, /ENABLE ROW LEVEL SECURITY/)
  assert.match(migration, /REVOKE ALL ON TABLE public\."planner_tasks" FROM PUBLIC/)
  assert.doesNotMatch(migration, /DROP\s+(?:TABLE|SCHEMA)/i)
  assert.doesNotMatch(page, /localStorage\.(?:removeItem|clear|setItem)\(/)
  assert.match(page, /Import browser tasks/)
  assert.match(page, /Download browser backup/)
})


test('daily reflections and carry-forward remain private and preserve the original day', async () => {
  const s = setup()
  await s.post(add)
  assert.equal((await s.post({ action: 'note', day: add.day, wentWell: 'Focused', improve: 'Rest' })).status, 200)
  assert.equal((await s.post({ action: 'note', day: add.day, wentWell: 'x'.repeat(2001), improve: '' })).status, 400)
  assert.equal((await s.post({ action: 'carry', id: add.id, day: '2027-01-01' })).status, 400)
  assert.equal((await s.post({ action: 'carry', id: add.id, day: '2026-12-31' })).status, 200)
  await s.post({ action: 'carry', id: add.id, day: '2026-12-31' })
  assert.equal(s.rows.length, 2)
  assert.equal(s.rows[0].day, add.day)
  assert.equal(s.rows[1].day, '2026-12-31')
  s.setOwner('bob')
  assert.deepEqual((await (await s.route.GET()).json()).notes, [])
  assert.equal((await s.post({ action: 'carry', id: add.id, day: '2026-12-31' })).status, 404)
  assert.equal(s.notes[0].wentWell, 'Focused')
})

test('daily habits prepare once, respect pause and ownership, and do not resurrect deleted tasks', async () => {
  const s = setup()
  const habit = { action: 'habit-add', id: add.id, day: add.day, text: 'Study', category: 'skill' }
  assert.equal((await s.post(habit)).status, 200)
  await s.post(habit)
  assert.equal(s.habits.length, 1)
  assert.equal((await (await s.post({ action: 'habits-prepare', day: add.day })).json()).prepared, 1)
  assert.equal((await (await s.post({ action: 'habits-prepare', day: add.day })).json()).prepared, 0)
  const taskId = s.rows[0].id
  await s.post({ action: 'delete', id: taskId })
  await s.post({ action: 'habits-prepare', day: add.day })
  assert.equal(s.rows.length, 0)
  await s.post({ action: 'habit-active', id: add.id, active: false })
  assert.equal((await (await s.post({ action: 'habits-prepare', day: '2026-12-31' })).json()).prepared, 0)
  s.setOwner('bob')
  assert.equal((await s.post({ action: 'habit-active', id: add.id, active: true })).status, 404)
  assert.deepEqual((await (await s.route.GET()).json()).habits, [])
  s.setOwner('alice')
  await s.post({ action: 'habit-active', id: add.id, active: true })
  assert.equal((await (await s.post({ action: 'habits-prepare', day: '2026-12-31' })).json()).prepared, 1)
})

test('streak handles incomplete or empty today, gaps, leap days and ignores future days', () => {
  const { plannerStreak } = loadTsModule<any>('src/lib/planner-stats.ts', {})
  const done = [{ done: true }]
  assert.equal(plannerStreak({ '2024-02-28': done, '2024-02-29': done, '2024-03-01': [{ done: false }], '2024-03-02': done }, '2024-03-01'), 2)
  assert.equal(plannerStreak({ '2024-02-28': done, '2024-02-29': done, '2024-03-01': done }, '2024-03-01'), 3)
  assert.equal(plannerStreak({ '2024-02-28': done }, '2024-03-01'), 0)
  assert.equal(plannerStreak({}, '2024-03-01'), 0)
})

test('daily planner migration adds only locked-down public tables', async () => {
  const sql = await readFile('prisma/migrations/20261231_planner_daily_tracking/migration.sql', 'utf8')
  for (const table of ['planner_notes', 'planner_habits', 'planner_habit_occurrences']) {
    assert.match(sql, new RegExp(`CREATE TABLE public\\."${table}"`))
    assert.match(sql, new RegExp(`ALTER TABLE public\\."${table}" ENABLE ROW LEVEL SECURITY`))
  }
  assert.doesNotMatch(sql, /\b(DROP|TRUNCATE)\b/i)
  assert.match(sql, /FROM anon/)
  assert.match(sql, /FROM authenticated/)
})
