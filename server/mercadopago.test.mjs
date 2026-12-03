import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import {
  createMercadoPagoPixPayment,
  fetchMercadoPagoPayment,
  getMercadoPagoConfig,
  getMercadoPagoConfigIssue,
  getMercadoPagoPixDetails,
  isPixPayment,
  isSupportedPayment,
  MERCADOPAGO_WEBHOOK_PATH,
  prepareMercadoPagoPixRequest,
  searchMercadoPagoPaymentsByReference,
  verifyMercadoPagoWebhook
} from "./mercadopago.mjs";

const config = {
  accessToken: "TEST-example",
  webhookSecret: "webhook-secret",
  siteOrigin: "https://loja.example.com"
};

test("payment configuration accepts TEST locally and APP_USR Production credentials", () => {
  const validEnvironment = {
    MERCADOPAGO_ENVIRONMENT: "test",
    MERCADOPAGO_ACCESS_TOKEN: "TEST-example",
    MERCADOPAGO_WEBHOOK_SECRET: "webhook-secret",
    PUBLIC_BASE_URL: "https://loja.example.com"
  };
  assert.deepEqual(getMercadoPagoConfig(validEnvironment), config);
  assert.equal(getMercadoPagoConfigIssue(validEnvironment), "");
  const productionEnvironment = {
    VERCEL_ENV: "production",
    MERCADOPAGO_ENVIRONMENT: "production",
    MERCADOPAGO_ACCESS_TOKEN: "APP_USR-production-token",
    MERCADOPAGO_WEBHOOK_SECRET: "webhook-secret",
    PUBLIC_BASE_URL: "https://loja.example.com"
  };
  assert.deepEqual(getMercadoPagoConfig(productionEnvironment), {
    accessToken: "APP_USR-production-token",
    webhookSecret: "webhook-secret",
    siteOrigin: "https://loja.example.com"
  });
  const invalidTokenMessage = getMercadoPagoConfigIssue({
    ...validEnvironment,
    MERCADOPAGO_ACCESS_TOKEN: "INVALID-sensitive"
  });
  assert.match(invalidTokenMessage, /precisa ser um token TEST-/);
  assert.equal(invalidTokenMessage.includes("INVALID-sensitive"), false);
  assert.equal(getMercadoPagoConfig({
    ...validEnvironment,
    MERCADOPAGO_ACCESS_TOKEN: "APP_USR-production-token"
  }), null);
  assert.equal(getMercadoPagoConfig({
    ...validEnvironment,
    MERCADOPAGO_ENVIRONMENT: "production",
    MERCADOPAGO_ACCESS_TOKEN: "TEST-example"
  }), null);
  assert.match(getMercadoPagoConfigIssue({
    ...validEnvironment,
    MERCADOPAGO_WEBHOOK_SECRET: ""
  }), /MERCADOPAGO_WEBHOOK_SECRET/);
  assert.match(getMercadoPagoConfigIssue({
    ...validEnvironment,
    PUBLIC_BASE_URL: "http://localhost:3001"
  }), /PUBLIC_BASE_URL/);
});

test("payment confirmation accepts PIX only", () => {
  assert.equal(isPixPayment({ payment_method_id: "pix", payment_type_id: "bank_transfer" }), true);
  assert.equal(isSupportedPayment({ payment_method_id: "pix", payment_type_id: "bank_transfer" }), true);
  assert.equal(isSupportedPayment({ payment_method_id: "account_money", payment_type_id: "account_money" }), false);
  assert.equal(isSupportedPayment({ payment_method_id: "visa", payment_type_id: "credit_card" }), false);
  assert.equal(isPixPayment({ payment_method_id: "pix", payment_type_id: "credit_card" }), false);
});

test("webhook signature matches the Mercado Pago manifest and rejects tampering", () => {
  const requestId = "request-123";
  const dataId = "987654321";
  const timestamp = "1704908010";
  const manifest = `id:${dataId};request-id:${requestId};ts:${timestamp};`;
  const signature = createHmac("sha256", config.webhookSecret).update(manifest).digest("hex");
  const headers = { signature: `ts=${timestamp},v1=${signature}`, requestId, dataId, secret: config.webhookSecret };

  assert.equal(verifyMercadoPagoWebhook(headers), true);
  assert.equal(verifyMercadoPagoWebhook({ ...headers, dataId: "987654322" }), false);
  assert.equal(verifyMercadoPagoWebhook({ ...headers, signature: "invalid" }), false);
});

