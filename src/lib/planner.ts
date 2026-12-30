import { createHash } from 'node:crypto'
import { z } from 'zod'

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const date = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}, 'Invalid date')
const category = z.enum(['skill', 'biz', 'ops'])
const text = z.string().trim().min(1).max(120)
const legacyItem = z.object({ id: z.union([z.string().min(1).max(128), z.number().finite()]), text, cat: category, done: z.boolean() })
export const plannerMutation = z.discriminatedUnion('action', [
  z.object({ action: z.literal('add'), id: z.string().uuid(), day, text, category }),
  z.object({ action: z.literal('toggle'), id: z.string().min(1).max(80), done: z.boolean() }),
  z.object({ action: z.literal('delete'), id: z.string().min(1).max(80) }),
  z.object({ action: z.literal('note'), day, wentWell: z.string().max(2000), improve: z.string().max(2000) }),
  z.object({ action: z.literal('carry'), id: z.string().min(1).max(80), day }),
  z.object({ action: z.literal('habit-add'), id: z.string().uuid(), day, text, category }),
  z.object({ action: z.literal('habit-active'), id: z.string().uuid(), active: z.boolean() }),
  z.object({ action: z.literal('habits-prepare'), day }),
  z.object({ action: z.literal('import'), tasks: z.array(z.object({ day, task: legacyItem })).max(5000) }),
])

/** Stable within a user's planner, so retrying an import cannot create duplicates. */
export function legacyPlannerId(day: string, id: string | number): string {
  return `legacy_${createHash('sha256').update(JSON.stringify([day, typeof id, id])).digest('hex')}`
}

/** Stable IDs make retries of a copy or daily habit safe. */
export function derivedPlannerId(kind: 'carry' | 'habit', source: string, day: string): string {
  return `${kind}_${createHash('sha256').update(JSON.stringify([source, day])).digest('hex')}`
}
