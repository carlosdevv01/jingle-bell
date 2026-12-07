import { createServer } from "node:http";
import { createHash, createHmac, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { promisify } from "node:util";
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { put as putBlob } from "@vercel/blob";
import {
  createMercadoPagoPixPayment,
  fetchMercadoPagoPayment,
  getMercadoPagoConfig,
  getMercadoPagoConfigIssue,
  getMercadoPagoPixDetails,
  MERCADOPAGO_WEBHOOK_PATH,
  prepareMercadoPagoPixRequest,
  searchMercadoPagoPaymentsByReference
} from "./mercadopago.mjs";
import { recoverMercadoPagoOrders, runMercadoPagoPaymentAttempt } from "./payment-recovery.mjs";
import { isValidTaxId } from "./tax-id.mjs";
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
  assertRuntimeDatabase,
  clearAdminLoginAttempts,
  cleanupExpiredAdminData,
  cleanupExpiredPublicApiRateLimits,
  consumePublicApiRateLimit,
  createAdmin,
  createAdminSession,
  deleteInactiveProduct,
  deleteAdminSession,
  ensureMercadoPagoPaymentExpiration,
  expireUnlinkedMercadoPagoOrder,
  getAdminLoginAttempt,
  getAdmin,
  getAdminData,
  getOrder,
  getProducts,
  listMercadoPagoOrdersForRecovery,
  markMercadoPagoPaymentAttemptIndeterminate,
  prepareMercadoPagoPaymentAttempt,
  refreshAdminSession,
  reserveAdminLoginAttempt,
  reserveCheckout,
  scheduleMercadoPagoRecovery,
  saveMercadoPagoPayment,
  updateOrderStatus,
  archiveProduct,
  upsertProduct
} from "./postgres-store.mjs";

const scrypt = promisify(scryptCallback);

const storefrontCategories = [
  "Relógios", "Eletrônicos", "Acessórios", "Perfumes e Beleza", "Moda", "Casa e Utilidades"
];
const legacyProductCategories = [
  "Árvores de Natal", "Bolas e enfeites", "Pisca-piscas", "Guirlandas",
  "Papai Noel", "Presépios", "Decoração de mesa", "Presentes e lembrancinhas"
];
const productCategories = new Set([...storefrontCategories, ...legacyProductCategories]);
const seasonalProductPattern = /natal|guirlanda|pisca[\s-]*pisca/i;
const demoProductBadge = "DEMONSTRAÇÃO";

function isPublicStoreProduct(product) {
  const searchableContent = [
    product.name, product.category, product.description, product.image,
    ...(Array.isArray(product.images) ? product.images : [])
  ].join(" ");
  return (Number(product.stock) > 0 || product.badge === demoProductBadge) &&
    !legacyProductCategories.includes(product.category) &&
    !seasonalProductPattern.test(searchableContent);
}

