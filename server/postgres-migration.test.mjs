import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { applySqliteImportPlan, buildSqliteImportPlan } from "./sqlite-import-plan.mjs";
import { runPostgresMigrations, listPostgresMigrations } from "./postgres-migrations.mjs";
import { readSqliteSnapshot } from "./sqlite-snapshot.mjs";

function createFixture(path, {
  modern,
  stock,
  orderId,
  status = "Aguardando pagamento",
  hasPaymentReference = true
}) {
  const database = new DatabaseSync(path);
  database.exec(`
    CREATE TABLE products (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL,
      description TEXT NOT NULL, price REAL NOT NULL, compare_at REAL,
      stock INTEGER NOT NULL, image TEXT NOT NULL, badge TEXT NOT NULL DEFAULT '',
      images_json TEXT NOT NULL DEFAULT '[]', active INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE orders (
      id TEXT PRIMARY KEY, created_at TEXT NOT NULL, status TEXT NOT NULL,
      customer_json TEXT NOT NULL, address_json TEXT NOT NULL, items_json TEXT NOT NULL,
      subtotal REAL NOT NULL, shipping REAL NOT NULL, total REAL NOT NULL,
      payment TEXT NOT NULL, payment_pending INTEGER NOT NULL, tracking_code TEXT,
      privacy_acknowledged INTEGER NOT NULL DEFAULT 0, discount REAL NOT NULL DEFAULT 0,
      coupon_code TEXT, payment_status TEXT NOT NULL DEFAULT 'pending',
      payment_preference_id TEXT, provider_payment_id TEXT
      ${modern ? ", payment_qr_code TEXT, payment_qr_code_base64 TEXT, payment_expires_at TEXT, stock_released INTEGER NOT NULL DEFAULT 0" : ""}
    );
    CREATE TABLE admins (id INTEGER PRIMARY KEY, email TEXT NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL);
    CREATE TABLE app_migrations (name TEXT PRIMARY KEY, completed_at TEXT NOT NULL);
  `);
  database.prepare(`
    INSERT INTO products
      (id, name, category, description, price, compare_at, stock, image, badge, images_json, active)
    VALUES ('tree-1', 'Árvore de Natal', 'Árvores', 'Descrição', 99.99, NULL, ?, '/tree.webp', '', '[]', 1)
  `).run(stock);
  database.prepare(`
    INSERT INTO orders
      (id, created_at, status, customer_json, address_json, items_json, subtotal, shipping, total,
       payment, payment_pending, tracking_code, privacy_acknowledged, discount, coupon_code,
       payment_status, payment_preference_id, provider_payment_id
       ${modern ? ", payment_qr_code, payment_qr_code_base64, payment_expires_at, stock_released" : ""})
    VALUES
      (?, '2026-12-01T10:00:00.000Z', ?, '{"name":"Cliente Teste","email":"teste@example.com","phone":"11999999999"}',
       '{"cep":"01001000"}', '[{"id":"tree-1","name":"Árvore de Natal","quantity":1,"unitPrice":99.99}]',
       99.99, 0, 99.99, 'Mercado Pago Checkout Pro', 0, NULL, 1, 0, NULL,
       'pending', ?, ?
       ${modern ? ", NULL, NULL, NULL, 0" : ""})
  `).run(orderId, status, hasPaymentReference ? "PREF-KEEP" : null, hasPaymentReference ? "123456" : null);
  database.close();
}

async function fixtures(t) {
  const directory = await mkdtemp(join(tmpdir(), "casa-pg-migration-"));
  const currentPath = join(directory, "current.sqlite");
  const oldPath = join(directory, "older.sqlite");
  const cancelledPath = join(directory, "cancelled.sqlite");
  createFixture(currentPath, { modern: true, stock: 7, orderId: "CN-CURRENT-1" });
  createFixture(oldPath, { modern: false, stock: 5, orderId: "CN-OLDER-1", hasPaymentReference: false });
  createFixture(cancelledPath, { modern: false, stock: 5, orderId: "CN-CANCELLED-1", status: "Cancelado" });
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, currentPath, oldPath, cancelledPath };
}

