import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import {
  fetchMercadoPagoPayment,
  getMercadoPagoConfig,
  getMercadoPagoConfigIssue,
  isPixPayment,
  isSupportedPayment,
  MERCADOPAGO_WEBHOOK_PATH,
  verifyMercadoPagoWebhook
} from "./mercadopago.mjs";

const config = {
  accessToken: "TEST-example",
  webhookSecret: "webhook-secret",
  siteOrigin: "https://loja.example.com"
};

test("payment configuration only accepts TEST credentials, a signing secret, and an HTTPS public origin", () => {
  const validEnvironment = {
    MERCADOPAGO_ENVIRONMENT: "test",
    MERCADOPAGO_ACCESS_TOKEN: "TEST-example",
    MERCADOPAGO_WEBHOOK_SECRET: "webhook-secret",
    PUBLIC_BASE_URL: "https://loja.example.com"
  };
  assert.deepEqual(getMercadoPagoConfig(validEnvironment), config);
  assert.equal(getMercadoPagoConfigIssue(validEnvironment), "");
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

test("payment confirmation recognizes Pix and legacy Mercado Pago account balance payments", () => {
  assert.equal(isPixPayment({ payment_method_id: "pix", payment_type_id: "bank_transfer" }), true);
  assert.equal(isSupportedPayment({ payment_method_id: "pix", payment_type_id: "bank_transfer" }), true);
  assert.equal(isSupportedPayment({ payment_method_id: "account_money", payment_type_id: "account_money" }), true);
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

test("the Mercado Pago webhook path is the configured notification endpoint", () => {
  assert.equal(MERCADOPAGO_WEBHOOK_PATH, "/api/webhooks/mercadopago");
});
