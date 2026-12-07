import { createApplication } from "./server.mjs";

let application;

function initializationErrorDetails(error) {
  const details = {
    name: error instanceof Error ? error.name : "UnknownError"
  };
  const code = error && typeof error === "object" && "code" in error ? error.code : null;
  if (typeof code === "string" && /^[A-Z0-9_]{2,40}$/.test(code)) {
    details.code = code;
  }
  if (!(error instanceof Error)) return details;

  const missingMigrations = /^PostgreSQL schema is not ready\. Run npm run db:migrate -- --apply \(missing ([a-z0-9_, ]+)\)\.$/.exec(error.message);
  if (missingMigrations) {
    details.missingMigrations = missingMigrations[1]
      .split(", ")
      .filter((version) => /^\d{3}_[a-z0-9_-]+$/.test(version));
  } else if (error.message === "Set DATABASE_URL in the server environment to connect to PostgreSQL.") {
    details.reason = "missing_database_url";
  } else if (error.message === "DATABASE_URL must be a PostgreSQL connection URL.") {
    details.reason = "invalid_database_url";
  } else if (error.message === "PostgreSQL contains no catalog products; refusing to seed or fall back to SQLite.") {
    details.reason = "empty_catalog";
  }
  return details;
}

export async function getVercelApplication() {
  if (!application) {
    application = createApplication({ localWorkers: false }).catch((error) => {
      application = undefined;
      throw error;
    });
  }
  return application;
}

export async function handleVercelRequest(request, response) {
  try {
    const app = await getVercelApplication();
    await app.handleRequest(request, response);
  } catch (error) {
    sendInitializationError(response, error);
  }
}

export function sendInitializationError(response, error) {
  console.error("Vercel function initialization failed:", JSON.stringify(initializationErrorDetails(error)));
  if (response.headersSent) return;
  response.writeHead(503, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(JSON.stringify({ error: "O serviço está temporariamente indisponível." }));
}
