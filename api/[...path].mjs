import { getVercelApplication, sendInitializationError } from "../server/vercel-runtime.mjs";

export const config = {
  api: { bodyParser: false },
  maxDuration: 30
};

export default async function handler(request, response) {
  try {
    const application = await getVercelApplication();
    await application.handleRequest(request, response);
  } catch (error) {
    sendInitializationError(response, error);
  }
}
