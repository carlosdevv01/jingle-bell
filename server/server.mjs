import { createServer } from "node:http";
import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { promisify } from "node:util";
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fetchMercadoPagoPayment,
  getMercadoPagoConfig,
  MERCADOPAGO_WEBHOOK_PATH
} from "./mercadopago.mjs";
import {
  fetchPagBankQrImage,
  fetchPagBankOrder,
  getPagBankPixDetails,
  getPagBankConfig,
  getPagBankConfigIssue,
  PAGBANK_WEBHOOK_PATH,
  preparePagBankPixRequest,
  submitPagBankPixRequest,
  verifyPagBankWebhook
} from "./pagbank.mjs";
import {
  decryptPagBankRequest,
  encryptPagBankRequest,
  getPagBankRequestEncryptionKey
} from "./pagbank-request-crypto.mjs";
import { createPagBankReconciliationWorker } from "./pagbank-reconciliation.mjs";
import { createLeaseHeartbeat } from "./lease-heartbeat.mjs";
import { getOrderPaymentProvider } from "./payment-state.mjs";
import {
  createMercadoPagoWebhookWorker,
  enqueueMercadoPagoWebhook,
  receiveMercadoPagoWebhook
} from "./webhook-queue.mjs";
import { createPostgresPool } from "./postgres-pool.mjs";
import {
  applyMercadoPagoPayment,
  applyMercadoPagoWebhookPayment,
  applyPagBankOrder,
  assertRuntimeDatabase,
  clearAdminLoginAttempts,
  claimPagBankCheckout,
  cleanupExpiredAdminData,
  createAdmin,
  createAdminSession,
  deleteAdminSession,
  getAdminLoginAttempt,
  getAdmin,
  getAdminData,
  getOrder,
  getProducts,
  refreshAdminSession,
  reserveAdminLoginAttempt,
  finishPagBankReconciliation,
  markPagBankAttemptIndeterminate,
  persistPagBankRequest,
  recordPagBankWebhook,
  reserveCheckout,
  renewPagBankReconciliation,
  savePagBankPayment,
  savePagBankQrImage,
  updateOrderStatus,
  upsertProduct
} from "./postgres-store.mjs";

const scrypt = promisify(scryptCallback);

const categories = [
  "Árvores de Natal", "Bolas e enfeites", "Pisca-piscas", "Guirlandas",
  "Papai Noel", "Presépios", "Decoração de mesa", "Presentes e lembrancinhas"
];

export async function createApplication({
  pool: suppliedPool,
  assertDatabase = true,
  localWorkers = false
} = {}) {
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pendingOrderCheckouts = new Map();
const sessionDuration = 8 * 60 * 60 * 1000;
const database = suppliedPool || createPostgresPool();
if (assertDatabase) await assertRuntimeDatabase(database);
const dummySalt = randomBytes(16);

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(response, status, value) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  response.end(JSON.stringify(value));
}

function setSecurityHeaders(response) {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
}

function parseCookies(request) {
  return Object.fromEntries((request.headers.cookie || "").split(";").map((part) => {
    const [key, ...value] = part.trim().split("=");
    return [key, decodeURIComponent(value.join("="))];
  }).filter(([key]) => key));
}

function setAdminCookie(response, token, maxAge = 28800) {
  const secure = process.env.NODE_ENV === "production" || process.env.VERCEL === "1";
  response.setHeader(
    "Set-Cookie",
    `casa_admin=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secure ? "; Secure" : ""}`
  );
}

async function isAdmin(request, response) {
  const token = parseCookies(request).casa_admin;
  if (!token || !/^[a-f\d]{64}$/i.test(token)) return false;
  const now = new Date();
  const authenticated = await refreshAdminSession(
    database,
    createHash("sha256").update(token).digest("hex"),
    now,
    new Date(now.getTime() + sessionDuration)
  );
  if (authenticated) setAdminCookie(response, token);
  return authenticated;
}

function clientIp(request) {
  if (process.env.VERCEL === "1") {
    const forwarded = String(request.headers["x-forwarded-for"] || "")
      .split(",").map((value) => value.trim()).filter(Boolean);
    const trustedProxyValue = forwarded.at(-1);
    if (trustedProxyValue && isIP(trustedProxyValue)) return trustedProxyValue;
  }
  const remoteAddress = request.socket?.remoteAddress;
  return remoteAddress && isIP(remoteAddress) ? remoteAddress : "unknown";
}

function cronSecretMatches(request) {
  const secret = String(process.env.CRON_SECRET || "");
  const authorization = String(request.headers.authorization || "");
  const supplied = authorization.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : String(request.headers["x-cron-secret"] || "");
  const expectedBytes = Buffer.from(secret);
  const suppliedBytes = Buffer.from(supplied);
  return expectedBytes.length > 0 &&
    suppliedBytes.length === expectedBytes.length &&
    timingSafeEqual(suppliedBytes, expectedBytes);
}

function requireSameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === request.headers.host;
  } catch {
    return false;
  }
}

