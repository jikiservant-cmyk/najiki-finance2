-- Send money / withdrawals ("payouts").
--
-- Until now the ledger was credit-only: `WalletAccount.balance_minor` could
-- only grow, and the only entry type ever written was `payment_in`. This adds
-- the disbursement side — a payout intent per withdrawal, its audit trail, its
-- partner notification, and the debit/reversal entries that move the money out
-- of the tenant wallet.
--
-- Ordering is deliberate:
--   1. read-only helpers      — no locks
--   2. ALTER on ledger_entries — the only change to an existing table
--   3. CREATE TABLEs          — plus a backfill that references ledger_entries
--
-- New columns on `ledger_entries` are nullable, so existing rows need no
-- rewrite and the index build does not touch the table's data.

-- ── 1. Helpers ──────────────────────────────────────────────────────────────
-- Guarded wrappers so the "harden the new public tables" steps below are
-- idempotent and safe on a database where the Supabase `anon` /
-- `authenticated` roles do not exist (e.g. a plain Postgres in CI).

CREATE OR REPLACE FUNCTION pg_temp.enable_rls_if_table_exists(target_table text)
RETURNS void AS $fn$
BEGIN
    IF to_regclass(target_table) IS NOT NULL THEN
        EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', target_table);
    END IF;
END
$fn$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION pg_temp.revoke_api_roles_if_table_exists(target_table text)
RETURNS void AS $fn$
DECLARE
    role_name text;
BEGIN
    IF to_regclass(target_table) IS NULL THEN
        RETURN;
    END IF;

    FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
            EXECUTE format('REVOKE ALL ON TABLE %s FROM %I', target_table, role_name);
        END IF;
    END LOOP;
END
$fn$ LANGUAGE plpgsql;

-- ── 2. Ledger: link entries to the payout that produced them ────────────────

ALTER TABLE "ledger_entries" ADD COLUMN "payout_intent_id" TEXT;
CREATE INDEX "ledger_entries_payout_intent_id_idx" ON "ledger_entries" ("payout_intent_id");

-- ── 3. Payout tables ────────────────────────────────────────────────────────

