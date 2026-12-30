/** Consecutive fully-completed, nonempty days ending today or yesterday.
 * Today is allowed to be in progress; future dates are ignored. */
export function plannerStreak(data: Record<string, { done: boolean }[]>, today: string): number {
  const cursor = new Date(`${today}T00:00:00.000Z`)
  const complete = (key: string) => !!data[key]?.length && data[key].every((task) => task.done)
  if (!complete(today)) cursor.setUTCDate(cursor.getUTCDate() - 1)
  let count = 0
  while (complete(cursor.toISOString().slice(0, 10))) {
    count++
    cursor.setUTCDate(cursor.getUTCDate() - 1)
  }
  return count
}
