import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";

export const SQLITE_SOURCES = [
  { key: "database.sqlite", relativePath: "database.sqlite" },
  { key: "server/casa-de-natal.sqlite", relativePath: "server/casa-de-natal.sqlite" }
];

const supportedTables = ["products", "orders", "admins", "app_migrations", "mercadopago_webhooks"];

function quoteIdentifier(identifier) {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function tableRows(database, table) {
  const identifier = quoteIdentifier(table);
  const primaryKeyColumns = database.prepare(`PRAGMA table_info(${identifier})`).all()
    .filter((column) => column.pk)
    .sort((left, right) => left.pk - right.pk)
    .map((column) => quoteIdentifier(column.name));
  const orderBy = primaryKeyColumns.length ? ` ORDER BY ${primaryKeyColumns.join(", ")}` : "";
  return database.prepare(`SELECT * FROM ${identifier}${orderBy}`).all();
}

export function readSqliteSnapshot(databasePath, sourceKey) {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    database.exec("PRAGMA query_only = ON");
    database.exec("BEGIN");
    const tables = database.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    ).all().map((row) => row.name);
    const unsupported = tables.filter((table) => !supportedTables.includes(table));
    if (unsupported.length) {
      throw new Error(`SQLite source "${sourceKey}" contains unsupported tables; migration stopped.`);
    }

    const rows = Object.fromEntries(
      supportedTables.map((table) => [table, tables.includes(table) ? tableRows(database, table) : []])
    );
    database.exec("COMMIT");
    const contentSha256 = createHash("sha256").update(JSON.stringify(rows)).digest("hex");
    const rowCounts = Object.fromEntries(supportedTables.map((table) => [table, rows[table].length]));
    return { sourceKey, contentSha256, rowCounts, rows };
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // The transaction may already have been rolled back by SQLite.
    }
    throw error;
  } finally {
    database.close();
  }
}

export function readWorkspaceSqliteSources({
  rootPath,
  sourceKeys = SQLITE_SOURCES.map((source) => source.key)
}) {
  const selected = SQLITE_SOURCES.filter((source) => sourceKeys.includes(source.key));
  if (selected.length !== sourceKeys.length) {
    throw new Error("Unknown SQLite source requested.");
  }
  return selected.map((source) =>
    readSqliteSnapshot(resolve(rootPath, source.relativePath), source.key)
  );
}