test("SQLite snapshots are read-only and old schemas retain legacy provider data", async (t) => {
  const { currentPath, oldPath } = await fixtures(t);
  const before = await Promise.all([currentPath, oldPath].map(async (path) =>
    createHash("sha256").update(await readFile(path)).digest("hex")
  ));
  const current = readSqliteSnapshot(currentPath, "database.sqlite");
  const older = readSqliteSnapshot(oldPath, "server/casa-de-natal.sqlite");
  const after = await Promise.all([currentPath, oldPath].map(async (path) =>
    createHash("sha256").update(await readFile(path)).digest("hex")
  ));

  assert.deepEqual(after, before);
  assert.equal(current.rowCounts.orders, 1);
  assert.equal(older.rowCounts.orders, 1);
  const plan = buildSqliteImportPlan([current, older], { catalogSource: current.sourceKey });
  assert.equal(plan.ready, true);
  assert.equal(plan.products.length, 1);
  assert.equal(plan.products[0].stock, 7);
  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.conflicts[0].rowData.stock, 5);
  assert.deepEqual(plan.orders.map((order) => order.id), ["CN-CURRENT-1", "CN-OLDER-1"]);
  assert.ok(plan.orders.every((order) => order.paymentStatus === "pending"));
  assert.ok(plan.orders.every((order) => order.paymentProvider === "mercadopago"));
  const currentOrder = plan.orders.find((order) => order.id === "CN-CURRENT-1");
  const olderOrder = plan.orders.find((order) => order.id === "CN-OLDER-1");
  assert.equal(currentOrder.paymentPreferenceId, "PREF-KEEP");
  assert.equal(currentOrder.providerPaymentId, "123456");
  assert.equal(olderOrder.paymentPreferenceId, null);
  assert.equal(olderOrder.providerPaymentId, null);
  assert.ok(plan.orders.every((order) => order.paymentQrCode === null));
  assert.ok(plan.orders.every((order) => order.stockReleased === false));
});

test("import planning blocks ambiguous stock and preserves the legacy cancelled-order marker", async (t) => {
  const { currentPath, oldPath, cancelledPath } = await fixtures(t);
  const current = readSqliteSnapshot(currentPath, "database.sqlite");
  const old = readSqliteSnapshot(oldPath, "server/casa-de-natal.sqlite");
  const blocked = buildSqliteImportPlan([current, old]);
  assert.equal(blocked.ready, false);
  assert.deepEqual(blocked.productConflicts[0].fields, ["stock"]);
  const cancelled = readSqliteSnapshot(cancelledPath, "legacy.sqlite");
  const plan = buildSqliteImportPlan([cancelled]);
  assert.equal(plan.orders[0].status, "Cancelado");
  assert.equal(plan.orders[0].paymentStatus, "pending");
  assert.equal(plan.orders[0].stockReleased, true);
});

test("import planning rejects a provider payment ID linked to different orders", async (t) => {
  const { currentPath } = await fixtures(t);
  const snapshot = readSqliteSnapshot(currentPath, "database.sqlite");
  const duplicate = structuredClone(snapshot);
  duplicate.sourceKey = "duplicate.sqlite";
  duplicate.rows.orders[0].id = "CN-DUPLICATE-ORDER";
  assert.throws(
    () => buildSqliteImportPlan([snapshot, duplicate], { catalogSource: snapshot.sourceKey }),
    /same provider payment/
  );
});

test("import planning classifies new PagBank orders separately from Mercado Pago", async (t) => {
  const { directory } = await fixtures(t);
  const pagBankPath = join(directory, "pagbank.sqlite");
  createFixture(pagBankPath, { modern: true, stock: 7, orderId: "CN-PAGBANK-1" });
  const database = new DatabaseSync(pagBankPath);
  database.prepare(`
    UPDATE orders
    SET payment = 'Pix via PagBank',
        payment_preference_id = NULL,
        provider_payment_id = 'ORDE_AAAA1111-BBBB-2222-CCCC-333333333333'
  `).run();
  database.close();

  const snapshot = readSqliteSnapshot(pagBankPath, "pagbank.sqlite");
  const plan = buildSqliteImportPlan([snapshot]);
  assert.equal(plan.ready, true);
  assert.equal(plan.orders[0].paymentProvider, "pagbank");
});

