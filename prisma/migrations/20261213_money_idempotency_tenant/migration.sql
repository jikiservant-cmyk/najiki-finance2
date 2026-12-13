-- Scope money idempotency to the tenant, not just the application.
--
-- WHY
-- ---
-- `idempotency_key` is supplied by the caller. Both money tables shared one key
-- namespace too widely:
--
--   * `payout_intents` is uniquely keyed on (application_id, idempotency_key),
--     so every tenant of an application shared it;
--   * `payment_intents` is uniquely keyed on `idempotency_key` ALONE — a single
--     global namespace for every application in the database. Two unrelated
--     partners that both chose `inv-1` collide, which surfaces as a 500 on the
--     second one's insert.
--
-- On a collision the handlers look the row up by (application, key) and replay
-- it. Scoped only by application that returned a SIBLING tenant's row:
--
--     { paymentId: <another tenant's payment>, reference: ..., status: ... }
--
-- so tenant B, by presenting a key tenant A had used, received A's payment
-- identifiers while B's own deposit was never created — and on the payout side
-- B's withdrawal silently did not happen.
--
-- SAFETY
-- ------
-- The replacement key is strictly MORE permissive than either old one: every
-- triple valid under (application_id, idempotency_key) — or under
-- (idempotency_key) alone — is valid under
-- (application_id, tenant_id, idempotency_key). It therefore cannot fail on
-- existing data. Verified against production before writing: 225 keyed
-- payments and 2 keyed payouts, zero duplicates under the new key.
--
-- NULLs are distinct in Postgres, so rows without a key and tenant-less rows
-- are unaffected.
--
-- BOTH old index names are dropped because the deployed database and
-- `schema.prisma` had drifted apart: the schema declared an application-scoped
-- payment index that was never applied, while production carried a global one.
-- `DROP INDEX IF EXISTS` makes this idempotent either way.

-- ── payment_intents ─────────────────────────────────────────────────────────
DROP INDEX IF EXISTS public."payment_intents_idempotency_key_key";
DROP INDEX IF EXISTS public."payment_intents_application_id_idempotency_key_key";

CREATE UNIQUE INDEX "payment_intents_application_id_tenant_id_idempotency_key_key"
  ON public."payment_intents" ("application_id", "tenant_id", "idempotency_key");

-- ── payout_intents ──────────────────────────────────────────────────────────
DROP INDEX IF EXISTS public."payout_intents_application_id_idempotency_key_key";
DROP INDEX IF EXISTS public."payout_intents_idempotency_key_key";

CREATE UNIQUE INDEX "payout_intents_application_id_tenant_id_idempotency_key_key"
  ON public."payout_intents" ("application_id", "tenant_id", "idempotency_key");