test("payment lookup uses the authenticated Mercado Pago SDK client", async () => {
  let request;
  const payment = await fetchMercadoPagoPayment("987654321", config.accessToken, {
    client: {
      get: async (data) => {
        request = data;
        return { id: 987654321, status: "approved" };
      }
    }
  });

  assert.deepEqual(request, { id: "987654321" });
  assert.equal(payment.status, "approved");
});

test("payment recovery searches by the exact external order reference", async () => {
  let request;
  const result = await searchMercadoPagoPaymentsByReference("CN-12345678", config.accessToken, {
    client: {
      search: async (data) => {
        request = data;
        return { results: [{ id: 987654321, external_reference: "CN-12345678" }] };
      }
    }
  });
  assert.deepEqual(request.options, {
    external_reference: "CN-12345678",
    sort: "date_created",
    criteria: "desc",
    limit: 100
  });
  assert.equal(result.results[0].id, 987654321);
  await assert.rejects(
    searchMercadoPagoPaymentsByReference("another-order", config.accessToken, { client: { search() {} } }),
    /referência externa/
  );
});

test("the Mercado Pago webhook path is the configured notification endpoint", () => {
  assert.equal(MERCADOPAGO_WEBHOOK_PATH, "/api/webhooks/mercadopago");
});

test("Mercado Pago PIX request contains the official PIX fields and external reference", () => {
  const order = {
    id: "CN-12345678",
    total: 99.9,
    customer: { name: "Maria Silva", email: "maria@example.com" },
    address: { cep: "01234567", street: "Rua das Flores", number: "10", district: "Centro", city: "Natal", state: "RN" },
    items: [{ id: "produto-1", name: "Bola", quantity: 2, unitPrice: 49.95 }]
  };
  const request = prepareMercadoPagoPixRequest(order, "52998224725", config, "2026-12-04T00:00:00.000Z");
  assert.equal(request.body.transaction_amount, 99.9);
  assert.equal(request.body.external_reference, order.id);
  assert.equal(request.body.payment_method_id, "pix");
  assert.equal(request.body.payer.identification.number, "52998224725");
  assert.equal(request.body.notification_url, "https://loja.example.com/api/webhooks/mercadopago");
  assert.throws(() => prepareMercadoPagoPixRequest({ ...order, total: 0 }, "52998224725", config), /valor do pagamento/);
});

test("Mercado Pago PIX creation uses the SDK and idempotency key", async () => {
  let createRequest;
  const payment = await createMercadoPagoPixPayment({
    idempotencyKey: "CN-12345678",
    body: { transaction_amount: 10, external_reference: "CN-12345678", payment_method_id: "pix" }
  }, "TEST-example", {
    client: {
      create: async (data) => {
        createRequest = data;
        return { id: 987654321 };
      }
    }
  });
  assert.equal(createRequest.requestOptions.idempotencyKey, "CN-12345678");
  assert.equal(payment.id, 987654321);
});

test("Mercado Pago PIX response is validated before it is stored", () => {
  const order = { id: "CN-12345678", total: 99.9 };
  const details = getMercadoPagoPixDetails({
    id: 987654321,
    external_reference: order.id,
    currency_id: "BRL",
    transaction_amount: 99.9,
    payment_method_id: "pix",
    payment_type_id: "bank_transfer",
    status: "pending",
    date_of_expiration: "2026-12-04T00:00:00.000Z",
    point_of_interaction: { transaction_data: { qr_code: "pix-copy-paste", qr_code_base64: "base64-image" } }
  }, order);
  assert.deepEqual(details, {
    id: "987654321",
    providerStatus: "pending",
    qrCode: "pix-copy-paste",
    qrCodeBase64: "base64-image",
    expiresAt: "2026-12-04T00:00:00.000Z"
  });
  assert.throws(() => getMercadoPagoPixDetails({
    id: 987654321,
    external_reference: order.id,
    currency_id: "BRL",
    transaction_amount: 99.9,
    payment_method_id: "pix",
    payment_type_id: "bank_transfer",
    status: "new_unknown_state",
    point_of_interaction: { transaction_data: { qr_code: "copy", qr_code_base64: "image" } }
  }, order), /estado de pagamento desconhecido/);
});
