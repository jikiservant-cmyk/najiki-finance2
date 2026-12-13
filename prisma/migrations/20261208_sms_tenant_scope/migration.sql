-- Attribute each SMS to the tenant that sent it.
--
-- Why
-- ---
-- `sms_messages` records `application_id` but no tenant. Once a tenant can hold
-- its own API key, "which tenant sent this" is the difference between a tenant
-- key reading its own delivery status and reading a sibling SACCO's. Without a
-- column there is nothing to scope on, and the status endpoint can only filter
-- by application — i.e. by every tenant in it.
--
-- Nullable on purpose. Messages sent before this migration, and messages sent
-- by an application-level key, are legitimately tenant-less; a NULL means "not
-- attributed", never "attributed to nobody in particular and therefore
-- everyone". A tenant key can only read rows carrying its own id.
--
-- ON DELETE SET NULL rather than CASCADE: deleting a tenant must not delete
-- the messaging history that proves what was sent.

ALTER TABLE public."sms_messages" ADD COLUMN "tenant_id" TEXT;

ALTER TABLE public."sms_messages"
  ADD CONSTRAINT "sms_messages_tenant_id_fkey"
  FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "sms_messages_tenant_id_created_at_idx"
  ON public."sms_messages" ("tenant_id", "created_at");
