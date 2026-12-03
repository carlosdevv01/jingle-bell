import assert from "node:assert/strict";
import test from "node:test";
import { createPostgresPool } from "./postgres-pool.mjs";

test("Neon PostgreSQL pools require certificate-verified TLS", async (t) => {
  const pool = createPostgresPool({
    DATABASE_URL: "postgresql://test:test@ep-test.us-east-1.aws.neon.tech/testdb"
  });
  t.after(() => pool.end());

  assert.equal(pool.options.ssl?.rejectUnauthorized, true);
  assert.equal(new URL(pool.options.connectionString).searchParams.get("sslmode"), "verify-full");
});

test("local PostgreSQL pools retain their existing non-TLS configuration", async (t) => {
  const pool = createPostgresPool({
    DATABASE_URL: "postgresql://test:test@localhost:5432/testdb"
  });
  t.after(() => pool.end());

  assert.equal(pool.options.ssl, undefined);
});
