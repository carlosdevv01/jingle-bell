import { getVercelApplication, sendInitializationError } from "../../server/vercel-runtime.mjs";

export const config = { maxDuration: 60 };

export default async function handler(request, response) {
  try {
    const application = await getVercelApplication();
    await application.handleCron(request, response, "pagbank");
  } catch (error) {
    sendInitializationError(response, error);
  }
}