export async function createApplication({
  pool: suppliedPool,
  assertDatabase = true,
  localWorkers = false,
  uploadProductImage: suppliedImageUploader
} = {}) {
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pendingOrderCheckouts = new Map();
const sessionDuration = 8 * 60 * 60 * 1000;
const database = suppliedPool || createPostgresPool();
const imageUploader = suppliedImageUploader || putBlob;
const productImageBlobStoreId = process.env.CASA_PRODUCT_BLOB_STORE_ID || process.env.BLOB_STORE_ID;
const productImageBlobReadWriteToken = process.env.CASA_PRODUCT_BLOB_READ_WRITE_TOKEN;
const productImageBlobUsesOidc = Boolean(process.env.VERCEL_OIDC_TOKEN && productImageBlobStoreId);
const imageStorageConfigured = Boolean(suppliedImageUploader) || Boolean(
  productImageBlobUsesOidc ||
  productImageBlobReadWriteToken ||
  process.env.BLOB_READ_WRITE_TOKEN
);
if (assertDatabase) await assertRuntimeDatabase(database);
const dummySalt = randomBytes(16);
const maximumProductImageSize = 4 * 1024 * 1024;
const productImageTypes = {
  "image/jpeg": { extension: "jpg", matches: (image) => image.length >= 3 && image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff },
  "image/png": { extension: "png", matches: (image) => image.length >= 8 && image.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  "image/webp": { extension: "webp", matches: (image) => image.length >= 12 && image.toString("ascii", 0, 4) === "RIFF" && image.toString("ascii", 8, 12) === "WEBP" }
};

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
  response.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' https: data: blob:; connect-src 'self' https://viacep.com.br"
  );
  if (process.env.NODE_ENV === "production" || process.env.VERCEL === "1") {
    response.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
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

async function applyPublicRateLimit(request, response, route, maximum, windowMs) {
  const secret = String(process.env.CRON_SECRET || process.env.MERCADOPAGO_WEBHOOK_SECRET || "");
  if (!secret && (process.env.VERCEL_ENV === "production" || process.env.NODE_ENV === "production")) {
    json(response, 503, { error: "O limitador de solicitações não está configurado." });
    return true;
  }
  const bucketKey = createHmac("sha256", secret || "local-development-rate-limit")
    .update(`${route}\n${clientIp(request)}`)
    .digest("hex");
  const decision = await consumePublicApiRateLimit(
    database,
    bucketKey,
    Date.now(),
    windowMs,
    maximum
  );
  if (decision.allowed) return false;
  response.setHeader("Retry-After", String(decision.retryAfterSeconds));
  json(response, 429, { error: "Muitas solicitações. Aguarde e tente novamente." });
  return true;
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

async function productImageBuffer(request) {
  const declaredLength = Number(request.headers["content-length"]);
  if (Number.isFinite(declaredLength) && declaredLength > maximumProductImageSize) {
    throw new RequestError(413, "Cada fotografia pode ter no máximo 4 MB.");
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += bytes.length;
    if (length > maximumProductImageSize) {
      throw new RequestError(413, "Cada fotografia pode ter no máximo 4 MB.");
    }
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
    .filter(Boolean))].slice(0, 13);
  return {
    id: String(product.id || ""),
    name: String(product.name || "").trim().slice(0, 100),
    category: productCategories.has(product.category) ? product.category : "",
    description: String(product.description || "").trim().slice(0, 500),
    price: Number(product.price),
    compareAt: product.compareAt == null || product.compareAt === "" ? null : Number(product.compareAt),
    stock: Number(product.stock),
    image: images[0] || String(product.image || "").trim().slice(0, 1000),
    images,
    active: product.active === undefined ? true : product.active === true,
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
    product.images.every(validImage) && product.image === product.images[0] &&
    typeof product.active === "boolean";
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
async function handleApi(request, response, url) {
  const route = url.pathname;
  const method = request.method;

  if (method === "POST" && route === "/api/orders" &&
      await applyPublicRateLimit(request, response, "checkout", 8, 15 * 60 * 1000)) return;
  if (method === "GET" && route.startsWith("/api/orders/") && route.endsWith("/payment") &&
      await applyPublicRateLimit(request, response, "payment-status", 30, 60 * 1000)) return;
  if (method === "GET" && route === "/api/payments/return" &&
      await applyPublicRateLimit(request, response, "payment-return", 30, 60 * 1000)) return;
  if (method === "POST" && route === "/api/coupons/validate" &&
      await applyPublicRateLimit(request, response, "coupon", 30, 60 * 1000)) return;
  if (method === "POST" && route === "/api/shipping/quote" &&
      await applyPublicRateLimit(request, response, "shipping", 30, 60 * 1000)) return;

  if (method === "GET" && route === "/api/cron/mercadopago") {
    return handleCron(request, response, "mercadopago");
  }
  if (method === "GET" && route === "/api/store") {
    return json(response, 200, {
      products: (await getProducts(database, { activeOnly: true })).filter(isPublicStoreProduct),
      categories: storefrontCategories,
      paymentConfigured: Boolean(getMercadoPagoConfig()),
      paymentConfigurationMessage: getMercadoPagoConfigIssue(),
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

    if (provider === "pagbank") {
      return json(response, 200, {
        orderId: order.id,
        paymentStatus: order.paymentStatus,
        total: order.total,
        provider
      });
    }

    if (!["approved", "rejected", "cancelled", "expired", "refunded", "charged_back"].includes(order.paymentStatus)) {
      if (!order.providerPaymentId) {
        return json(response, 409, { error: "Este pedido não possui uma cobrança Pix direta para consultar." });
      }
      if (order.paymentPreferenceId) {
        return json(response, 409, { error: "Este pedido antigo não possui uma cobrança Pix direta para consultar." });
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
    if (!order || getOrderPaymentProvider(order) !== "mercadopago") {
      return json(response, 409, { error: "Este retorno não pertence a um pedido Mercado Pago." });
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
    if (
      (method === "POST" && ["/api/admin/products", "/api/admin/product-images"].includes(route) ||
       method === "DELETE" && route.startsWith("/api/admin/products/")) &&
      !requireSameOrigin(request)
    ) {
      return json(response, 403, { error: "A origem da solicitação administrativa é inválida." });
    }
    if (method === "GET" && route === "/api/admin/data") {
      const data = await getAdminData(database);
      const orders = data.orders.map(({ paymentQrCode: _qrCode, paymentQrCodeBase64: _qrCodeBase64, paymentExpiresAt: _expiresAt, ...order }) => order);
      return json(response, 200, { ...data, orders });
    }
    if (method === "POST" && route === "/api/admin/product-images") {
      if (!imageStorageConfigured) {
        return json(response, 503, { error: "O armazenamento de fotografias não está configurado no servidor." });
      }
      const contentType = String(request.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
      const imageType = productImageTypes[contentType];
      if (!imageType) {
        return json(response, 415, { error: "Formato inválido. Envie JPG, JPEG, PNG ou WEBP." });
      }
      const image = await productImageBuffer(request);
      if (!image.length) return json(response, 400, { error: "Selecione uma fotografia válida." });
      if (!imageType.matches(image)) {
        return json(response, 415, { error: "O conteúdo do arquivo não corresponde a uma imagem JPG, PNG ou WEBP válida." });
      }
      const pathname = `product-images/${randomBytes(16).toString("hex")}.${imageType.extension}`;
      const uploaded = await imageUploader(pathname, new Blob([image], { type: contentType }), {
        access: "public",
        contentType,
        addRandomSuffix: false,
        ...(productImageBlobUsesOidc
          ? { storeId: productImageBlobStoreId }
          : productImageBlobReadWriteToken
            ? { token: productImageBlobReadWriteToken }
            : {})
      });
      let imageUrl;
      try {
        imageUrl = new URL(uploaded.url);
      } catch {
        throw new RequestError(502, "O armazenamento não retornou uma URL válida para a fotografia.");
      }
      if (imageUrl.protocol !== "https:") {
        throw new RequestError(502, "O armazenamento não retornou uma URL segura para a fotografia.");
      }
      return json(response, 201, { url: imageUrl.href });
    }
    if (method === "POST" && route === "/api/admin/products") {
      const body = await bodyJson(request);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(response, 400, { error: "Os dados do produto são inválidos." });
      }
      const product = safeProduct(body);
      if (!validProduct(product)) return json(response, 400, { error: "Confira nome, categoria, preço, estoque e foto do produto." });
      if (!product.id) product.id = `produto-${randomBytes(6).toString("hex")}`;
      return json(response, 200, { product: await upsertProduct(database, product) });
    }
    if (method === "DELETE" && route.startsWith("/api/admin/products/")) {
      const id = decodeURIComponent(route.slice("/api/admin/products/".length));
      if (!id || id.includes("/")) return json(response, 400, { error: "Identificador do produto inválido." });
      const archived = await archiveProduct(database, id);
      if (archived) return json(response, 200, { product: archived, action: "archived" });
      const deleted = await deleteInactiveProduct(database, id);
      if (!deleted) return json(response, 404, { error: "Produto não encontrado." });
      return json(response, 200, { product: deleted, action: "deleted" });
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
        { id: "standard", name: "Entrega padrão", price: 0, days: "Prazo estimado conforme a região" }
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
    if (!isValidTaxId(taxId)) {
      return json(response, 400, { error: "Informe um CPF ou CNPJ válido para gerar o Pix Mercado Pago." });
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
      if (product.badge === demoProductBadge) {
        return json(response, 400, { error: "Produtos de demonstração não podem ser comprados." });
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
    const paymentConfig = getMercadoPagoConfig();
    if (!paymentConfig) return json(response, 503, { error: getMercadoPagoConfigIssue() });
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
      payment: "Pix via Mercado Pago",
      paymentProvider: "mercadopago",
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
    const pendingMercadoPagoCheckout = pendingOrderCheckouts.get(order.id);
    if (pendingMercadoPagoCheckout) {
      const result = await pendingMercadoPagoCheckout.promise;
      return json(response, result.status, result.body);
    }
    const mercadoPagoCheckout = (async () => {
      let reservation;
      try {
        reservation = await reserveCheckout(database, order);
      } catch (error) {
        console.error("Mercado Pago checkout reservation failed:", error instanceof Error ? error.name : "UnknownError");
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
      if (!reservation.needsPayment && reservedOrder.providerPaymentId && reservedOrder.paymentQrCode &&
          (!reservedOrder.paymentExpiresAt || Date.parse(reservedOrder.paymentExpiresAt) > Date.now())) {
        return {
          status: 200,
          body: {
            order: {
              id: reservedOrder.id, status: reservedOrder.status, subtotal: reservedOrder.subtotal,
              discount: reservedOrder.discount, shipping: reservedOrder.shipping, total: reservedOrder.total,
              couponCode: reservedOrder.couponCode, paymentStatus: reservedOrder.paymentStatus, provider: "mercadopago"
            },
            pix: {
              qrCode: reservedOrder.paymentQrCode,
              qrCodeBase64: reservedOrder.paymentQrCodeBase64,
              expiresAt: reservedOrder.paymentExpiresAt
            }
          }
        };
      }
      let stableExpiration;
      try {
        stableExpiration = await ensureMercadoPagoPaymentExpiration(
          database,
          reservedOrder.id,
          reservedOrder.paymentExpiresAt || expirationDate
        );
      } catch (error) {
        console.error("Mercado Pago payment expiration persistence failed:", error instanceof Error ? error.name : "UnknownError");
        return { status: 500, body: { error: "Não foi possível preparar a tentativa de pagamento. Tente novamente." } };
      }
      if (!stableExpiration) {
        return { status: 409, body: { error: "Não foi possível recuperar a tentativa de pagamento deste pedido." } };
      }
      const requestOrder = { ...reservedOrder, paymentExpiresAt: stableExpiration };
      let mercadoPagoRequest;
      try {
        mercadoPagoRequest = prepareMercadoPagoPixRequest(requestOrder, taxId, paymentConfig, stableExpiration);
      } catch (error) {
        console.error("Mercado Pago PIX request validation failed:", error instanceof Error ? error.name : "UnknownError");
        return { status: 400, body: { error: "Não foi possível preparar os dados do Pix." } };
      }
      const fingerprint = createHmac("sha256", paymentConfig.webhookSecret)
        .update(JSON.stringify(mercadoPagoRequest.body))
        .digest("hex");
      let paymentAttempt;
      try {
        paymentAttempt = await prepareMercadoPagoPaymentAttempt(
          database,
          reservedOrder.id,
          fingerprint,
          stableExpiration
        );
      } catch (error) {
        console.error("Mercado Pago payment attempt persistence failed:", error instanceof Error ? error.name : "UnknownError");
        return { status: 500, body: { error: "Não foi possível registrar a tentativa de pagamento. Tente novamente." } };
      }
      if (paymentAttempt.kind === "conflict") {
        return { status: 409, body: { error: "Esta tentativa já foi usada com dados diferentes. Inicie um novo checkout." } };
      }
      if (paymentAttempt.kind === "not_found") {
        return { status: 404, body: { error: "Pedido não encontrado para preparar o pagamento." } };
      }
      let paymentResult;
      try {
        paymentResult = await runMercadoPagoPaymentAttempt({
          order: requestOrder,
          request: mercadoPagoRequest,
          searchByReference: (reference) => searchMercadoPagoPaymentsByReference(
            reference,
            paymentConfig.accessToken,
            { timeout: 5000 }
          ),
          fetchPayment: (paymentId) => fetchMercadoPagoPayment(
            paymentId,
            paymentConfig.accessToken,
            { timeout: 5000 }
          ),
          createPayment: (request) => createMercadoPagoPixPayment(request, paymentConfig.accessToken),
          validatePayment: (providerPayment, paymentOrder) =>
            getMercadoPagoPixDetails(providerPayment, paymentOrder, stableExpiration),
          savePayment: (details) => saveMercadoPagoPayment(database, reservedOrder.id, details)
        });
      } catch (error) {
        try {
          await markMercadoPagoPaymentAttemptIndeterminate(database, reservedOrder.id);
        } catch (markError) {
          console.error("Mercado Pago attempt state update failed:", markError instanceof Error ? markError.name : "UnknownError");
        }
        console.error("Mercado Pago PIX creation or recovery failed:", error instanceof Error ? error.name : "UnknownError");
        return { status: 502, body: { error: "Não foi possível confirmar a cobrança Pix. Tente novamente." } };
      }
      const pixDetails = paymentResult.details;
      const providerPayment = paymentResult.providerPayment;
      const applied = await applyMercadoPagoPayment(database, pixDetails.id, providerPayment);
      if (!applied) {
        return { status: 409, body: { error: "Os dados da cobrança Mercado Pago não correspondem ao pedido." } };
      }
      const updatedOrder = await getOrder(database, reservedOrder.id);
      if (!updatedOrder) return { status: 404, body: { error: "Pedido não encontrado após criar o Pix." } };
      return {
        status: paymentResult.recovered ? 200 : 201,
        body: {
          order: {
            id: updatedOrder.id, status: updatedOrder.status, subtotal: updatedOrder.subtotal,
            discount: updatedOrder.discount, shipping: updatedOrder.shipping, total: updatedOrder.total,
            couponCode: updatedOrder.couponCode, paymentStatus: updatedOrder.paymentStatus, provider: "mercadopago"
          },
          pix: {
            qrCode: pixDetails.qrCode,
            qrCodeBase64: pixDetails.qrCodeBase64,
            expiresAt: pixDetails.expiresAt
          }
        }
      };
    })();
    const mercadoPagoCheckoutEntry = { promise: mercadoPagoCheckout };
    pendingOrderCheckouts.set(order.id, mercadoPagoCheckoutEntry);
    try {
      const result = await mercadoPagoCheckout;
      return json(response, result.status, result.body);
    } finally {
      if (pendingOrderCheckouts.get(order.id) === mercadoPagoCheckoutEntry) pendingOrderCheckouts.delete(order.id);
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
    const config = getMercadoPagoConfig();
    if (!config) throw new Error("Mercado Pago recovery is not configured.");
    const dueOrders = await listMercadoPagoOrdersForRecovery(database, new Date(), 3);
    const recovery = await recoverMercadoPagoOrders({
      orders: dueOrders,
      searchByReference: (reference) => searchMercadoPagoPaymentsByReference(
        reference,
        config.accessToken,
        { timeout: 5000 }
      ),
      fetchPayment: (paymentId) => fetchMercadoPagoPayment(
        paymentId,
        config.accessToken,
        { timeout: 5000 }
      ),
      savePayment: (orderId, payment) => saveMercadoPagoPayment(database, orderId, payment),
      applyPayment: (paymentId, payment) => applyMercadoPagoPayment(database, paymentId, payment),
      expireUnlinked: (orderId, now, graceMs) =>
        expireUnlinkedMercadoPagoOrder(database, orderId, now, graceMs),
      scheduleRetry: (orderId, nextAttemptAt) =>
        scheduleMercadoPagoRecovery(database, orderId, nextAttemptAt)
    });
    const processed = await mercadoPagoWebhookWorker.runBatch(3);
    const cleanup = await cleanupExpiredAdminData(database, new Date(), 100);
    const rateLimitRowsDeleted = await cleanupExpiredPublicApiRateLimits(database, new Date(), 1000);
    return json(response, 200, { processed, recovery, cleanup, rateLimitRowsDeleted });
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
    ]);
  },
  async close() {
    mercadoPagoWebhookWorker.stop();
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
    console.log(`API COMPRA CERTA disponível na porta ${port}`);
    void app.startWorkers().catch((error) => {
      console.error("Payment workers failed:", error instanceof Error ? error.name : "UnknownError");
    });
  });
}
