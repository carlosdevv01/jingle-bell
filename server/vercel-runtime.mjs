import { createApplication } from "./server.mjs";

let application;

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
  console.error("Vercel function initialization failed:", error instanceof Error ? error.name : "UnknownError");
  if (response.headersSent) return;
  response.writeHead(503, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(JSON.stringify({ error: "O serviço está temporariamente indisponível." }));
}
