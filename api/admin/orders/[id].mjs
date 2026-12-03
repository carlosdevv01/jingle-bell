import { handleVercelRequest } from "../../../server/vercel-runtime.mjs";

export const config = { api: { bodyParser: false }, maxDuration: 60 };

export default handleVercelRequest;
