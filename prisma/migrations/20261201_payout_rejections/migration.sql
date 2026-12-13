-- Payout rejections: record a withdrawal attempt that was refused before any
-- money was committed.
--
-- Why
-- ---
-- `handleCreatePayout` refuses a request in several places that all return
-- before `payout_intents.create`:
--
--   * unknown tenantCode                      404 PAYOUT_UNKNOWN_TENANT
--   * tenant has no provider credentials      503 ...
--   * credentials would fall back to platform 409 PAYOUT_TENANT_CREDENTIALS_REQUIRED
--   * amount below the floor / above ceiling  400 PAYOUT_BELOW_MINIMUM / _ABOVE_MAXIMUM
--
-- Returning before the insert is correct: `payout_intents` is the money table
-- and a row there must mean "the wallet was debited". The side effect was that
-- the ATTEMPT left no trace at all — a partner could call the endpoint
-- indefinitely and the database held no evidence it had ever tried.
--
-- This table records the refusal instead. It is write-only audit data: nothing
-- reads it on a money path, and a failure to insert it never changes the
-- response the caller receives.
--
-- Safe to re-run: every statement is guarded.

CREATE TABLE IF NOT EXISTS public.payout_rejections (
    id                TEXT         NOT NULL,
    application_id    TEXT         NOT NULL,
    tenant_id         TEXT,
    tenant_code       TEXT,
    http_status       INTEGER      NOT NULL,
    code              TEXT         NOT NULL,
    reason            TEXT         NOT NULL,
    detail            TEXT         NOT NULL,
    amount            DECIMAL(14,2),
    currency          VARCHAR,
    phone_number      TEXT,
    idempotency_key   TEXT,
    credential_source TEXT,
    stage             TEXT,
    created_at        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT payout_rejections_pkey PRIMARY KEY (id),
    -- RESTRICT, matching `PayoutRejection.application` in schema.prisma. A
    -- required relation with no `onDelete` is Restrict by default, and the
    -- schema is the authority the drift check compares against: this said
    -- CASCADE, so a database built by the chain disagreed with the datamodel.
    -- Deleting an application that has recorded refusals should be refused
    -- anyway — the table exists to prove what a partner was told.
    CONSTRAINT payout_rejections_application_id_fkey
        FOREIGN KEY (application_id) REFERENCES public.applications(id)
        ON UPDATE CASCADE ON DELETE RESTRICT,
    CONSTRAINT payout_rejections_tenant_id_fkey
        FOREIGN KEY (tenant_id) REFERENCES public.tenants(id)
        ON UPDATE CASCADE ON DELETE SET NULL
);

-- "What has this partner been refused for lately?"
CREATE INDEX IF NOT EXISTS payout_rejections_application_id_created_at_idx
    ON public.payout_rejections (application_id, created_at);

-- "Why does this tenant's payout never work?"
CREATE INDEX IF NOT EXISTS payout_rejections_tenant_id_created_at_idx
    ON public.payout_rejections (tenant_id, created_at);

-- "How often is this specific refusal happening?"
CREATE INDEX IF NOT EXISTS payout_rejections_code_created_at_idx
    ON public.payout_rejections (code, created_at);

-- ── Harden the table ────────────────────────────────────────────────────────
-- Same contract as the other payout tables: the gateway reads and writes this
-- exclusively through Prisma with the service role. `anon` / `authenticated`
-- reach it through the Supabase Data API unless RLS says otherwise, and this
-- table names partner applications and tenant codes — so it is denied by
-- default rather than left to the schema's defaults.
--
-- Guarded because a plain Postgres in CI has no Supabase roles.

DO $harden$
BEGIN
    IF to_regclass('public.payout_rejections') IS NOT NULL THEN
        ALTER TABLE public.payout_rejections ENABLE ROW LEVEL SECURITY;

        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
            EXECUTE 'REVOKE ALL ON public.payout_rejections FROM anon';
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
            EXECUTE 'REVOKE ALL ON public.payout_rejections FROM authenticated';
        END IF;
    END IF;
END
$harden$;