async function bodyBuffer(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += bytes.length;
    if (length > 1024 * 1024) throw new RequestError(413, "Requisição muito grande.");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

async function bodyJson(request) {
  const raw = (await bodyBuffer(request)).toString("utf8");
  try {
    return JSON.parse(raw || "{}");
  } catch {
    throw new RequestError(400, "Envie um JSON válido.");
  }
}

function safeProduct(product) {
  const imageCandidates = Array.isArray(product.images) ? product.images : [product.image];
  const images = [...new Set(imageCandidates
    .map((image) => String(image || "").trim().slice(0, 1000))
    .filter(Boolean))].slice(0, 12);
  return {
    id: String(product.id || ""),
    name: String(product.name || "").trim().slice(0, 100),
    category: categories.includes(product.category) ? product.category : "",
    description: String(product.description || "").trim().slice(0, 500),
    price: Number(product.price),
    compareAt: product.compareAt == null || product.compareAt === "" ? null : Number(product.compareAt),
    stock: Number(product.stock),
    image: images[0] || String(product.image || "").trim().slice(0, 1000),
    images,
    active: product.active !== false,
    badge: String(product.badge || "").trim().slice(0, 30)
  };
}

function validProduct(product) {
  const validImage = (image) => image.startsWith("/") && !image.startsWith("//") && !image.split("/").includes("..")
    ? true
    : (() => {
      try { return new URL(image).protocol === "https:"; }
      catch { return false; }
    })();
  return product.name && product.category && product.description &&
    Number.isFinite(product.price) && product.price >= 0 &&
    (product.compareAt === null || (Number.isFinite(product.compareAt) && product.compareAt >= 0)) &&
    Number.isInteger(product.stock) && product.stock >= 0 &&
    product.images.length > 0 && product.images.length <= 12 &&
    product.images.every(validImage) && product.image === product.images[0];
}

const mercadoPagoWebhookWorker = createMercadoPagoWebhookWorker({
  pool: database,
  autoSchedule: localWorkers,
  fetchPayment: async (paymentId) => {
    const config = getMercadoPagoConfig();
    if (!config) throw new Error("Mercado Pago webhook is not configured.");
    return fetchMercadoPagoPayment(paymentId, config.accessToken, { timeout: 8000 });
  },
  applyPayment: (paymentId, payment, job) => applyMercadoPagoWebhookPayment(
    database,
    paymentId,
    payment,
    Number(job.attempts)
  )
});
const pagBankReconciliationWorker = createPagBankReconciliationWorker({
  pool: database,
  getConfig: getPagBankConfig,
  getEncryptionKey: getPagBankRequestEncryptionKey,
  autoSchedule: localWorkers
});

async function handleApi(request, response, url) {
  const route = url.pathname;
  const method = request.method;

  if (method === "GET" && route === "/api/cron/mercadopago") {
    return handleCron(request, response, "mercadopago");
  }
  if (method === "GET" && route === "/api/cron/pagbank") {
    return handleCron(request, response, "pagbank");
  }

  if (method === "GET" && route === "/api/store") {
    return json(response, 200, {
      products: await getProducts(database, { activeOnly: true }),
      categories,
      paymentConfigured: Boolean(getPagBankConfig()),
      paymentConfigurationMessage: getPagBankConfigIssue(),
      shippingConfigured: Boolean(process.env.SHIPPING_API_TOKEN && process.env.SHIPPING_PROVIDER)
    });
  }

  if (method === "GET" && route.startsWith("/api/orders/") && route.endsWith("/payment")) {
    const orderId = decodeURIComponent(route.slice("/api/orders/".length, -"/payment".length));
    if (!/^CN-[A-Z0-9-]{8,40}$/.test(orderId)) return json(response, 400, { error: "Identificador do pedido inválido." });
    const order = await getOrder(database, orderId);
    if (!order) return json(response, 404, { error: "Pedido não encontrado." });
    const provider = getOrderPaymentProvider(order);
    if (!["mercadopago", "pagbank"].includes(provider)) {
      return json(response, 409, { error: "Este pedido não possui um provedor de pagamento identificável." });
    }

    if (!["approved", "rejected", "cancelled", "expired", "refunded", "charged_back"].includes(order.paymentStatus)) {
      if (!order.providerPaymentId) {
        return json(response, 409, { error: "Este pedido não possui uma cobrança Pix direta para consultar." });
      }
      if (provider === "pagbank") {
        const config = getPagBankConfig();
        if (!config) return json(response, 503, { error: getPagBankConfigIssue() });
        let providerOrder;
        try {
          providerOrder = await fetchPagBankOrder(order.providerPaymentId, config);
        } catch (error) {
          console.error("PagBank order status lookup failed:", error instanceof Error ? error.name : "UnknownError");
          return json(response, 502, { error: "Não foi possível consultar o pagamento no PagBank. Tente novamente." });
        }
        const result = await applyPagBankOrder(database, providerOrder);
        if (!result) return json(response, 409, { error: "O pedido consultado não corresponde ao pagamento PagBank." });
        return json(response, 200, result);
      }
      if (order.paymentPreferenceId) {
        return json(response, 409, { error: "Este pedido usa uma preferência Mercado Pago e não possui uma cobrança Pix direta para consultar." });
      }
      const config = getMercadoPagoConfig();
      if (!config) return json(response, 503, { error: "A consulta dos pagamentos Mercado Pago antigos não está configurada." });
      let providerPayment;
      try {
        providerPayment = await fetchMercadoPagoPayment(order.providerPaymentId, config.accessToken);
      } catch (error) {
        console.error("Mercado Pago Pix status lookup failed:", error instanceof Error ? error.name : "UnknownError");
        return json(response, 502, { error: "Não foi possível consultar o pagamento no Mercado Pago. Tente novamente." });
      }
      const result = await applyMercadoPagoPayment(database, order.providerPaymentId, providerPayment);
      if (!result) return json(response, 409, { error: "O pagamento consultado não corresponde ao pedido." });
      return json(response, 200, result);
    }
    return json(response, 200, { orderId: order.id, paymentStatus: order.paymentStatus, total: order.total, provider });
  }

  if (method === "POST" && route === PAGBANK_WEBHOOK_PATH) {
    const config = getPagBankConfig();
    if (!config) return json(response, 503, { error: getPagBankConfigIssue() });
    const rawBody = await bodyBuffer(request);
    if (!verifyPagBankWebhook({
      authenticityToken: String(request.headers["x-authenticity-token"] || ""),
      rawBody,
      accessToken: config.accessToken
    })) {
      return json(response, 401, { error: "A autenticidade da notificação PagBank não foi confirmada." });
    }
    let notification;
    try {
      notification = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return json(response, 400, { error: "A notificação PagBank não contém um JSON válido." });
    }
    const providerOrderId = String(notification.id || "");
    if (!/^ORDE_[A-Z\d-]+$/i.test(providerOrderId)) {
      return json(response, 400, { error: "A notificação PagBank não contém um pedido válido." });
    }

    let providerOrder;
    try {
      providerOrder = await fetchPagBankOrder(providerOrderId, config);
    } catch (error) {
      console.error("PagBank webhook order lookup failed:", error instanceof Error ? error.name : "UnknownError");
      return json(response, 503, { error: "Não foi possível confirmar o pedido PagBank. Tente novamente." });
    }
    await recordPagBankWebhook(database, {
      notificationHash: createHash("sha256").update(rawBody).digest("hex"),
      notifiedOrderId: providerOrderId,
      providerOrder
    });
    return json(response, 200, { received: true });
  }

  if (method === "POST" && route === MERCADOPAGO_WEBHOOK_PATH) {
    const config = getMercadoPagoConfig();
    if (!config) return json(response, 503, { error: "O webhook do Mercado Pago não está configurado." });
    const body = await bodyJson(request);
    const type = String(url.searchParams.get("type") || body.type || url.searchParams.get("topic") || body.topic || "");
    const paymentId = String(url.searchParams.get("data.id") || body.data?.id || "");
    const receipt = await receiveMercadoPagoWebhook({
      signature: String(request.headers["x-signature"] || ""),
      requestId: String(request.headers["x-request-id"] || ""),
      dataId: paymentId,
      type,
      secret: config.webhookSecret,
      enqueue: (id) => enqueueMercadoPagoWebhook(database, id)
    });
    if (receipt.queued && localWorkers) {
      response.once("finish", () => {
        void mercadoPagoWebhookWorker.wake().catch((error) => {
          console.error("Mercado Pago webhook worker failed:", error instanceof Error ? error.name : "UnknownError");
        });
      });
    }
    return json(response, receipt.status, receipt.body);
  }

  if (method === "GET" && route === "/api/payments/return") {
    const config = getMercadoPagoConfig();
    if (!config) return json(response, 503, { error: "O pagamento ainda não está configurado." });
    const paymentId = String(url.searchParams.get("payment_id") || url.searchParams.get("collection_id") || "");
    const orderId = String(url.searchParams.get("external_reference") || "");
    if (!/^\d+$/.test(paymentId) || !/^CN-[A-Z0-9-]{8,40}$/.test(orderId)) {
      return json(response, 400, { error: "Não foi possível identificar o pagamento retornado pelo Mercado Pago." });
    }
    const order = await getOrder(database, orderId);
    if (!order || getOrderPaymentProvider(order) === "pagbank") {
      return json(response, 409, { error: "Este retorno não pertence a um pedido Mercado Pago antigo." });
    }
    let providerPayment;
    try {
      providerPayment = await fetchMercadoPagoPayment(paymentId, config.accessToken);
    } catch (error) {
      console.error("Mercado Pago return payment lookup failed:", error instanceof Error ? error.name : "UnknownError");
      return json(response, 502, { error: "Não foi possível consultar o pagamento no Mercado Pago. Tente novamente." });
    }
    if (String(providerPayment.external_reference || "") !== orderId) {
      return json(response, 404, { error: "O pagamento não corresponde ao pedido informado." });
    }
    const result = await applyMercadoPagoPayment(database, paymentId, providerPayment);
    if (!result) return json(response, 409, { error: "Os dados do pagamento não correspondem ao pedido." });
    return json(response, 200, result);
  }

  if (route.startsWith("/api/admin/") && !requireSameOrigin(request)) {
    return json(response, 403, { error: "Origem da requisição não permitida." });
  }

  if (method === "GET" && route === "/api/admin/session") {
    return json(response, 200, { authenticated: await isAdmin(request, response), setupRequired: !(await getAdmin(database)) });
  }

  if (method === "POST" && route === "/api/admin/setup") {
    if (await getAdmin(database)) return json(response, 409, { error: "A administração já foi configurada." });
    const body = await bodyJson(request);
    const email = String(body.email || "").trim().toLowerCase();
    const password = String(body.password || "");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 12 || password.length > 128) {
      return json(response, 400, { error: "Informe um e-mail válido e uma senha de 12 a 128 caracteres." });
    }
    const salt = randomBytes(16);
    const hash = await scrypt(password, salt, 64);
    const created = await createAdmin(database, { email, salt: salt.toString("hex"), hash: hash.toString("hex") });
    if (!created) return json(response, 409, { error: "A administração já foi configurada." });
    const token = randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + sessionDuration);
    await createAdminSession(database, createHash("sha256").update(token).digest("hex"), expiresAt);
    setAdminCookie(response, token);
    return json(response, 201, { authenticated: true });
  }

  if (method === "POST" && route === "/api/admin/login") {
    const body = await bodyJson(request);
    const email = String(body.email || "").trim().toLowerCase();
    const password = String(body.password || "");
    const ipHash = createHash("sha256").update(clientIp(request)).digest("hex");
    const now = Date.now();
    const attempt = await getAdminLoginAttempt(database, ipHash, now);
    if (attempt?.attempts >= 8 && attempt.blockedUntil > now) {
      return json(response, 429, { error: "Muitas tentativas de acesso. Aguarde 15 minutos e tente novamente." });
    }
    const reservedAttempt = await reserveAdminLoginAttempt(database, ipHash, new Date(now));
    if (reservedAttempt.blocked || reservedAttempt.attempts > 8) {
      return json(response, 429, { error: "Muitas tentativas de acesso. Aguarde 15 minutos e tente novamente." });
    }
    const admin = await getAdmin(database);
    const salt = admin && email === admin.email ? Buffer.from(admin.salt, "hex") : dummySalt;
    const actual = await scrypt(password.slice(0, 128), salt, 64);
    const expected = admin ? Buffer.from(admin.hash, "hex") : Buffer.alloc(64);
    const passwordMatches = actual.length === expected.length && timingSafeEqual(actual, expected);
    if (!admin || email !== admin.email || password.length > 128 || !passwordMatches) {
      return json(response, 401, { error: "E-mail ou senha incorretos." });
    }
    await clearAdminLoginAttempts(database, ipHash);
    const token = randomBytes(32).toString("hex");
    await createAdminSession(
      database,
      createHash("sha256").update(token).digest("hex"),
      new Date(Date.now() + sessionDuration)
    );
    setAdminCookie(response, token);
    return json(response, 200, { authenticated: true });
  }

  if (method === "POST" && route === "/api/admin/logout") {
    const token = parseCookies(request).casa_admin;
    if (token && /^[a-f\d]{64}$/i.test(token)) {
      await deleteAdminSession(database, createHash("sha256").update(token).digest("hex"));
    }
    setAdminCookie(response, "", 0);
    return json(response, 200, { authenticated: false });
  }

  if (route.startsWith("/api/admin/")) {
    if (!await isAdmin(request, response)) return json(response, 401, { error: "Entre na administração para continuar." });
    if (method === "GET" && route === "/api/admin/data") {
      const data = await getAdminData(database);
      const orders = data.orders.map(({ paymentQrCode: _qrCode, paymentQrCodeBase64: _qrCodeBase64, paymentExpiresAt: _expiresAt, ...order }) => order);
      return json(response, 200, { ...data, orders });
    }
    if (method === "POST" && route === "/api/admin/products") {
      const product = safeProduct(await bodyJson(request));
      if (!validProduct(product)) return json(response, 400, { error: "Confira nome, categoria, preço, estoque e foto do produto." });
      if (!product.id) product.id = `produto-${randomBytes(6).toString("hex")}`;
      return json(response, 200, { product: await upsertProduct(database, product) });
    }
    if (method === "PATCH" && route.startsWith("/api/admin/orders/")) {
      const id = decodeURIComponent(route.slice("/api/admin/orders/".length));
      const body = await bodyJson(request);
      const allowed = ["Aguardando pagamento", "Em separação", "Enviado", "Entregue", "Cancelado"];
      if (!allowed.includes(body.status)) return json(response, 400, { error: "Status de pedido inválido." });
      const result = await updateOrderStatus(
        database,
        id,
        body.status,
        String(body.trackingCode || "").trim().slice(0, 100) || null
      );
      if (result.error) return json(response, result.error.status, { error: result.error.message });
      return json(response, 200, { order: result.order });
    }
    return json(response, 404, { error: "Rota administrativa não encontrada." });
  }

  if (method === "POST" && route === "/api/shipping/quote") {
    const body = await bodyJson(request);
    if (!/^\d{8}$/.test(String(body.cep || "").replace(/\D/g, ""))) {
      return json(response, 400, { error: "Informe um CEP válido com 8 números." });
    }
    return json(response, 200, {
      options: [
        { id: "standard", name: "Entrega padrão — grátis na Promoção de Natal", price: 0, days: "3 a 7 dias, independentemente da região (estimativa)" }
      ],
      estimate: true
    });
  }

  if (method === "POST" && route === "/api/coupons/validate") {
    const body = await bodyJson(request);
    const code = String(body.code || "").trim().toUpperCase();
    if (code !== "NATAL2026") return json(response, 400, { error: "Cupom inválido. Confira o código e tente novamente." });
    return json(response, 200, { valid: true, code, percent: 20 });
  }

  if (method === "POST" && route === "/api/orders") {
    const body = await bodyJson(request);
    const { customer, address, items, shipping } = body;
    const checkoutKey = String(body.checkoutKey || "");
    if (!/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(checkoutKey)) {
      return json(response, 400, { error: "Não foi possível identificar esta tentativa de checkout. Atualize a página e tente novamente." });
    }
    if (body.privacyAcknowledged !== true) return json(response, 400, { error: "Confirme que leu o aviso de privacidade antes de continuar." });
    const email = String(customer?.email || "").trim();
    if (!customer || !String(customer.name || "").trim() || email.length < 10 || email.length > 160 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return json(response, 400, { error: "Informe seu nome e um e-mail válido." });
    }
    const taxId = String(customer.taxId || "").replace(/\D/g, "");
    if (!/^(?:\d{11}|\d{14})$/.test(taxId)) {
      return json(response, 400, { error: "Informe um CPF ou CNPJ com 11 ou 14 números para gerar o Pix PagBank." });
    }
    const phoneDigits = String(customer.phone || "").replace(/\D/g, "").replace(/^55(?=\d{10,11}$)/, "");
    if (phoneDigits && !/^\d{10,11}$/.test(phoneDigits)) {
      return json(response, 400, { error: "Informe um celular com DDD válido." });
    }
    const regionCode = String(address?.state || "").trim().toUpperCase();
    if (!address || !/^\d{8}$/.test(String(address.cep || "").replace(/\D/g, "")) ||
        !String(address.street || "").trim() || !String(address.number || "").trim() ||
        !String(address.district || "").trim() || !String(address.city || "").trim() || !/^[A-Z]{2}$/.test(regionCode)) {
      return json(response, 400, { error: "Informe o endereço completo e um CEP válido." });
    }
    if (!Array.isArray(items) || items.length === 0 || items.length > 50) return json(response, 400, { error: "Seu carrinho está vazio ou contém itens demais." });
    const quantities = new Map();
    for (const item of items) {
      const quantity = Number(item.quantity);
      if (!Number.isInteger(quantity) || quantity < 1) return json(response, 400, { error: "Quantidade de produto inválida." });
      quantities.set(String(item.id), (quantities.get(String(item.id)) || 0) + quantity);
    }
    const orderedItems = [];
    const products = await getProducts(database, { activeOnly: true });
    for (const [productId, quantity] of quantities) {
      const product = products.find((candidate) => candidate.id === productId);
      if (!product || !Number.isInteger(quantity) || quantity < 1) {
        return json(response, 400, { error: "Um produto não está mais disponível na quantidade solicitada. Atualize seu carrinho." });
      }
      orderedItems.push({ id: product.id, name: product.name, quantity, unitPrice: product.price });
    }
    const subtotal = Math.round(orderedItems.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0) * 100) / 100;
    const shippingId = String(shipping?.id || "");
    if (shippingId !== "standard") return json(response, 400, { error: "Selecione a entrega padrão." });
    const shippingValue = 0;
    const couponCode = String(body.couponCode || "").trim().toUpperCase();
    if (couponCode && couponCode !== "NATAL2026") return json(response, 400, { error: "Cupom inválido. Confira o código e tente novamente." });
    const discount = couponCode ? Math.round(subtotal * 0.2 * 100) / 100 : 0;
    const total = Math.round((subtotal - discount + shippingValue) * 100) / 100;
    if (total <= 0) return json(response, 400, { error: "O total do pedido precisa ser maior que zero para iniciar o pagamento." });
    const paymentConfig = getPagBankConfig();
    if (!paymentConfig) return json(response, 503, { error: getPagBankConfigIssue() });
    const encryptionKey = getPagBankRequestEncryptionKey();
    if (!encryptionKey) {
      return json(response, 503, { error: "Configure PAGBANK_REQUEST_ENCRYPTION_KEY com uma chave Base64 de 32 bytes." });
    }
    const expirationDate = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const order = {
      id: `CN-${checkoutKey.toUpperCase()}`,
      createdAt: new Date().toISOString(),
      status: "Aguardando pagamento",
      customer: { name: String(customer.name).trim().slice(0, 120), email, phone: String(customer.phone || "").trim().slice(0, 30) },
      address: Object.fromEntries(["cep", "street", "number", "complement", "district", "city", "state"].map((key) => [
        key,
        key === "state" ? regionCode : String(address[key] || "").trim().slice(0, 120)
      ])),
      items: orderedItems,
      subtotal,
      shipping: shippingValue,
      discount,
      couponCode: couponCode || null,
      total,
      payment: "Pix via PagBank",
      paymentPendingConfiguration: false,
      paymentStatus: "pending",
      paymentPreferenceId: null,
      providerPaymentId: null,
      paymentQrCode: null,
      paymentQrCodeBase64: null,
      paymentExpiresAt: expirationDate,
      stockReleased: false,
      trackingCode: null,
      privacyAcknowledged: true
    };
    const initialRequest = preparePagBankPixRequest(order, taxId, paymentConfig, expirationDate);
    const encryptedInitialRequest = encryptPagBankRequest(initialRequest.body, encryptionKey);
    const checkoutFingerprint = createHash("sha256").update(initialRequest.body).digest("hex");

    const pendingCheckout = pendingOrderCheckouts.get(order.id);
    if (pendingCheckout?.fingerprint === checkoutFingerprint) {
      const result = await pendingCheckout.promise;
      return json(response, result.status, result.body);
    }

    const checkoutCreation = (async () => {
      let reservation;
      try {
        reservation = await reserveCheckout(database, order, {
          idempotencyKey: initialRequest.idempotencyKey,
          encryptedPayload: encryptedInitialRequest,
          reservationExpiresAt: expirationDate,
          nextAttemptAt: new Date(Date.now() + 60 * 1000)
        });
      } catch (error) {
        console.error("Checkout reservation failed:", error instanceof Error ? error.name : "UnknownError");
        return { status: 500, body: { error: "Não foi possível reservar o estoque. Tente novamente." } };
      }
      if (reservation.kind === "conflict") {
        return { status: 409, body: { error: "Esta tentativa de checkout já foi utilizada. Atualize seu carrinho para iniciar um novo pedido." } };
      }
      if (reservation.kind === "stock_changed") {
        return { status: 409, body: { error: "O estoque mudou durante o checkout. Atualize seu carrinho e tente novamente." } };
      }
      if (reservation.kind === "price_changed") {
        return { status: 409, body: { error: "O preço mudou durante o checkout. Atualize seu carrinho e tente novamente." } };
      }
      const reservedOrder = reservation.order;
      const requestExpiration = reservedOrder.paymentExpiresAt || expirationDate;
      const candidateRequest = preparePagBankPixRequest(
        reservedOrder,
        taxId,
        paymentConfig,
        requestExpiration
      );
      if (reservation.encryptedPayload &&
          decryptPagBankRequest(reservation.encryptedPayload, encryptionKey) !== candidateRequest.body) {
        return { status: 409, body: { error: "Esta tentativa já foi usada com outros dados. Inicie um novo checkout." } };
      }
      if (!reservation.needsPayment) {
        return {
          status: 200,
          body: {
            order: {
              id: reservedOrder.id, status: reservedOrder.status, subtotal: reservedOrder.subtotal,
              discount: reservedOrder.discount, shipping: reservedOrder.shipping, total: reservedOrder.total,
              couponCode: reservedOrder.couponCode, paymentStatus: reservedOrder.paymentStatus, provider: "pagbank"
            },
            pix: reservedOrder.paymentStatus === "pending" ? {
              qrCode: reservedOrder.paymentQrCode,
              qrCodeBase64: reservedOrder.paymentQrCodeBase64,
              expiresAt: reservedOrder.paymentExpiresAt
            } : null
          }
        };
      }
      let persistedRequest;
      try {
        persistedRequest = await persistPagBankRequest(database, reservedOrder.id, {
          idempotencyKey: candidateRequest.idempotencyKey,
          encryptedPayload: encryptPagBankRequest(candidateRequest.body, encryptionKey),
          expirationDate: requestExpiration
        });
      } catch (error) {
        console.error("PagBank request persistence failed:", error instanceof Error ? error.name : "UnknownError");
        return { status: 500, body: { error: "Não foi possível preparar a tentativa Pix. Tente novamente." } };
      }
      if (persistedRequest.kind === "conflict") {
        return { status: 409, body: { error: "Esta tentativa já foi usada com outros dados. Inicie um novo checkout." } };
      }
      const originalRequestBody = decryptPagBankRequest(persistedRequest.encryptedPayload, encryptionKey);
      if (originalRequestBody !== candidateRequest.body) {
        return { status: 409, body: { error: "Esta tentativa já possui uma requisição PagBank diferente. Continue a tentativa original." } };
      }
      const leaseStartedAt = new Date();
      const leaseDurationMs = 30000;
      const leaseAttempt = await claimPagBankCheckout(
        database,
        reservedOrder.id,
        leaseStartedAt,
        new Date(leaseStartedAt.getTime() + leaseDurationMs)
      );
      if (leaseAttempt == null) {
        return {
          status: 200,
          body: {
            order: {
              id: reservedOrder.id, status: reservedOrder.status, subtotal: reservedOrder.subtotal,
              discount: reservedOrder.discount, shipping: reservedOrder.shipping, total: reservedOrder.total,
              couponCode: reservedOrder.couponCode, paymentStatus: reservedOrder.paymentStatus, provider: "pagbank"
            },
            pix: reservedOrder.paymentQrCode && reservedOrder.paymentQrCodeBase64 ? {
              qrCode: reservedOrder.paymentQrCode,
              qrCodeBase64: reservedOrder.paymentQrCodeBase64,
              expiresAt: reservedOrder.paymentExpiresAt
            } : null
          }
        };
      }
      const pagBankRequest = {
        idempotencyKey: persistedRequest.idempotencyKey,
        body: originalRequestBody,
        expirationDate: new Date(persistedRequest.expirationDate).toISOString()
      };
      const lease = createLeaseHeartbeat({
        renew: () => renewPagBankReconciliation(
          database,
          reservedOrder.id,
          Number(leaseAttempt),
          new Date(),
          new Date(Date.now() + leaseDurationMs)
        ),
        onError: (error) => console.error(
          "PagBank checkout lease renewal failed:",
          error instanceof Error ? error.name : "UnknownError"
        )
      });

      try {
        let providerOrder;
        try {
          if (!await lease.assertOwned()) {
            return { status: 502, body: { error: "A tentativa Pix será retomada pela reconciliação do pedido." } };
          }
          if (reservedOrder.providerPaymentId) {
            providerOrder = await fetchPagBankOrder(reservedOrder.providerPaymentId, paymentConfig);
          } else {
            const creationResponse = await submitPagBankPixRequest(pagBankRequest, reservedOrder, paymentConfig);
            const createdDetails = getPagBankPixDetails(
              creationResponse,
              reservedOrder,
              paymentConfig,
              pagBankRequest.expirationDate
            );
            const creationSaved = await savePagBankPayment(database, reservedOrder.id, {
              ...createdDetails,
              qrCodeBase64: null
            }, { leaseAttempt: Number(leaseAttempt) });
            if (!creationSaved) {
              return { status: 409, body: { error: "Não foi possível vincular o pedido PagBank à tentativa." } };
            }
            providerOrder = await fetchPagBankOrder(createdDetails.id, paymentConfig);
          }
        } catch (error) {
          const stillOwned = await lease.assertOwned();
          if (stillOwned) {
            const retryAt = new Date(Date.now() + 5000);
            if (reservedOrder.providerPaymentId) {
              await finishPagBankReconciliation(database, reservedOrder.id, retryAt, {
                leaseAttempt: Number(leaseAttempt)
              });
            } else {
              await markPagBankAttemptIndeterminate(database, reservedOrder.id, retryAt, {
                leaseAttempt: Number(leaseAttempt)
              });
            }
          }
          console.error("PagBank Pix order request failed:", error instanceof Error ? error.name : "UnknownError");
          return { status: 502, body: { error: "O resultado da tentativa Pix está pendente. A mesma tentativa será reconciliada sem gerar outra cobrança." } };
        }

        let pixDetails;
        try {
          pixDetails = getPagBankPixDetails(providerOrder, reservedOrder, paymentConfig, pagBankRequest.expirationDate);
        } catch (error) {
          await markPagBankAttemptIndeterminate(database, reservedOrder.id, new Date(Date.now() + 5000), {
            leaseAttempt: Number(leaseAttempt)
          });
          console.error("PagBank Pix response validation failed:", error instanceof Error ? error.name : "UnknownError");
          return { status: 502, body: { error: "O resultado da tentativa Pix está pendente de reconciliação." } };
        }
        const paymentSaved = await savePagBankPayment(database, reservedOrder.id, {
          ...pixDetails,
          qrCodeBase64: null
        }, { leaseAttempt: Number(leaseAttempt) });
        if (!paymentSaved) {
          return { status: 409, body: { error: "Não foi possível vincular a cobrança PagBank ao pedido." } };
        }
        const appliedPayment = await applyPagBankOrder(database, providerOrder, {
          leaseAttempt: Number(leaseAttempt)
        });
        if (!appliedPayment) {
          return { status: 409, body: { error: "O status retornado pelo PagBank não corresponde ao pedido." } };
        }
        const updatedOrder = await getOrder(database, reservedOrder.id);
        if (!updatedOrder) return { status: 404, body: { error: "Pedido não encontrado após a resposta PagBank." } };

        let pix = null;
        if (updatedOrder.paymentStatus === "pending") {
          if (!pixDetails.qrCode || !pixDetails.qrImageUrl) {
            await finishPagBankReconciliation(database, reservedOrder.id, new Date(Date.now() + 5000), {
              leaseAttempt: Number(leaseAttempt)
            });
            return { status: 502, body: { error: "O Pix foi criado, mas os dados do QR Code estão pendentes de recuperação." } };
          }
          try {
            const qrCodeBase64 = await fetchPagBankQrImage(pixDetails.qrImageUrl, paymentConfig);
            const imageSaved = await savePagBankQrImage(database, reservedOrder.id, qrCodeBase64, {
              leaseAttempt: Number(leaseAttempt)
            });
            if (!imageSaved) {
              return { status: 502, body: { error: "A tentativa Pix será retomada pela reconciliação do pedido." } };
            }
            pix = {
              qrCode: pixDetails.qrCode,
              qrCodeBase64,
              expiresAt: updatedOrder.paymentExpiresAt
            };
          } catch (error) {
            await finishPagBankReconciliation(database, reservedOrder.id, new Date(Date.now() + 5000), {
              leaseAttempt: Number(leaseAttempt)
            });
            console.error("PagBank QR image retrieval failed:", error instanceof Error ? error.name : "UnknownError");
            return { status: 502, body: { error: "O Pix foi criado, mas a imagem do QR Code será recuperada pela mesma tentativa." } };
          }
        }
        const nextAttemptAt = ["approved", "rejected", "cancelled", "expired", "refunded", "charged_back"]
          .includes(updatedOrder.paymentStatus)
          ? null
          : new Date(Date.now() + 5 * 60 * 1000);
        const leaseFinished = await finishPagBankReconciliation(database, reservedOrder.id, nextAttemptAt, {
          leaseAttempt: Number(leaseAttempt)
        });
        if (!leaseFinished) {
          return { status: 502, body: { error: "A tentativa Pix será retomada pela reconciliação do pedido." } };
        }
        return {
          status: 201,
          body: {
            order: {
              id: updatedOrder.id, status: updatedOrder.status, subtotal: updatedOrder.subtotal,
              discount: updatedOrder.discount, shipping: updatedOrder.shipping, total: updatedOrder.total,
              couponCode: updatedOrder.couponCode, paymentStatus: updatedOrder.paymentStatus, provider: "pagbank"
            },
            pix
          },
        };
      } finally {
        await lease.stop();
      }
    })();
    const ownsLocalSlot = !pendingCheckout;
    const checkoutEntry = { fingerprint: checkoutFingerprint, promise: checkoutCreation };
    if (ownsLocalSlot) pendingOrderCheckouts.set(order.id, checkoutEntry);
    try {
      const result = await checkoutCreation;
      return json(response, result.status, result.body);
    } finally {
      if (ownsLocalSlot && pendingOrderCheckouts.get(order.id) === checkoutEntry) {
        pendingOrderCheckouts.delete(order.id);
      }
    }
  }

  return json(response, 404, { error: "Rota não encontrada." });
}

