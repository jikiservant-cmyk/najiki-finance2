/**
 * An in-memory stand-in for the Prisma client, for webhook route tests.
 *
 * It implements only the query surface the webhook paths actually use, with
 * Prisma-like semantics where those semantics matter to the code under test:
 *
 *   * `findFirst` / `findUnique` / `findMany` honour `where` equality filters
 *     and the `{ in: [...] }` operator,
 *   * `create` throws a `P2002`-coded error on a duplicate `signatureHash`,
 *     because the webhook route's concurrent-delivery branch is written
 *     against exactly that behaviour,
 *   * `update` supports `{ increment: n }`,
 *   * `upsert` behaves like a real upsert.
 *
 * Rows are seeded with their relations already attached (`application`,
 * `tenant`, `paymentType`, `provider`); `include`/`select` are accepted and
 * ignored, which matches what the callers read.
 */

export type Row = Record<string, any>

export interface FakeDbSeed {
  provider?: Row[]
  paymentIntent?: Row[]
  webhookLog?: Row[]
  paymentTransaction?: Row[]
  application?: Row[]
  internalNotification?: Row[]
  tenant?: Row[]
  walletAccount?: Row[]
  ledgerEntry?: Row[]
  [table: string]: Row[] | undefined
}

const TABLE_NAMES = [
  'provider',
  'paymentIntent',
  'webhookLog',
  'paymentTransaction',
  'application',
  'internalNotification',
  'tenant',
  'walletAccount',
  'ledgerEntry',
  'adminUser',
  'tenantProviderConfig',
  'smsMessage',
  // Referenced by the deposit handler when a request names a `paymentTypeCode`.
  'paymentType',
  // Disbursements. Same semantics as the collection tables — the payout tests
  // drive the real `payouts.ts` through this stand-in.
  'payoutIntent',
  'payoutTransaction',
  'payoutNotification',
  // Refusals recorded before any money was committed. Write-only from the
  // handler's point of view; the tests read it back to assert the audit trail.
  'payoutRejection',
] as const

/**
 * Strip Prisma `omit` columns from a returned row.
 *
 * Prisma's `select` is left unimplemented on purpose — several callers select a
 * field subset while the tests rely on the seeded relations being present, and
 * quietly narrowing those would turn a passing test into a false one. `omit` is
 * implemented because the setup route depends on it for something load-bearing:
 * never returning an API-key hash or the encrypted webhook secret.
 */
function project<T>(row: T, args?: { omit?: Record<string, boolean> }): T {
  if (!row || !args?.omit) return row
  const copy = { ...(row as any) }
  for (const key of Object.keys(args.omit)) {
    if (args.omit[key]) delete copy[key]
  }
  return copy as T
}

function clone<T>(value: T): T {
  return value === undefined ? value : (structuredClone(value) as T)
}

function matchesCondition(value: any, condition: any): boolean {
  if (condition === null || condition === undefined) return value === condition
  if (typeof condition !== 'object' || condition instanceof Date) return value === condition
  if (Array.isArray(condition)) return condition.includes(value)

  if ('in' in condition) return (condition.in as any[]).includes(value)
  if ('notIn' in condition) return !(condition.notIn as any[]).includes(value)
  if ('not' in condition) return value !== condition.not
  if ('equals' in condition) return value === condition.equals

  // Range filters. Dates and numbers compare with < / > directly, which is what
  // the cron workers rely on (`createdAt: { lte, gte }`, `lastPolledAt: { lte }`).
  if ('lte' in condition || 'lt' in condition || 'gte' in condition || 'gt' in condition) {
    if (value === null || value === undefined) return false
    const compare = (bound: any) =>
      bound instanceof Date ? new Date(value).getTime() - bound.getTime() : Number(value) - Number(bound)
    if ('lte' in condition && !(compare(condition.lte) <= 0)) return false
    if ('lt' in condition && !(compare(condition.lt) < 0)) return false
    if ('gte' in condition && !(compare(condition.gte) >= 0)) return false
    if ('gt' in condition && !(compare(condition.gt) > 0)) return false
    return true
  }

  return value === condition
}

/**
 * Prisma's compound-unique selectors arrive as `where: { tenantId_appCode_currency: {...} }`.
 * Without this, a lookup by compound key silently matched nothing and the caller
 * took the "wallet does not exist" branch — which, in the ledger tests, hid a
 * second credit behind a second wallet.
 */
const COMPOUND_UNIQUE_KEYS: Record<string, string[]> = {
  tenantId_appCode_currency: ['tenantId', 'appCode', 'currency'],
}

function matchesWhere(row: Row, where: Row | undefined): boolean {
  if (!where) return true
  return Object.entries(where).every(([key, condition]) => {
    const compound = COMPOUND_UNIQUE_KEYS[key]
    if (compound) {
      if (!condition || typeof condition !== 'object') return false
      return compound.every((field) => row[field] === (condition as Row)[field])
    }
    if (key === 'AND') return (condition as Row[]).every((c) => matchesWhere(row, c))
    if (key === 'OR') return (condition as Row[]).some((c) => matchesWhere(row, c))
    if (key === 'NOT') return !matchesWhere(row, condition as Row)
    return matchesCondition(row[key], condition)
  })
}

export interface FakeDb {
  [table: string]: any
  rows: Record<string, Row[]>
  $transaction: (arg: any) => Promise<any>
  reset: () => void
}


