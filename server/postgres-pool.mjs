import pg from "pg";

const { Pool } = pg;
const poolKey = Symbol.for("casa-de-natal.postgres-pool");

export function createPostgresPool(env = process.env) {
  if (env === process.env && globalThis[poolKey]) return globalThis[poolKey];
  const connectionString = String(env.DATABASE_URL || "").trim();
  if (!connectionString) {
    throw new Error("Set DATABASE_URL in the server environment to connect to PostgreSQL.");
  }
  let url;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error("DATABASE_URL must be a PostgreSQL connection URL.");
  }
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname) {
    throw new Error("DATABASE_URL must be a PostgreSQL connection URL.");
  }
  const isNeon = url.hostname.endsWith(".neon.tech");
  if (isNeon) url.searchParams.set("sslmode", "verify-full");
  const pool = new Pool({
    connectionString: isNeon ? url.toString() : connectionString,
    ...(isNeon ? { ssl: { rejectUnauthorized: true } } : {}),
    max: 1,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
    application_name: "casa-de-natal"
  });
  if (env === process.env) globalThis[poolKey] = pool;
  return pool;
}
