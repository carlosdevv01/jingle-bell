import { createHash, timingSafeEqual } from "node:crypto";

export const PAGBANK_API_ORIGIN = "https://sandbox.api.pagseguro.com";
export const PAGBANK_WEBHOOK_PATH = "/api/webhooks/pagbank";
const requestTimeoutMs = 8000;

function getSettings(env) {
  const accessToken = String(env.PAGBANK_ACCESS_TOKEN || "").trim();
  const environment = String(env.PAGBANK_ENVIRONMENT || "").trim().toLowerCase();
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

  return { accessToken, environment, siteOrigin };
}

export function getPagBankConfigIssue(env = process.env) {
  const { accessToken, environment, siteOrigin } = getSettings(env);
  if (environment !== "sandbox") return "Defina PAGBANK_ENVIRONMENT=sandbox. O ambiente de produção ainda não está habilitado.";
  if (!accessToken) return "Configure PAGBANK_ACCESS_TOKEN com um token de acesso do PagBank Sandbox.";
  if (!siteOrigin) return "Configure PUBLIC_BASE_URL com a origem HTTPS pública da loja.";
  return "";
}

export function getPagBankConfig(env = process.env) {
  if (getPagBankConfigIssue(env)) return null;
  const { accessToken, siteOrigin } = getSettings(env);
  return { accessToken, siteOrigin, apiOrigin: PAGBANK_API_ORIGIN };
}

function cents(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0 || Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-6) {
    throw new Error("O valor do pedido não é válido para o PagBank.");
  }
  return Math.round(amount * 100);
}

function customerPhones(phone) {
  const digits = String(phone || "").replace(/\D/g, "").replace(/^55(?=\d{10,11}$)/, "");
  if (!digits) return [];
  if (!/^\d{10,11}$/.test(digits)) throw new Error("Informe um celular com DDD válido.");
  return [{
    country: "55",
    area: digits.slice(0, 2),
    number: digits.slice(2),
    type: "MOBILE"
  }];
}

function requestHeaders(accessToken) {
  return {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    "Content-Type": "application/json"
  };
}

async function readJsonResponse(response, operation) {
  if (!response.ok) throw new Error(`A API PagBank retornou HTTP ${response.status} ao ${operation}.`);
  try {
    return await response.json();
  } catch {
    throw new Error(`A API PagBank retornou uma resposta inválida ao ${operation}.`);
  }
}

function qrCodeFrom(order) {
  const charge = Array.isArray(order.charges)
    ? order.charges.find((item) => item?.payment_method?.type === "PIX")
    : null;
  const orderQr = Array.isArray(order.qr_code) ? order.qr_code[0] : null;
  const chargeQr = charge?.qr_code || null;
  const qr = chargeQr || orderQr;
  const links = [
    ...(Array.isArray(charge?.links) ? charge.links : []),
    ...(Array.isArray(chargeQr?.links) ? chargeQr.links : []),
    ...(Array.isArray(orderQr?.links) ? orderQr.links : [])
  ];
  return { charge, qr, links };
}

function validatedPngUrl(link, apiOrigin) {
  let url;
  try {
    url = new URL(String(link?.href || ""));
  } catch {
    throw new Error("A API PagBank não retornou o link oficial da imagem do QR Code.");
  }
  if (url.origin !== apiOrigin || !/^\/qrcode\/QRCO_[A-Z\d-]+\/png$/i.test(url.pathname) || url.search || url.hash) {
    throw new Error("A API PagBank retornou um link de QR Code inválido.");
  }
  return url;
}

function validPng(bytes) {
  return bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
}

export function preparePagBankPixRequest(order, taxId, config, expirationDate) {
  const normalizedTaxId = String(taxId || "").replace(/\D/g, "");
  if (!/^(?:\d{11}|\d{14})$/.test(normalizedTaxId)) {
    throw new Error("Informe um CPF ou CNPJ válido para o pagamento Pix.");
  }
  if (!/^CN-[A-Z\d-]{8,40}$/.test(String(order.id || ""))) {
    throw new Error("O identificador do pedido não é válido para o PagBank.");
  }

  const expiresAt = expirationDate || new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  if (!Number.isFinite(Date.parse(expiresAt))) {
    throw new Error("A data de expiração do Pix não é válida.");
  }
  const orderBody = {
    reference_id: order.id,
    customer: {
      name: order.customer.name,
      email: order.customer.email,
      tax_id: normalizedTaxId,
      phones: customerPhones(order.customer.phone)
    },
    items: order.items.map((item) => ({
      reference_id: String(item.id),
      name: String(item.name).slice(0, 200),
      quantity: item.quantity,
      unit_amount: cents(item.unitPrice)
    })),
    shipping: {
      address: {
        street: order.address.street,
        number: order.address.number,
        complement: order.address.complement || undefined,
        locality: order.address.district,
        city: order.address.city,
        region_code: order.address.state,
        country: "BRA",
        postal_code: String(order.address.cep).replace(/\D/g, "")
      }
    },
    charges: [{
      reference_id: order.id,
      description: `Pedido ${order.id} - Casa de Natal`,
      amount: { value: cents(order.total), currency: "BRL" },
      payment_method: {
        type: "PIX",
        pix: { expiration_date: expiresAt }
      }
    }],
    notification_urls: [`${config.siteOrigin}${PAGBANK_WEBHOOK_PATH}`]
  };
  return {
    idempotencyKey: order.id,
    body: JSON.stringify(orderBody),
    expirationDate: expiresAt
  };
}

