import { readdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const migrationDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "db", "migrations");
const advisoryLockKey = "48482022001";
const protectedTables = [
  "products",
  "orders",
  "order_items",
  "admins",
  "admin_sessions",
  "admin_login_attempts",
  "app_migrations",
  "mercadopago_webhooks",
  "pagbank_webhooks",
  "sqlite_migration_sources",
  "sqlite_migration_conflicts"
];

async function loadMigrations(directory) {
  const files = await readdir(directory);
  const versions = new Map();
  for (const file of files) {
    const match = /^(\d{3}_[a-z0-9_-]+)\.(up|down)\.sql$/i.exec(file);
    if (!match) continue;
    const [, version, direction] = match;
    const migration = versions.get(version) || {};
    migration[direction] = await readFile(resolve(directory, file), "utf8");
    versions.set(version, migration);
  }
  return [...versions.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([version, migration]) => {
      if (!migration.up || !migration.down) {
        throw new Error(`Migration ${version} must have both up and down SQL files.`);
      }
      return { version, ...migration };
    });
}

async function assertApplicationTablesEmpty(client) {
  for (const table of protectedTables) {
    const result = await client.query(
      "SELECT to_regclass($1) IS NOT NULL AS exists",
      [`public.${table}`]
    );
    if (!result.rows[0]?.exists) continue;
    const count = await client.query(`SELECT COUNT(*)::bigint AS count FROM "${table}"`);
    if (BigInt(count.rows[0].count) > 0n) {
      throw new Error("Rollback refused because application data exists; preserve the data before changing schema.");
    }
  }
}

export async function listPostgresMigrations(directory = migrationDirectory) {
  return (await loadMigrations(directory)).map(({ version }) => version);
}

export async function runPostgresMigrations(client, { direction = "up", directory = migrationDirectory } = {}) {
  if (!["up", "down"].includes(direction)) throw new Error("Migration direction must be up or down.");
  const migrations = await loadMigrations(directory);
  await client.query("SELECT pg_advisory_lock($1::bigint)", [advisoryLockKey]);
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    const appliedResult = await client.query("SELECT version FROM schema_migrations ORDER BY version");
    const applied = new Set(appliedResult.rows.map((row) => row.version));

    if (direction === "up") {
      const completed = [];
      for (const migration of migrations) {
        if (applied.has(migration.version)) continue;
        await client.query("BEGIN");
        try {
          await client.query(migration.up);
          await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [migration.version]);
          await client.query("COMMIT");
          completed.push(migration.version);
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        }
      }
      return completed;
    }

    const latest = [...applied].sort().at(-1);
    if (!latest) return [];
    const migration = migrations.find((candidate) => candidate.version === latest);
    if (!migration) throw new Error(`Applied migration ${latest} has no matching migration files.`);
    await assertApplicationTablesEmpty(client);
    await client.query("BEGIN");
    try {
      await client.query(migration.down);
      await client.query("DELETE FROM schema_migrations WHERE version = $1", [latest]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
    return [latest];
  } finally {
    await client.query("SELECT pg_advisory_unlock($1::bigint)", [advisoryLockKey]);
  }
}
