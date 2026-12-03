import { createHmac, timingSafeEqual } from "node:crypto";
import { MercadoPagoConfig, Payment } from "mercadopago";
import { isValidTaxId } from "./tax-id.mjs";

const sdkOptions = { timeout: 15000 };
export const MERCADOPAGO_WEBHOOK_PATH = "/api/webhooks/mercadopago";

function paymentClient(accessToken, timeout = sdkOptions.timeout) {
  return new Payment(new MercadoPagoConfig({ accessToken, options: { timeout } }));
}

export function isPixPayment(payment) {
  return payment?.payment_method_id === "pix" && payment?.payment_type_id === "bank_transfer";
}

export function isSupportedPayment(payment) {
  return isPixPayment(payment);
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
  const isVercelProduction = String(env.VERCEL_ENV || "").trim().toLowerCase() === "production";
  if (!accessToken) return "Configure MERCADOPAGO_ACCESS_TOKEN com o access token real do Mercado Pago.";
  if (isVercelProduction) {
    if (environment !== "production") return "Defina MERCADOPAGO_ENVIRONMENT=production no ambiente Vercel Production.";
    if (!accessToken.startsWith("APP_USR-")) return "MERCADOPAGO_ACCESS_TOKEN precisa ser um access token real de Production (APP_USR-...).";
  } else {
    if (environment !== "test") return "Defina MERCADOPAGO_ENVIRONMENT=test para desenvolvimento local.";
    if (!accessToken.startsWith("TEST-")) return "MERCADOPAGO_ACCESS_TOKEN precisa ser um token TEST- em desenvolvimento.";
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

export async function searchMercadoPagoPaymentsByReference(externalReference, accessToken, {
  timeout = sdkOptions.timeout,
  client = paymentClient(accessToken, timeout)
} = {}) {
  if (!/^CN-[A-Z\d-]{8,40}$/.test(String(externalReference || ""))) {
    throw new Error("A referência externa do pedido não é válida.");
  }
  return client.search({
    options: {
      external_reference: externalReference,
      sort: "date_created",
      criteria: "desc",
      limit: 100
    },
    requestOptions: { timeout }
  });
}

export function prepareMercadoPagoPixRequest(order, taxId, config, expirationDate) {
  const normalizedTaxId = String(taxId || "").replace(/\D/g, "");
  const amount = Math.round(Number(order.total) * 100) / 100;
  if (!isValidTaxId(normalizedTaxId)) {
    throw new Error("Informe um CPF ou CNPJ válido para o pagamento Pix.");
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("O valor do pagamento Pix não é válido.");
  }
  if (!/^CN-[A-Z\d-]{8,40}$/.test(String(order.id || ""))) {
    throw new Error("O identificador do pedido não é válido para o Mercado Pago.");
  }

  const expiresAt = expirationDate || new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  if (!Number.isFinite(Date.parse(expiresAt))) {
    throw new Error("A data de expiração do Pix não é válida.");
  }
  return {
    idempotencyKey: order.id,
    body: {
      transaction_amount: amount,
      description: `Pedido ${order.id} - Casa de Natal`,
      external_reference: order.id,
      payment_method_id: "pix",
      date_of_expiration: expiresAt,
      notification_url: `${config.siteOrigin}${MERCADOPAGO_WEBHOOK_PATH}`,
      payer: {
        email: order.customer.email,
        first_name: String(order.customer.name).trim().split(/\s+/)[0] || "Cliente",
        last_name: String(order.customer.name).trim().split(/\s+/).slice(1).join(" ") || "Casa de Natal",
        identification: {
          type: normalizedTaxId.length === 11 ? "CPF" : "CNPJ",
          number: normalizedTaxId
        },
        address: {
          zip_code: String(order.address.cep).replace(/\D/g, ""),
          street_name: order.address.street,
          street_number: order.address.number,
          neighborhood: order.address.district,
          city: order.address.city,
          federal_unit: order.address.state
        }
      },
      additional_info: {
        items: order.items.map((item) => ({
          id: String(item.id),
          title: String(item.name).slice(0, 200),
          quantity: item.quantity,
          unit_price: Math.round(Number(item.unitPrice) * 100) / 100
        }))
      }
    },
    expirationDate: expiresAt
  };
}

export async function createMercadoPagoPixPayment(request, accessToken, {
  timeout = sdkOptions.timeout,
  client = paymentClient(accessToken, timeout)
} = {}) {
  if (!request?.body) throw new Error("A tentativa Mercado Pago não contém dados válidos.");
  return client.create({
    body: request.body,
    requestOptions: {
      timeout,
      idempotencyKey: request.idempotencyKey
    }
  });
}

export function getMercadoPagoPixDetails(payment, order, expirationDate) {
  const paymentId = String(payment?.id || "");
  if (!/^\d+$/.test(paymentId) ||
      payment?.external_reference !== order.id ||
      payment?.currency_id !== "BRL" ||
      Math.round(Number(payment?.transaction_amount) * 100) !== Math.round(order.total * 100) ||
      payment?.payment_method_id !== "pix" ||
      payment?.payment_type_id !== "bank_transfer") {
    throw new Error("O Mercado Pago retornou uma cobrança PIX que não corresponde ao pedido.");
  }
  const transaction = payment?.point_of_interaction?.transaction_data;
  const qrCode = String(transaction?.qr_code || "");
  const qrCodeBase64 = String(transaction?.qr_code_base64 || "");
  if (!qrCode || !qrCodeBase64) {
    throw new Error("O Mercado Pago não retornou o QR Code PIX.");
  }
  const expiresAt = String(payment?.date_of_expiration || expirationDate || "");
  const providerStatus = String(payment?.status || "");
  if (![
    "pending", "approved", "authorized", "in_process", "in_mediation",
    "rejected", "cancelled", "expired", "refunded", "charged_back"
  ].includes(providerStatus)) {
    throw new Error("O Mercado Pago retornou um estado de pagamento desconhecido.");
  }
  if (!/^\d+$/.test(paymentId) || !Number.isFinite(Date.parse(expiresAt))) {
    throw new Error("O Mercado Pago retornou uma data de expiração inválida.");
  }
  return {
    id: paymentId,
    providerStatus,
    qrCode,
    qrCodeBase64,
    expiresAt
  };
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
