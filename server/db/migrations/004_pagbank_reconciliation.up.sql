ALTER TABLE orders
  ADD COLUMN payment_idempotency_key TEXT,
  ADD COLUMN pagbank_request_payload JSONB,
  ADD COLUMN pagbank_creation_status TEXT
    CHECK (pagbank_creation_status IS NULL OR pagbank_creation_status IN ('prepared', 'indeterminate', 'created')),
  ADD COLUMN pagbank_provider_status TEXT,
  ADD COLUMN stock_reservation_expires_at TIMESTAMPTZ,
  ADD COLUMN pagbank_reconcile_attempts INTEGER NOT NULL DEFAULT 0
    CHECK (pagbank_reconcile_attempts >= 0),
  ADD COLUMN pagbank_reconcile_next_at TIMESTAMPTZ,
  ADD COLUMN pagbank_reconcile_lease_until TIMESTAMPTZ;

CREATE UNIQUE INDEX orders_pagbank_idempotency_key_unique_idx
  ON orders (payment_idempotency_key)
  WHERE payment_provider = 'pagbank' AND payment_idempotency_key IS NOT NULL;

CREATE INDEX orders_pagbank_reconcile_due_idx
  ON orders (pagbank_reconcile_next_at, stock_reservation_expires_at)
  WHERE payment_provider = 'pagbank'
    AND payment_status IN ('pending', 'authorized', 'in_process', 'in_mediation')
    AND stock_released = FALSE
    AND pagbank_request_payload IS NOT NULL;
