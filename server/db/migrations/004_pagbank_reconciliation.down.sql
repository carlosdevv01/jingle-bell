DROP INDEX IF EXISTS orders_pagbank_reconcile_due_idx;
DROP INDEX IF EXISTS orders_pagbank_idempotency_key_unique_idx;

ALTER TABLE orders
  DROP COLUMN IF EXISTS pagbank_reconcile_lease_until,
  DROP COLUMN IF EXISTS pagbank_reconcile_next_at,
  DROP COLUMN IF EXISTS pagbank_reconcile_attempts,
  DROP COLUMN IF EXISTS stock_reservation_expires_at,
  DROP COLUMN IF EXISTS pagbank_provider_status,
  DROP COLUMN IF EXISTS pagbank_creation_status,
  DROP COLUMN IF EXISTS pagbank_request_payload,
  DROP COLUMN IF EXISTS payment_idempotency_key;
