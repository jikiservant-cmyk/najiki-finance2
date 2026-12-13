-- Make the migration chain replayable from EMPTY.
--
-- THE PROBLEM
-- -----------
-- `0_init` is a baseline written to match the schema as it stands NOW, not as
-- it stood on the day the project was baselined. It therefore creates objects
-- that later migrations also create, because those later migrations were
-- written for the *production* database, where the schema had been built by
-- `prisma db push` and a relation was missing.
--
-- There is exactly one such collision in this chain, and it is why the
-- "migrations apply cleanly to an empty database" CI job has failed on every
-- run since it was added:
--
--     ledger_entries.wallet_id -> wallet_accounts.id
--
-- `0_init` declares it (the `LedgerEntry.wallet` relation). `20261201_payouts`
-- adds it unconditionally, because on production there was no foreign key
-- there. On an empty database the constraint already exists by then, and the
-- deploy dies inside `20261201_payouts`:
--
--     ERROR: constraint "ledger_entries_wallet_id_fkey" for relation
--            "ledger_entries" already exists
--
-- leaving the database half-migrated.
--
-- WHY THIS MIGRATION IS NAMED THE WAY IT IS
-- -----------------------------------------
-- `prisma migrate deploy` applies pending migrations in directory-name order,
-- and the abort happens *inside* `20261201_payouts` — so a migration that sorts
-- after it can never run in time. This one must run after `0_init` (or there is
-- no constraint to remove) and before `20261201_payouts`.
--
-- The name is chosen against Prisma's actual comparator, which is
-- `a.localeCompare(b)` — NOT byte order. `localeCompare` ignores punctuation
-- and compares digit runs numerically, so the obvious `20261201000000_…`
-- (the canonical `migrate dev` shape) sorts LAST, after `20261201_payouts`,
-- and would silently do nothing. `20261201_ensure_wallet_fk` sorts between
-- `20261201_payout_rejections` and `20261201_payouts`, which is exactly the
-- window required.
--
-- WHAT IT DOES, AND WHY THAT IS SAFE IN BOTH DIRECTIONS
-- -----------------------------------------------------
-- The two databases need opposite things, and only one fact separates them:
-- whether `20261201_payouts` has already run.
--
--   * EMPTY DATABASE (and Prisma's shadow database, which has no
--     `_prisma_migrations` table at all) — `20261201_payouts` is pending. The
--     constraint created by `0_init` is therefore about to be re-added by that
--     migration, colliding with itself. This migration removes it first, and
--     `20261201_payouts` — which never re-runs on a database that already
--     applied it — recreates it exactly as written. End state: present.
--
--   * PRODUCTION — `20261201_payouts` is already recorded as applied, so it
--     will NOT run again. Dropping the constraint there would strand the
--     database permanently without the foreign key it was added for. So when
--     that migration is already applied, this does nothing at all.
--
-- Neither branch touches a row; the only DDL is a DROP CONSTRAINT that is
-- immediately undone by the migration this file exists to unblock.
--
-- WHY NOT EDIT `20261201_payouts` INSTEAD
-- ---------------------------------------
-- It is applied in the live database, and an applied migration whose checksum
-- changed is exactly what `tests/fixtures/applied-migrations.json` and
-- `tests/pentest-schema-deploy.test.ts` forbid: the deploy intended to fix
-- production would abort before applying anything. That test rejected precisely
-- this edit while the fix was being written, which is why it is a new migration
-- named to sort earlier instead.

-- EVERY identifier below is schema-qualified, on purpose.
--
-- This database is multi-tenant: `public` sits beside `hospital`, `sacco`,
-- `church`, `sacco_v3`, `school`, `business` and `kunity`, and several of them
-- carry a `ledger_entries` of their own. An unqualified
-- `to_regclass(''ledger_entries'')` resolves through `search_path`, so it can
-- match a SIBLING schema's table — and the `ALTER TABLE` that follows would then
-- drop a constraint inside that schema. `20261201_payouts` only ever touched
-- `public`, so nothing outside `public` may be touched here either.
DO $$
DECLARE
  payouts_already_applied BOOLEAN := FALSE;
BEGIN
  -- Absent on a shadow-database replay and on a genuinely empty schema, both of
  -- which must be treated as "`20261201_payouts` is still pending".
  IF to_regclass('public."_prisma_migrations"') IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
        FROM public."_prisma_migrations"
       WHERE migration_name = '20261201_payouts'
         AND finished_at IS NOT NULL
         AND rolled_back_at IS NULL
    ) INTO payouts_already_applied;
  END IF;

  IF NOT payouts_already_applied
     AND to_regclass('public."ledger_entries"') IS NOT NULL THEN
    ALTER TABLE public."ledger_entries"
      DROP CONSTRAINT IF EXISTS "ledger_entries_wallet_id_fkey";
  END IF;
END $$;
