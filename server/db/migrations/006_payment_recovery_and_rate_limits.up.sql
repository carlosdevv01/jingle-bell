ALTER TABLE orders
  ADD COLUMN payment_creation_fingerprint TEXT,
  ADD COLUMN payment_creation_status TEXT NOT NULL DEFAULT 'not_started'
    CHECK (payment_creation_status IN ('not_started', 'prepared', 'indeterminate', 'created')),
  ADD COLUMN payment_creation_attempts INTEGER NOT NULL DEFAULT 0
    CHECK (payment_creation_attempts >= 0),
  ADD COLUMN payment_reconcile_attempts INTEGER NOT NULL DEFAULT 0
    CHECK (payment_reconcile_attempts >= 0),
  ADD COLUMN payment_reconcile_next_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX orders_payment_recovery_due_idx
  ON orders (payment_reconcile_next_at, created_at)
  WHERE payment_provider = 'mercadopago'
    AND payment_status IN ('pending', 'authorized', 'in_process', 'in_mediation')
    AND payment_creation_status <> 'not_started'
    AND stock_released = FALSE;

CREATE UNIQUE INDEX orders_mercadopago_idempotency_key_unique_idx
  ON orders (payment_idempotency_key)
  WHERE payment_provider = 'mercadopago' AND payment_idempotency_key IS NOT NULL;

ALTER TABLE mercadopago_webhooks
  DROP CONSTRAINT mercadopago_webhooks_status_check,
  ADD CONSTRAINT mercadopago_webhooks_status_check
    CHECK (status IN ('pending', 'processing', 'completed', 'ignored', 'dead_letter'));

CREATE TABLE public_api_rate_limits (
  bucket_key TEXT PRIMARY KEY,
  window_started_at TIMESTAMPTZ NOT NULL,
  request_count INTEGER NOT NULL CHECK (request_count > 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX public_api_rate_limits_updated_idx ON public_api_rate_limits (updated_at);
