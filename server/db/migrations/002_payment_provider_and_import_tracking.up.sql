ALTER TABLE orders
  ADD COLUMN payment_provider TEXT NOT NULL DEFAULT 'legacy'
  CHECK (payment_provider IN ('mercadopago', 'pagbank', 'legacy'));

CREATE INDEX orders_payment_provider_idx ON orders (payment_provider);
CREATE UNIQUE INDEX orders_provider_payment_id_unique_idx
  ON orders (payment_provider, provider_payment_id)
  WHERE provider_payment_id IS NOT NULL;

CREATE TABLE sqlite_migration_sources (
  source_key TEXT PRIMARY KEY,
  content_sha256 CHAR(64) NOT NULL,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  row_counts JSONB NOT NULL
);

CREATE TABLE sqlite_migration_conflicts (
  source_key TEXT NOT NULL,
  table_name TEXT NOT NULL,
  row_key TEXT NOT NULL,
  conflict_fields JSONB NOT NULL,
  row_data JSONB NOT NULL,
  archived_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (source_key, table_name, row_key)
);