/**
 * Resolve Prisma `include` the way the database would.
 *
 * `include` used to be accepted and ignored, on the premise that rows are
 * seeded with their relations already attached. That premise is false for any
 * row the code under test CREATES: a deposit handler inserts a `paymentIntent`
 * with a `tenantId`, and `completePayment` then reads it with
 * `include: { application: true, tenant: true, paymentType: true }`. Ignoring
 * the include left those relations undefined and the credit never happened —
 * so an end-to-end test of the money path could not be written at all, and the
 * one that was written silently exercised a different branch.
 *
 * Relations are derived from the foreign keys, which is what Prisma does:
 *   tenantId      → tenant
 *   applicationId → application
 *   paymentTypeId → paymentType
 *   providerId    → provider
 */
function attachRelations(row: Row | null, args: { include?: Row; select?: Row } | undefined, rows: Record<string, Row[]>): Row | null {
  if (!row) return row
  const include = args?.include
  const spec = include && typeof include === 'object' ? include : args?.select
  if (!spec || typeof spec !== 'object') return row

  const out = { ...row }
  const FKS: Record<string, string> = {
    tenant: 'tenantId',
    application: 'applicationId',
    paymentType: 'paymentTypeId',
    provider: 'providerId',
  }
  for (const [relation, field] of Object.entries(FKS)) {
    if (!(relation in (spec as Row)) || (spec as Row)[relation] === false) continue
    if (out[relation] !== undefined) continue // already attached at seed time
    const fk = out[field]
    if (fk === null || fk === undefined) {
      out[relation] = null
      continue
    }
    out[relation] = rows[relation]?.find((r) => r.id === fk) ?? null
  }
  return out
}

export function createFakeDb(seed: FakeDbSeed = {}): FakeDb {
  const rows: Record<string, Row[]> = {}
  for (const table of TABLE_NAMES) rows[table] = []
  for (const [table, values] of Object.entries(seed)) {
    rows[table] = (values ?? []).map((row) => clone(row))
  }

  let counter = 0
  const nextId = (prefix: string) => `${prefix}_${++counter}`

  const model = (table: string) => ({
    async findUnique({ where, omit, include, select }: { where: Row; omit?: Row; include?: Row; select?: Row }) {
      const found = rows[table].find((row) => matchesWhere(row, where)) ?? null
      return project(attachRelations(clone(found), { include, select }, rows), { omit })
    },

    async findFirst(args: { where?: Row; orderBy?: any; omit?: Row; include?: Row; select?: Row } = {}) {
      const found = rows[table].find((row) => matchesWhere(row, args.where)) ?? null
      return project(attachRelations(clone(found), args, rows), args)
    },

    async findMany(args: { where?: Row; take?: number; orderBy?: any; omit?: Row; include?: Row; select?: Row } = {}) {
      let result = rows[table].filter((row) => matchesWhere(row, args.where))
      if (typeof args.take === 'number') result = result.slice(0, args.take)
      return clone(result).map((row) => project(attachRelations(row, args, rows), args))
    },

    async count(args: { where?: Row } = {}) {
      return rows[table].filter((row) => matchesWhere(row, args.where)).length
    },

    async create({ data }: { data: Row }) {
      if (table === 'webhookLog' && data.signatureHash) {
        const clash = rows.webhookLog.find((row) => row.signatureHash === data.signatureHash)
        if (clash) {
          const error: any = new Error('Unique constraint failed on the fields: (`signature_hash`)')
          error.code = 'P2002'
          error.meta = { target: ['signature_hash'] }
          throw error
        }
      }

      const row: Row = {
        id: nextId(table),
        createdAt: new Date(),
        ...data,
      }
      rows[table].push(row)
      return clone(row)
    },

    async update({ where, data, omit }: { where: Row; data: Row; omit?: Row }) {
      const row = rows[table].find((candidate) => matchesWhere(candidate, where))
      if (!row) {
        const error: any = new Error(`No ${table} found for update`)
        error.code = 'P2025'
        throw error
      }
      applyUpdate(row, data)
      return project(clone(row), { omit })
    },

    async updateMany({ where, data }: { where: Row; data: Row }) {
      const targets = rows[table].filter((row) => matchesWhere(row, where))
      for (const row of targets) applyUpdate(row, data)
      return { count: targets.length }
    },

    async upsert({ where, create, update }: { where: Row; create: Row; update: Row }) {
      const existing = rows[table].find((row) => matchesWhere(row, where))
      if (existing) {
        applyUpdate(existing, update)
        return clone(existing)
      }
      return model(table).create({ data: create })
    },
  })

  function applyUpdate(row: Row, data: Row) {
    for (const [key, value] of Object.entries(data)) {
      if (value && typeof value === 'object' && !(value instanceof Date) && 'increment' in value) {
        row[key] = (row[key] ?? 0) + (value as any).increment
      } else if (value && typeof value === 'object' && !(value instanceof Date) && 'decrement' in value) {
        // Withdrawals decrement the wallet balance. BigInt stays BigInt, which
        // is what makes the overdraft assertions meaningful.
        row[key] = (row[key] ?? 0) - (value as any).decrement
      } else {
        row[key] = clone(value)
      }
    }
    row.updatedAt = new Date()
  }

  const db: FakeDb = {
    rows,
    $transaction: async (arg: any) => {
      if (typeof arg === 'function') return arg(db)
      return Promise.all(arg)
    },
    // The advisory lock that serialises sends inside a transaction. A test has
    // one process and no concurrency, so taking the lock is a no-op — but the
    // call has to exist, or code that opens a transaction cannot be exercised
    // at all (which is why SMS idempotency had no test).
    $queryRawUnsafe: async () => [{ 'pg_advisory_xact_lock': 'noop' }],
    reset: () => {
      for (const table of TABLE_NAMES) rows[table] = []
    },
  }

  for (const table of TABLE_NAMES) db[table] = model(table)

  return db
}