const mimeTypes = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp"
};

async function handleRequest(request, response) {
  setSecurityHeaders(response);
  const url = new URL(request.url || "/", `http://${request.headers.host || "localhost"}`);
  if (url.pathname.startsWith("/api/")) {
    try {
      await handleApi(request, response, url);
    } catch (error) {
      console.error("Falha na API:", error instanceof Error ? error.name : "UnknownError");
      if (!response.headersSent) {
        const status = error instanceof RequestError ? error.status : 500;
        const message = error instanceof RequestError ? error.message : "Não foi possível concluir a solicitação.";
        json(response, status, { error: message });
      }
    }
    return;
  }
  const dist = resolve(root, "dist");
  if (!existsSync(resolve(dist, "index.html"))) {
    response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("A prévia está em desenvolvimento. Execute npm run dev ou npm run build.");
    return;
  }
  const requested = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname);
  const file = resolve(dist, `.${requested}`);
  if (!file.startsWith(`${dist}${sep}`) && file !== resolve(dist, "index.html")) {
    response.writeHead(403);
    response.end("Proibido");
    return;
  }
  const target = existsSync(file) ? file : resolve(dist, "index.html");
  response.writeHead(200, { "Content-Type": mimeTypes[extname(target)] || "application/octet-stream" });
  response.end(readFileSync(target));
}

