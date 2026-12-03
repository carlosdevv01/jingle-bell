DROP INDEX IF EXISTS public_api_rate_limits_updated_idx;
DROP TABLE IF EXISTS public_api_rate_limits;

ALTER TABLE mercadopago_webhooks
  DROP CONSTRAINT mercadopago_webhooks_status_check,
  ADD CONSTRAINT mercadopago_webhooks_status_check
    CHECK (status IN ('pending', 'processing', 'completed', 'ignored'));

DROP INDEX IF EXISTS orders_payment_recovery_due_idx;
DROP INDEX IF EXISTS orders_mercadopago_idempotency_key_unique_idx;
ALTER TABLE orders
  DROP COLUMN IF EXISTS payment_reconcile_next_at,
  DROP COLUMN IF EXISTS payment_reconcile_attempts,
  DROP COLUMN IF EXISTS payment_creation_attempts,
  DROP COLUMN IF EXISTS payment_creation_status,
  DROP COLUMN IF EXISTS payment_creation_fingerprint;