export async function submitPagBankPixRequest(request, order, config, { fetchImpl = fetch } = {}) {
  if (request?.idempotencyKey !== order.id || typeof request.body !== "string") {
    throw new Error("A tentativa PagBank persistida não corresponde ao pedido.");
  }
  const response = await fetchImpl(`${config.apiOrigin}/orders`, {
    method: "POST",
    headers: {
      ...requestHeaders(config.accessToken),
      "x-idempotency-key": request.idempotencyKey
    },
    body: request.body,
    signal: AbortSignal.timeout(requestTimeoutMs)
  });
  const createdOrder = await readJsonResponse(response, "criar o pedido Pix");
  getPagBankPixDetails(createdOrder, order, config, request.expirationDate);
  return createdOrder;
}

export function getPagBankPixDetails(providerOrder, order, config, expectedExpirationDate) {
  const orderId = String(providerOrder.id || "");
  const { charge, qr, links } = qrCodeFrom(providerOrder);
  const qrText = String(qr?.text || "");
  const rawChargeId = String(charge?.id || "");
  const chargeId = /^CHAR_[A-Z\d-]+$/i.test(rawChargeId) ? rawChargeId : null;
  const providerStatus = String(charge?.status || "").trim().toUpperCase();

  if (!/^ORDE_[A-Z\d-]+$/i.test(orderId) ||
      providerOrder.reference_id !== order.id ||
      charge?.payment_method?.type !== "PIX" ||
      charge?.amount?.currency !== "BRL" ||
      Number(charge.amount.value) !== cents(order.total) ||
      !providerStatus) {
    throw new Error("O pedido Pix retornado pelo PagBank não corresponde ao pedido da loja.");
  }

  const imageLink = links.find((item) => item?.rel === "QRCODE.PNG");
  let qrImageUrl = null;
  if (imageLink) {
    try {
      qrImageUrl = validatedPngUrl(imageLink, config.apiOrigin).toString();
    } catch {
      qrImageUrl = null;
    }
  }
  const expirationDate = String(charge?.payment_method?.pix?.expiration_date || expectedExpirationDate || "");
  if (expirationDate && !Number.isFinite(Date.parse(expirationDate))) {
    throw new Error("O PagBank retornou uma data de expiração inválida.");
  }
  return {
    id: orderId,
    chargeId,
    providerStatus,
    qrCode: qrText || null,
    qrImageUrl,
    expirationDate: expirationDate || null
  };
}

export async function fetchPagBankQrImage(imageUrl, config, { fetchImpl = fetch } = {}) {
  const qrImageUrl = validatedPngUrl({ href: imageUrl }, config.apiOrigin);
  const imageResponse = await fetchImpl(qrImageUrl, {
    headers: {
      Authorization: `Bearer ${config.accessToken}`,
      Accept: "image/png"
    },
    signal: AbortSignal.timeout(requestTimeoutMs)
  });
  if (!imageResponse.ok || !String(imageResponse.headers.get("content-type") || "").toLowerCase().startsWith("image/png")) {
    throw new Error("Não foi possível obter a imagem do QR Code Pix do PagBank.");
  }
  const png = Buffer.from(await imageResponse.arrayBuffer());
  if (!validPng(png)) throw new Error("O PagBank retornou uma imagem de QR Code inválida.");
  return png.toString("base64");
}

export async function createPagBankPixOrder(order, taxId, config, {
  fetchImpl = fetch,
  now = Date.now,
  expirationDate
} = {}) {
  const request = preparePagBankPixRequest(
    order,
    taxId,
    config,
    expirationDate || new Date(now() + 24 * 60 * 60 * 1000).toISOString()
  );
  const providerOrder = await submitPagBankPixRequest(request, order, config, { fetchImpl });
  const details = getPagBankPixDetails(providerOrder, order, config, request.expirationDate);
  const qrCodeBase64 = details.qrImageUrl
    ? await fetchPagBankQrImage(details.qrImageUrl, config, { fetchImpl })
    : null;
  return { ...details, qrCodeBase64 };
}

export async function fetchPagBankOrder(orderId, config, { fetchImpl = fetch } = {}) {
  if (!/^ORDE_[A-Z\d-]+$/i.test(String(orderId || ""))) {
    throw new Error("O identificador do pedido PagBank é inválido.");
  }
  const response = await fetchImpl(`${config.apiOrigin}/orders/${encodeURIComponent(orderId)}`, {
    headers: {
      Authorization: `Bearer ${config.accessToken}`,
      Accept: "application/json"
    },
    signal: AbortSignal.timeout(requestTimeoutMs)
  });
  return readJsonResponse(response, "consultar o pedido");
}

export function verifyPagBankWebhook({ authenticityToken, rawBody, accessToken }) {
  if (!authenticityToken || !accessToken || !rawBody) return false;
  if (!/^[a-f\d]{64}$/i.test(authenticityToken)) return false;
  const expected = createHash("sha256")
    .update(accessToken)
    .update("-")
    .update(rawBody)
    .digest();
  const received = Buffer.from(authenticityToken, "hex");
  return received.length === expected.length && timingSafeEqual(received, expected);
}
