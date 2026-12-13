-- Scope SMS idempotency to the tenant, not just the application.
--
-- WHY
-- ---
-- `idempotency_key` is supplied by the caller (a partner's UUID, or in some
-- integrations an order id). With `UNIQUE (application_id, idempotency_key)`
-- every tenant of an application shares one key namespace, so tenant B could
-- present tenant A's key:
--
--   * the dedup lookup in `smsStore.createOrGet` matched A's row and returned
--     it — B received a message record it never created (id, reference,
--     attribution), and a send that should have happened was suppressed as
--     "already sent";
--   * once the lookup was correctly scoped by tenant, B's legitimate insert hit
--     this constraint instead and failed with 23505.
--
-- Both outcomes are wrong, and both come from the same missing column in the
-- key. Tenant-scoping the constraint makes the database agree with the store.
--
-- SAFETY
-- ------
-- NULLs are distinct in Postgres, so:
--   * rows sent without an idempotency key are unaffected (no uniqueness);
--   * tenant-less rows are unaffected by each other;
--   * the replacement is strictly MORE permissive than the old constraint, so
--     it cannot fail on existing data — every value valid under
--     (application_id, idempotency_key) is valid under the wider key.
--
-- Requires `sms_messages.tenant_id` (migration 20261208_sms_tenant_scope).

DROP INDEX IF EXISTS public."sms_messages_application_id_idempotency_key_key";

CREATE UNIQUE INDEX "sms_messages_application_id_tenant_id_idempotency_key_key"
  ON public."sms_messages" ("application_id", "tenant_id", "idempotency_key");
