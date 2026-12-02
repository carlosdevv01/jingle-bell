CREATE TABLE pagbank_webhooks (
  notification_sha256 CHAR(64) PRIMARY KEY,
  provider_order_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('received', 'processed', 'ignored')),
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ
);

CREATE INDEX pagbank_webhooks_order_id_idx
  ON pagbank_webhooks (provider_order_id, received_at DESC);
