import { resolve } from "node:path";
import { createPostgresPool } from "./postgres-pool.mjs";
import { runPostgresMigrations } from "./postgres-migrations.mjs";
import { applySqliteImportPlan, buildSqliteImportPlan } from "./sqlite-import-plan.mjs";
import { readWorkspaceSqliteSources, SQLITE_SOURCES } from "./sqlite-snapshot.mjs";

const rootPath = resolve(import.meta.dirname, "..");

function parseArguments(args) {
  const options = { apply: false, sourceKeys: SQLITE_SOURCES.map((source) => source.key) };
  for (const arg of args) {
    if (arg === "--apply") options.apply = true;
    else if (arg === "--help") options.help = true;
    else if (arg.startsWith("--catalog-source=")) options.catalogSource = arg.slice("--catalog-source=".length);
    else if (arg.startsWith("--source=")) {
      options.sourceKeys = arg.slice("--source=".length).split(",").filter(Boolean);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

function summary(plan) {
  const result = {
    mode: plan.ready ? "ready" : "blocked",
    sources: plan.sourceSummaries,
    productCount: plan.products?.length,
    orderCount: plan.orders?.length,
    adminCount: plan.admins?.length,
    appMigrationCount: plan.appMigrations?.length,
    mercadopagoWebhookCount: plan.webhooks?.length,
    archivedConflictCount: plan.conflicts?.length ?? 0,
    productConflictCount: plan.productConflicts.length,
    conflictingFields: [...new Set(plan.productConflicts.flatMap((conflict) => conflict.fields))].sort(),
    blockers: plan.blockers
  };
  return result;
}

const usage = [
  "SQLite to PostgreSQL import (dry-run by default; SQLite is always opened read-only):",
  "  node server/migrate-sqlite-to-postgres.mjs",
  "  node server/migrate-sqlite-to-postgres.mjs --catalog-source=database.sqlite",
  "  node server/migrate-sqlite-to-postgres.mjs --apply --catalog-source=database.sqlite",
  `  Select sources with --source=${SQLITE_SOURCES.map((source) => source.key).join(",")}`
].join("\n");

let pool;
try {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    console.log(usage);
  } else {
    const snapshots = readWorkspaceSqliteSources({
      rootPath,
      sourceKeys: options.sourceKeys
    });
    const plan = buildSqliteImportPlan(snapshots, { catalogSource: options.catalogSource });
    if (!plan.ready || !options.apply) {
      console.log(JSON.stringify(summary(plan)));
      if (options.apply && !plan.ready) process.exitCode = 2;
    } else {
      pool = createPostgresPool();
      const client = await pool.connect();
      try {
        await runPostgresMigrations(client);
        const result = await applySqliteImportPlan(client, plan);
        console.log(JSON.stringify({
          mode: result.alreadyImported ? "already-imported" : "imported",
          sources: plan.sourceSummaries,
          products: plan.products.length,
          orders: plan.orders.length,
          admins: plan.admins.length,
          appMigrations: plan.appMigrations.length,
          mercadopagoWebhooks: plan.webhooks.length,
          archivedConflicts: plan.conflicts.length
        }));
      } finally {
        client.release();
      }
    }
  }
} catch (error) {
  if (error?.code) {
    console.error(`PostgreSQL operation failed (${String(error.code)}); connection details were not logged.`);
  } else {
    console.error(error instanceof Error ? error.message : "SQLite import failed.");
  }
  process.exitCode = 1;
} finally {
  await pool?.end();
}
