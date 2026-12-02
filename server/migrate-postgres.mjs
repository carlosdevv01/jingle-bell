import { createPostgresPool } from "./postgres-pool.mjs";
import { listPostgresMigrations, runPostgresMigrations } from "./postgres-migrations.mjs";

function parseArguments(args) {
  const options = { direction: "up", apply: false, confirmEmpty: false };
  for (const arg of args) {
    if (arg === "--apply") options.apply = true;
    else if (arg === "--down") options.direction = "down";
    else if (arg === "--confirm-empty") options.confirmEmpty = true;
    else if (arg === "--help") options.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (options.direction === "down" && !options.confirmEmpty) {
    throw new Error("Rollback requires --down --confirm-empty and is allowed only when application tables are empty.");
  }
  if (options.apply && options.direction === "down") {
    throw new Error("Use --down --confirm-empty for rollback; --apply is only for forward migrations.");
  }
  return options;
}

const usage = [
  "PostgreSQL schema preparation (dry-run by default):",
  "  node server/migrate-postgres.mjs",
  "  node server/migrate-postgres.mjs --apply",
  "  node server/migrate-postgres.mjs --down --confirm-empty"
].join("\n");

let pool;
try {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    console.log(usage);
  } else if (!options.apply && options.direction === "up") {
    console.log(JSON.stringify({ mode: "dry-run", migrations: await listPostgresMigrations() }));
  } else {
    pool = createPostgresPool();
    const client = await pool.connect();
    try {
      const completed = await runPostgresMigrations(client, { direction: options.direction });
      console.log(JSON.stringify({ direction: options.direction, completed }));
    } finally {
      client.release();
    }
  }
} catch (error) {
  if (error?.code) {
    console.error(`PostgreSQL operation failed (${String(error.code)}); connection details were not logged.`);
  } else {
    console.error(error instanceof Error ? error.message : "PostgreSQL migration failed.");
  }
  process.exitCode = 1;
} finally {
  await pool?.end();
}