async function handleCron(request, response, provider) {
  setSecurityHeaders(response);
  if (request.method !== "GET") {
    response.setHeader("Allow", "GET");
    return json(response, 405, { error: "Método não permitido." });
  }
  if (!cronSecretMatches(request)) return json(response, 401, { error: "Autenticação do Cron inválida." });
  try {
    const processed = provider === "mercadopago"
      ? await mercadoPagoWebhookWorker.runBatch(1)
      : await pagBankReconciliationWorker.runBatch(1);
    const cleanup = await cleanupExpiredAdminData(database, new Date(), 100);
    return json(response, 200, { processed, cleanup });
  } catch (error) {
    console.error(`${provider} cron failed:`, error instanceof Error ? error.name : "UnknownError");
    return json(response, 500, { error: "Não foi possível processar a fila de pagamentos." });
  }
}

return {
  handleRequest,
  handleCron,
  async startWorkers() {
    await Promise.all([
      mercadoPagoWebhookWorker.wake(),
      pagBankReconciliationWorker.wake()
    ]);
  },
  async close() {
    mercadoPagoWebhookWorker.stop();
    pagBankReconciliationWorker.stop();
    await database.end?.();
  }
};
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT || 3001);
  const app = await createApplication({ localWorkers: true });
  const server = createServer((request, response) => void app.handleRequest(request, response));
  server.on("close", () => void app.close());
  server.listen(port, process.env.HOST || (process.env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1"), () => {
    console.log(`API Casa de Natal disponível na porta ${port}`);
    void app.startWorkers().catch((error) => {
      console.error("Payment workers failed:", error instanceof Error ? error.name : "UnknownError");
    });
  });
}
