const disposableConfirmation = "I_CONFIRM_THIS_DATABASE_IS_DISPOSABLE";
const testNamePattern = /(?:^|[-_])(test|testing|integration|preview|staging)(?:$|[-_])/i;
const productionNamePattern = /(?:^|[-_.])(prod|production|live|primary)(?:$|[-_.])/i;

export function getIsolatedPostgresTestConfig(environment = process.env) {
  const connectionString = environment.TEST_DATABASE_URL;
  if (!connectionString) return null;

  if (environment.TEST_DATABASE_DISPOSABLE !== disposableConfirmation) {
    throw new Error("PostgreSQL integration tests require explicit disposable-database confirmation.");
  }

  let url;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error("TEST_DATABASE_URL must be a valid PostgreSQL URL.");
  }

  if (!["postgres:", "postgresql:"].includes(url.protocol)) {
    throw new Error("TEST_DATABASE_URL must use PostgreSQL.");
  }

  let databaseName;
  try {
    databaseName = decodeURIComponent(url.pathname.slice(1));
  } catch {
    throw new Error("TEST_DATABASE_URL must contain a valid database name.");
  }
  if (!url.hostname || !databaseName) {
    throw new Error("TEST_DATABASE_URL must identify a host and database.");
  }
  if (productionNamePattern.test(url.hostname) || productionNamePattern.test(databaseName)) {
    throw new Error("PostgreSQL integration tests refuse production-looking database targets.");
  }
  if (!testNamePattern.test(url.hostname) && !testNamePattern.test(databaseName)) {
    throw new Error("The test database host or name must be clearly marked test, integration, preview, or staging.");
  }

  return { connectionString, databaseName };
}
