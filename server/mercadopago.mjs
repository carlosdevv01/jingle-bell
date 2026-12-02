import { createHmac, timingSafeEqual } from "node:crypto";
import { MercadoPagoConfig, Payment } from "mercadopago";

const sdkOptions = { timeout: 15000 };
export const MERCADOPAGO_WEBHOOK_PATH = "/api/webhooks/mercadopago";

function paymentClient(accessToken, timeout = sdkOptions.timeout) {
  return new Payment(new MercadoPagoConfig({ accessToken, options: { timeout } }));
}

export function isPixPayment(payment) {
  return payment?.payment_method_id === "pix" && payment?.payment_type_id === "bank_transfer";
}

export function isSupportedPayment(payment) {
  return isPixPayment(payment) ||
    (payment?.payment_method_id === "account_money" && payment?.payment_type_id === "account_money");
}

function getMercadoPagoSettings(env) {
  const accessToken = String(env.MERCADOPAGO_ACCESS_TOKEN || "").trim();
  const webhookSecret = String(env.MERCADOPAGO_WEBHOOK_SECRET || "").trim();
  const environment = String(env.MERCADOPAGO_ENVIRONMENT || "").trim().toLowerCase();
  let siteOrigin = "";

  try {
    const url = new URL(String(env.PUBLIC_BASE_URL || ""));
    if (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash &&
      url.hostname !== "localhost" &&
      !url.hostname.endsWith(".local")
    ) {
      siteOrigin = url.origin;
    }
  } catch {
    siteOrigin = "";
  }

  return { accessToken, webhookSecret, siteOrigin, environment };
}

export function getMercadoPagoConfigIssue(env = process.env) {
  const { accessToken, webhookSecret, siteOrigin, environment } = getMercadoPagoSettings(env);
  if (!accessToken) return "Configure MERCADOPAGO_ACCESS_TOKEN com um access token copiado da seção Teste do Mercado Pago.";
  if (environment !== "test") {
    return "Defina MERCADOPAGO_ENVIRONMENT=test somente após copiar as credenciais da seção Teste do Mercado Pago.";
  }
  if (!accessToken.startsWith("TEST-")) {
    return "MERCADOPAGO_ACCESS_TOKEN precisa ser um token TEST- copiado da seção Teste do Mercado Pago.";
  }
  if (!webhookSecret) return "Configure MERCADOPAGO_WEBHOOK_SECRET com o segredo de assinatura dos Webhooks.";
  if (!siteOrigin) return "Configure PUBLIC_BASE_URL com a origem HTTPS pública da loja.";
  return "";
}

export function getMercadoPagoConfig(env = process.env) {
  if (getMercadoPagoConfigIssue(env)) return null;
  const { environment: _environment, ...config } = getMercadoPagoSettings(env);
  return config;
}

export async function fetchMercadoPagoPayment(paymentId, accessToken, {
  timeout = sdkOptions.timeout,
  client = paymentClient(accessToken, timeout)
} = {}) {
  return client.get({ id: paymentId });
}

export function verifyMercadoPagoWebhook({ signature, requestId, dataId, secret }) {
  if (!signature || !requestId || !dataId || !secret) return false;
  const fields = Object.fromEntries(signature.split(",").map((part) => {
    const separator = part.indexOf("=");
    return separator < 0 ? ["", ""] : [part.slice(0, separator).trim(), part.slice(separator + 1).trim()];
  }));
  const timestamp = fields.ts;
  const receivedSignature = fields.v1;
  if (!/^\d+$/.test(timestamp || "") || !/^[a-f\d]{64}$/i.test(receivedSignature || "")) return false;

  const manifest = `id:${String(dataId).toLowerCase()};request-id:${requestId};ts:${timestamp};`;
  const expected = createHmac("sha256", secret).update(manifest).digest();
  const received = Buffer.from(receivedSignature, "hex");
  return received.length === expected.length && timingSafeEqual(received, expected);
}
