-- Give each tenant its own OUTBOUND webhook signing secret.
--
-- Why
-- ---
-- `applications.webhook_secret_encrypted` is one secret per application, and an
-- application holds many tenants: 24 under `school`, 11 under `church`, 2 under
-- `sacco`. Every outbound notification from every one of those tenants is signed
-- with the same key, so the secret handed to one SACCO's deployment is also
-- sufficient to sign a notification that the other SACCO's deployment would
-- verify. Per-tenant API keys already scope *inbound* calls to one tenant; this
-- is the outbound half of the same boundary, and unlike the inbound half it
-- cannot be closed by validating a payload field — a signature is only as
-- scoped as the key that produced it.
--
-- How it is resolved (see `resolveOutboundSigningSecrets`)
-- -------------------------------------------------------
-- The tenant's own secret signs. When a tenant has none, the application secret
-- still signs and is offered as a fallback candidate, but the delivery logs that
-- it did so — the same "read it, never silently" rule the plaintext provider
-- credential guard follows. Nothing about the wire format changes, so a partner
-- verifier keeps working with either key.
--
-- Nullable on purpose: every existing row is NULL, and NULL means "signs with
-- the application secret", which is exactly today's behaviour. Populating the
-- column is a separate, explicit act.
--
-- AES-256-GCM ciphertext under APP_ENCRYPTION_KEY, not a hash: HMAC signing
-- needs the plaintext back, and an API key stored only as a SHA-256 hash is
-- already handled separately (`api_key_hash`).

ALTER TABLE public."tenants" ADD COLUMN "webhook_secret_encrypted" TEXT;

COMMENT ON COLUMN public."tenants"."webhook_secret_encrypted" IS
  'AES-256-GCM ciphertext of this tenant''s outbound webhook signing secret. NULL = sign with the application secret.';
