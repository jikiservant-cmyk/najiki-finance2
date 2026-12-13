-- Per-tenant Na'jiki API keys (SACCO tenants only, in practice).
--
-- Why
-- ---
-- The gateway's API key lives on `applications`, not `tenants`. `sacco` is the
-- only application whose tenants are separate organisations that each own their
-- own money, so kun-sac and lun-sac authenticate with the *same* key — and
-- `tenantCode` is a label the caller chooses, not a boundary the credential
-- enforces. One key therefore carries full authority over every SACCO tenant's
-- wallet: it can create a payout that debits another tenant, credit another
-- tenant, read another tenant's payment and payout, and shares one rate-limit
-- bucket with its siblings.
--
-- This migration adds the columns needed to authenticate a key *as a tenant*.
-- It is additive and changes no behaviour: nothing reads these columns until
-- `findApplicationByApiKey` learns to look at them.
--
-- Shape mirrors `applications` deliberately — `api_key_hash` (SHA-256, never
-- the plaintext), `api_key_hint` (last four characters, not secret), and
-- `api_key_rotated_at` for the audit trail. The same reasoning as
-- `api-keys.ts` applies: 256 bits from a CSPRNG means no salt is needed, and
-- the hash is namespaced so it cannot collide with a hash of the same value
-- stored for an application.
--
-- NULL means "this tenant has no key of its own yet" and is the expected state
-- for every tenant until an operator issues one. Tenants with a NULL hash keep
-- authenticating via their application key, so the migration has no cutover
-- cliff.

ALTER TABLE public."tenants" ADD COLUMN "api_key_hash" TEXT;
ALTER TABLE public."tenants" ADD COLUMN "api_key_hint" TEXT;
ALTER TABLE public."tenants" ADD COLUMN "api_key_rotated_at" TIMESTAMP(3);

-- A key hash is globally unique: the same key must never authenticate two
-- different tenants, or a single credential would span organisations.
CREATE UNIQUE INDEX "tenants_api_key_hash_key" ON public."tenants" ("api_key_hash");