test("SQLite imports are transactional and skip identical source snapshots", async (t) => {
  const { currentPath, oldPath } = await fixtures(t);
  const current = readSqliteSnapshot(currentPath, "database.sqlite");
  const old = readSqliteSnapshot(oldPath, "server/casa-de-natal.sqlite");
  const plan = buildSqliteImportPlan([current, old], { catalogSource: current.sourceKey });
  const queries = [];
  const client = {
    async query(sql, values = []) {
      queries.push({ sql: String(sql).trim(), values });
      if (String(sql).startsWith("SELECT source_key, content_sha256")) {
        return { rowCount: 0, rows: [] };
      }
      return { rowCount: 1, rows: [] };
    }
  };

  const result = await applySqliteImportPlan(client, plan);
  assert.deepEqual(result, { imported: true, alreadyImported: false });
  assert.equal(queries[0].sql, "BEGIN");
  assert.ok(queries.some(({ sql, values }) => sql.startsWith("INSERT INTO orders") && values[0] === "CN-CURRENT-1" && values[15] === "pending"));
  assert.ok(queries.some(({ sql }) => sql.startsWith("INSERT INTO sqlite_migration_conflicts")));
  assert.equal(queries.at(-1).sql, "COMMIT");

  const existingClient = {
    async query(sql) {
      if (String(sql).startsWith("SELECT source_key, content_sha256")) {
        return {
          rowCount: plan.sources.length,
          rows: plan.sources.map((source) => ({
            source_key: source.sourceKey,
            content_sha256: source.contentSha256
          }))
        };
      }
      return { rowCount: 1, rows: [] };
    }
  };
  assert.deepEqual(await applySqliteImportPlan(existingClient, plan), {
    imported: false,
    alreadyImported: true
  });
});

test("failed data import rolls back without mutating SQLite source files", async (t) => {
  const { currentPath, oldPath } = await fixtures(t);
  const current = readSqliteSnapshot(currentPath, "database.sqlite");
  const old = readSqliteSnapshot(oldPath, "server/casa-de-natal.sqlite");
  const plan = buildSqliteImportPlan([current, old], { catalogSource: current.sourceKey });
  const statements = [];
  const client = {
    async query(sql) {
      const statement = String(sql).trim();
      statements.push(statement);
      if (statement.startsWith("SELECT source_key, content_sha256")) return { rowCount: 0, rows: [] };
      if (statement.startsWith("INSERT INTO orders")) throw new Error("test database failure");
      return { rowCount: 1, rows: [] };
    }
  };
  await assert.rejects(applySqliteImportPlan(client, plan), /test database failure/);
  assert.equal(statements.at(-1), "ROLLBACK");
  assert.ok((await readFile(currentPath)).length > 0);
  assert.ok((await readFile(oldPath)).length > 0);
});

test("PostgreSQL migrations are versioned, ordered, and roll back a failed version", async () => {
  const directory = resolve(import.meta.dirname, "db", "migrations");
  assert.deepEqual(await listPostgresMigrations(directory), [
    "001_initial_schema",
    "002_payment_provider_and_import_tracking",
    "003_runtime_postgres_webhooks",
    "004_pagbank_reconciliation",
    "005_serverless_admin_auth",
    "006_payment_recovery_and_rate_limits"
  ]);
  const statements = [];
  const client = {
    async query(sql, values = []) {
      const statement = String(sql).trim();
      statements.push(statement);
      if (statement === "SELECT version FROM schema_migrations ORDER BY version") {
        return { rows: [] };
      }
      return { rows: [], rowCount: values.length ? 1 : 0 };
    }
  };
  assert.deepEqual(await runPostgresMigrations(client, { directory }), [
    "001_initial_schema",
    "002_payment_provider_and_import_tracking",
    "003_runtime_postgres_webhooks",
    "004_pagbank_reconciliation",
    "005_serverless_admin_auth",
    "006_payment_recovery_and_rate_limits"
  ]);
  assert.equal(statements.filter((statement) => statement === "BEGIN").length, 6);
  assert.equal(statements.filter((statement) => statement === "COMMIT").length, 6);
  assert.equal(statements.at(-1), "SELECT pg_advisory_unlock($1::bigint)");

  const failureStatements = [];
  const failingClient = {
    async query(sql) {
      const statement = String(sql).trim();
      failureStatements.push(statement);
      if (statement === "SELECT version FROM schema_migrations ORDER BY version") return { rows: [] };
      if (statement.startsWith("CREATE TABLE products")) throw new Error("test migration failure");
      return { rows: [], rowCount: 0 };
    }
  };
  await assert.rejects(runPostgresMigrations(failingClient, { directory }), /test migration failure/);
  assert.ok(failureStatements.includes("ROLLBACK"));
  assert.equal(failureStatements.at(-1), "SELECT pg_advisory_unlock($1::bigint)");
});