CREATE TABLE "payout_intents" (
    "id"                   TEXT NOT NULL,
    "application_id"       TEXT NOT NULL,
    "tenant_id"            TEXT,
    "provider_id"          TEXT NOT NULL,
    "external_entity_id"   TEXT,
    "reference"            TEXT NOT NULL,
    "idempotency_key"      TEXT NOT NULL,
    "amount"               DECIMAL(14,2) NOT NULL,
    "currency"             TEXT NOT NULL DEFAULT 'UGX',
    "phone_number"         TEXT NOT NULL,
    "provider_payout_id"   TEXT,
    "status"               TEXT NOT NULL DEFAULT 'pending',
    "metadata"             TEXT NOT NULL DEFAULT '{}',
    "failure_reason"       TEXT,
    "ambiguous"            BOOLEAN NOT NULL DEFAULT false,
    "created_at"           TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at"           TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at"         TIMESTAMP(3),
    "last_polled_at"       TIMESTAMP(3),
    "phone_redacted_at"    TIMESTAMP(3),

    CONSTRAINT "payout_intents_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "payout_intents_reference_key" ON "payout_intents" ("reference");
CREATE UNIQUE INDEX "payout_intents_application_id_idempotency_key_key"
    ON "payout_intents" ("application_id", "idempotency_key");
CREATE INDEX "payout_intents_status_last_polled_at_idx"
    ON "payout_intents" ("status", "last_polled_at");
CREATE INDEX "payout_intents_application_id_status_created_at_idx"
    ON "payout_intents" ("application_id", "status", "created_at");
CREATE INDEX "payout_intents_tenant_id_idx" ON "payout_intents" ("tenant_id");
CREATE INDEX "payout_intents_provider_payout_id_idx" ON "payout_intents" ("provider_payout_id");

CREATE TABLE "payout_transactions" (
    "id"                    TEXT NOT NULL,
    "payout_intent_id"      TEXT NOT NULL,
    "status"                TEXT NOT NULL,
    "raw_provider_response" TEXT,
    "note"                  TEXT,
    "created_at"            TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payout_transactions_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "payout_transactions_payout_intent_id_idx"
    ON "payout_transactions" ("payout_intent_id");
CREATE INDEX "payout_transactions_created_at_idx" ON "payout_transactions" ("created_at");

CREATE TABLE "payout_notifications" (
    "id"                   TEXT NOT NULL,
    "payout_intent_id"     TEXT NOT NULL,
    "application_id"       TEXT NOT NULL,
    "url"                  TEXT NOT NULL,
    "payload"              TEXT NOT NULL,
    "status"               TEXT NOT NULL DEFAULT 'pending',
    "attempt_count"        INTEGER NOT NULL DEFAULT 0,
    "max_attempts"         INTEGER NOT NULL DEFAULT 5,
    "last_attempt_at"      TIMESTAMP(3),
    "next_retry_at"        TIMESTAMP(3),
    "last_response_status" INTEGER,
    "last_response_body"   TEXT,
    "created_at"           TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at"           TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payout_notifications_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "payout_notifications_payout_intent_id_idx"
    ON "payout_notifications" ("payout_intent_id");
CREATE INDEX "payout_notifications_status_next_retry_at_idx"
    ON "payout_notifications" ("status", "next_retry_at");

-- Foreign keys are added after every table exists so creation order cannot
-- matter. Nothing is deleted here, so the restrictive defaults are correct:
-- a tenant, provider or application (or a payout) that a ledger entry points at
-- must never be removable while that history exists.

ALTER TABLE "payout_intents"
    ADD CONSTRAINT "payout_intents_application_id_fkey"
    FOREIGN KEY ("application_id") REFERENCES "applications"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

-- `tenant_id` is optional, so Prisma's default action for this relation is
-- SET NULL — matching `payment_intents_tenant_id_fkey`, not the RESTRICT used
-- for the required relations above. Declaring RESTRICT here would be safe but
-- would disagree with the schema and surface as drift on the next
-- `prisma migrate diff`.
ALTER TABLE "payout_intents"
    ADD CONSTRAINT "payout_intents_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "payout_intents"
    ADD CONSTRAINT "payout_intents_provider_id_fkey"
    FOREIGN KEY ("provider_id") REFERENCES "providers"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "payout_transactions"
    ADD CONSTRAINT "payout_transactions_payout_intent_id_fkey"
    FOREIGN KEY ("payout_intent_id") REFERENCES "payout_intents"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "payout_notifications"
    ADD CONSTRAINT "payout_notifications_payout_intent_id_fkey"
    FOREIGN KEY ("payout_intent_id") REFERENCES "payout_intents"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "payout_notifications"
    ADD CONSTRAINT "payout_notifications_application_id_fkey"
    FOREIGN KEY ("application_id") REFERENCES "applications"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

-- `ledger_entries.payout_intent_id` is nullable (collection entries leave it
-- NULL), so — exactly like the existing `ledger_entries_payment_intent_id_fkey`
-- — the relation is SET NULL on delete. This constraint is what makes the
-- payout column a real reference rather than an informal one; without it the
-- schema and the database disagree.
ALTER TABLE "ledger_entries"
    ADD CONSTRAINT "ledger_entries_payout_intent_id_fkey"
    FOREIGN KEY ("payout_intent_id") REFERENCES "payout_intents"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

-- `ledger_entries.wallet_id` had NO foreign key on the live database (the
-- schema was pushed rather than migrated, so every relation was advisory). A
-- ledger entry that points at a wallet which does not exist is an
-- un-reconcilable row, so the reference is made real here. The money value never
-- dangles; only the pointer did.
ALTER TABLE "ledger_entries"
    ADD CONSTRAINT "ledger_entries_wallet_id_fkey"
    FOREIGN KEY ("wallet_id") REFERENCES "wallet_accounts"("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

-- ── 4. Harden the new public tables ─────────────────────────────────────────
-- These hold customer phone numbers and money movements, and they are created
-- in the `public` schema — which Supabase exposes through the browser Data API.
-- `npm run db:harden` covers the tables that existed when it was written; a new
-- table that skips this step is readable by anyone holding the anon key.

SELECT pg_temp.enable_rls_if_table_exists('"payout_intents"');
SELECT pg_temp.enable_rls_if_table_exists('"payout_transactions"');
SELECT pg_temp.enable_rls_if_table_exists('"payout_notifications"');
SELECT pg_temp.revoke_api_roles_if_table_exists('"payout_intents"');
SELECT pg_temp.revoke_api_roles_if_table_exists('"payout_transactions"');
SELECT pg_temp.revoke_api_roles_if_table_exists('"payout_notifications"');

-- ── 5. Money-path guards ────────────────────────────────────────────────────
-- These hold even if the application has a bug, which is the point: an
-- application-level check protects the paths you remembered, a constraint
-- protects the ones you did not.

-- A zero amount is a no-op that still writes a ledger row; a negative amount
-- turns a debit into a credit. Neither may be storable.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payout_intents_amount_positive') THEN
        ALTER TABLE "payout_intents"
            ADD CONSTRAINT "payout_intents_amount_positive" CHECK ("amount" > 0);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ledger_entries_amount_positive') THEN
        ALTER TABLE "ledger_entries"
            ADD CONSTRAINT "ledger_entries_amount_positive" CHECK ("amount_minor" > 0);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'payment_intents_amount_positive') THEN
        ALTER TABLE "payment_intents"
            ADD CONSTRAINT "payment_intents_amount_positive" CHECK ("amount" > 0);
    END IF;
END $$;

-- Keep `updated_at` truthful without application cooperation. No Prisma
-- relation has a trigger, so a row updated by a raw statement would otherwise
-- carry a stale timestamp — and the reconciliation sweep orders by it.
CREATE OR REPLACE FUNCTION public.touch_updated_at()
RETURNS trigger AS $touch$
BEGIN
    NEW."updated_at" := now();
    RETURN NEW;
END;
$touch$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "payout_intents_touch_updated_at" ON "payout_intents";
CREATE TRIGGER "payout_intents_touch_updated_at"
    BEFORE UPDATE ON "payout_intents"
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

DROP TRIGGER IF EXISTS "payout_notifications_touch_updated_at" ON "payout_notifications";
CREATE TRIGGER "payout_notifications_touch_updated_at"
    BEFORE UPDATE ON "payout_notifications"
    FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
