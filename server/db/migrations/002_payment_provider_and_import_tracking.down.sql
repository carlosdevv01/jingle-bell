DROP TABLE IF EXISTS sqlite_migration_conflicts;
DROP TABLE IF EXISTS sqlite_migration_sources;
DROP INDEX IF EXISTS orders_provider_payment_id_unique_idx;
DROP INDEX IF EXISTS orders_payment_provider_idx;
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_payment_provider_check;
ALTER TABLE orders DROP COLUMN IF EXISTS payment_provider;
