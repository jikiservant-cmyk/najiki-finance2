-- Ledger integrity audit — run against production read-only.
--
-- Every number here must be 0. A non-zero result is money the system cannot
-- account for, and the shape of the query says which.
--
-- The platform-fee exclusion is not cosmetic. `isPlatformFeeType` in
-- src/lib/constants.ts lists the payment types that pay the PLATFORM, not a
-- tenant: an `account_activation` or `BUY_SMS` collection intentionally does
-- not credit a tenant wallet. Without the exclusion this audit reports twelve
-- "uncredited" payments on the current production data and every one of them is
-- correct behaviour — an audit that cries wolf is worse than no audit.
--
-- Same for `tenant_id IS NOT NULL` on payouts: a `PLT-OUT-` payout moves the
-- platform's own float out of the platform's LivePay account. The platform has
-- no tenant wallet, so "no debit entry" is the correct state, not a leak.

WITH fee_types AS (
  SELECT id FROM payment_types
  WHERE upper(code) IN (
    'SMS', 'BUY_SMS', 'SMS_TOPUP', 'ACTIVATION', 'ACCOUNT_ACTIVATION',
    'SUBSCRIPTION', 'MONTHLY_SUBSCRIPTION', 'PLATFORM_FEE'
  )
)
SELECT
  -- A tenant's money was collected and never credited: the tenant was paid-less
  -- for a successful collection. This is the most serious of the four.
  (SELECT count(*) FROM payment_intents p
    WHERE p.status = 'success'
      AND p.tenant_id IS NOT NULL
      AND p.payment_type_id NOT IN (SELECT id FROM fee_types)
      AND NOT EXISTS (
        SELECT 1 FROM ledger_entries le
        WHERE le.payment_intent_id = p.id AND le.direction = 'credit'
      )) AS success_collections_uncredited,

  -- A tenant withdrawal left without debiting its wallet: money left the
  -- provider account with nothing taken from the tenant who owed it.
  (SELECT count(*) FROM payout_intents p
    WHERE p.status IN ('success', 'processing')
      AND p.tenant_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM ledger_entries le
        WHERE le.payout_intent_id = p.id AND le.direction = 'debit'
      )) AS tenant_payouts_without_debit,

  -- A wallet below zero means an unbacked payout crossed the floor.
  (SELECT count(*) FROM wallet_accounts WHERE balance_minor < 0) AS negative_wallets,

  -- THE core invariant: a wallet must equal the signed sum of its own entries.
  -- If this is non-zero the balance can be spent but the ledger cannot explain
  -- it, which is exactly how a tenant ends up withdrawing money it never held.
  (SELECT count(*) FROM wallet_accounts w
    WHERE w.balance_minor <> (
      SELECT COALESCE(SUM(
        CASE WHEN le.direction = 'credit' THEN le.amount_minor
             ELSE -le.amount_minor END
      ), 0)
      FROM ledger_entries le WHERE le.wallet_id = w.id
    )) AS unbalanced_wallets,

  -- Entries pointing at a wallet that no longer exists: history destroyed.
  (SELECT count(*) FROM ledger_entries le
    WHERE le.wallet_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM wallet_accounts w WHERE w.id = le.wallet_id)
  ) AS orphan_entries;