test("PostgreSQL rollback refuses data in tables affected by the latest migration", async () => {
  const directory = resolve(import.meta.dirname, "db", "migrations");
  const protectedClient = {
    async query(sql) {
      const statement = String(sql).trim();
      if (statement === "SELECT version FROM schema_migrations ORDER BY version") {
        return { rows: [
          { version: "001_initial_schema" },
          { version: "002_payment_provider_and_import_tracking" },
          { version: "003_runtime_postgres_webhooks" },
          { version: "004_pagbank_reconciliation" },
          { version: "005_serverless_admin_auth" }
        ] };
      }
      if (statement.startsWith("SELECT to_regclass")) return { rows: [{ exists: true }] };
      if (statement.startsWith("SELECT COUNT(*)")) return { rows: [{ count: "1" }] };
      return { rows: [], rowCount: 0 };
    }
  };
  await assert.rejects(
    runPostgresMigrations(protectedClient, { direction: "down", directory }),
    /data exists in admin_sessions/
  );

  const statements = [];
  const emptyClient = {
    async query(sql) {
      const statement = String(sql).trim();
      statements.push(statement);
      if (statement === "SELECT version FROM schema_migrations ORDER BY version") {
        return { rows: [
          { version: "001_initial_schema" },
          { version: "002_payment_provider_and_import_tracking" },
          { version: "003_runtime_postgres_webhooks" },
          { version: "004_pagbank_reconciliation" },
          { version: "005_serverless_admin_auth" }
        ] };
      }
      if (statement.startsWith("SELECT to_regclass")) return { rows: [{ exists: false }] };
      return { rows: [], rowCount: 0 };
    }
  };
  assert.deepEqual(await runPostgresMigrations(emptyClient, { direction: "down", directory }), [
    "005_serverless_admin_auth"
  ]);
  assert.ok(statements.some((statement) => statement.includes("DROP TABLE IF EXISTS admin_sessions")));
  assert.ok(statements.includes("COMMIT"));
});

test("migration 005 rollback ignores unrelated legacy data but protects both new auth tables", async () => {
  const directory = resolve(import.meta.dirname, "db", "migrations");
  const appliedVersions = [
    "001_initial_schema",
    "002_payment_provider_and_import_tracking",
    "003_runtime_postgres_webhooks",
    "004_pagbank_reconciliation",
    "005_serverless_admin_auth"
  ];
  const rollbackClient = (nonEmptyTables) => {
    const checkedTables = [];
    return {
      checkedTables,
      async query(sql, values = []) {
        const statement = String(sql).trim();
        if (statement === "SELECT version FROM schema_migrations ORDER BY version") {
          return { rows: appliedVersions.map((version) => ({ version })) };
        }
        if (statement.startsWith("SELECT to_regclass")) {
          const table = values[0].replace("public.", "");
          checkedTables.push(table);
          return { rows: [{ exists: true }] };
        }
        if (statement.startsWith("SELECT COUNT(*)")) {
          const table = /FROM "([^"]+)"/.exec(statement)?.[1];
          return { rows: [{ count: nonEmptyTables.has(table) ? "1" : "0" }] };
        }
        return { rows: [], rowCount: 0 };
      }
    };
  };

  const oldDataClient = rollbackClient(new Set(["orders", "admins", "products"]));
  assert.deepEqual(await runPostgresMigrations(oldDataClient, { direction: "down", directory }), [
    "005_serverless_admin_auth"
  ]);
  assert.deepEqual(oldDataClient.checkedTables, ["admin_sessions", "admin_login_attempts"]);

  for (const table of ["admin_sessions", "admin_login_attempts"]) {
    const client = rollbackClient(new Set([table]));
    await assert.rejects(
      runPostgresMigrations(client, { direction: "down", directory }),
      new RegExp(`data exists in ${table}`)
    );
  }
});
