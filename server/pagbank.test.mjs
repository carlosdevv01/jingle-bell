import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  createPagBankPixOrder,
  fetchPagBankOrder,
  getPagBankConfig,
  getPagBankConfigIssue,
  PAGBANK_API_ORIGIN,
  PAGBANK_WEBHOOK_PATH,
  preparePagBankPixRequest,
  submitPagBankPixRequest,
  verifyPagBankWebhook
} from "./pagbank.mjs";
import { applyPagBankOrder } from "./pagbank-state.mjs";
import {
  decryptPagBankRequest,
  encryptPagBankRequest,
  getPagBankRequestEncryptionKey
} from "./pagbank-request-crypto.mjs";
import { applyProviderPayment, getOrderPaymentProvider } from "./payment-state.mjs";

const config = {
  accessToken: "sandbox-token-not-real",
  siteOrigin: "https://loja.example.com",
  apiOrigin: PAGBANK_API_ORIGIN
};
const order = {
  id: "CN-12345678-ABCD-4DEF-8123-123456789ABC",
  total: 143.84,
  customer: { name: "Cliente Natal", email: "cliente@example.com", phone: "(11) 99999-9999" },
  address: {
    cep: "01001-000",
    street: "Rua Natal",
    number: "100",
    complement: "",
    district: "Centro",
    city: "São Paulo",
    state: "SP"
  },
  items: [{ id: "arvore-1", name: "Árvore de Natal", quantity: 2, unitPrice: 71.92 }]
};
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);

function createdOrder(overrides = {}) {
  return {
    id: "ORDE_AAAA1111-BBBB-2222-CCCC-333333333333",
    reference_id: order.id,
    charges: [{
      id: "CHAR_AAAA1111-BBBB-2222-CCCC-333333333333",
      status: "WAITING",
      amount: { value: 14384, currency: "BRL" },
      payment_method: { type: "PIX", pix: { expiration_date: "2026-12-03T00:00:00.000Z" } },
      qr_code: { text: "000201-pix-copy-paste" },
      links: [{
        rel: "QRCODE.PNG",
        href: `${PAGBANK_API_ORIGIN}/qrcode/QRCO_AAAA1111-BBBB-2222-CCCC-333333333333/png`
      }]
    }],
    ...overrides
  };
}

function jsonResponse(body) {
  return { ok: true, status: 200, json: async () => body };
}

function pngResponse() {
  return {
    ok: true,
    status: 200,
    headers: { get: (name) => name.toLowerCase() === "content-type" ? "image/png" : null },
    arrayBuffer: async () => Uint8Array.from(png).buffer
  };
}

function pagBankStore(status = "WAITING") {
  return {
    products: [{ id: "arvore-1", stock: 3 }],
    orders: [{
      id: order.id,
      payment: "Pix via PagBank",
      paymentStatus: "pending",
      status: "Aguardando pagamento",
      total: order.total,
      providerPaymentId: "ORDE_AAAA1111-BBBB-2222-CCCC-333333333333",
      paymentPreferenceId: null,
      stockReleased: false,
      items: [{ id: "arvore-1", quantity: 2 }]
    }],
    providerOrder: {
      id: "ORDE_AAAA1111-BBBB-2222-CCCC-333333333333",
      reference_id: order.id,
      charges: [{
        status,
        amount: { value: 14384, currency: "BRL" },
        payment_method: { type: "PIX" }
      }]
    }
  };
}

test("PagBank config only enables Sandbox and never returns token values in errors", () => {
  const env = {
    PAGBANK_ENVIRONMENT: "sandbox",
    PAGBANK_ACCESS_TOKEN: "sandbox-token-not-real",
    PUBLIC_BASE_URL: "https://loja.example.com"
  };
  assert.deepEqual(getPagBankConfig(env), config);
  assert.equal(getPagBankConfigIssue(env), "");
  const issue = getPagBankConfigIssue({
    ...env,
    PAGBANK_ENVIRONMENT: "production",
    PAGBANK_ACCESS_TOKEN: "sensitive-value"
  });
  assert.match(issue, /produção ainda não está habilitado/);
  assert.equal(issue.includes("sensitive-value"), false);
  assert.equal(getPagBankConfig({ ...env, PAGBANK_ACCESS_TOKEN: "" }), null);
});

test("creates a PagBank Pix order with server-side data and retrieves its official QR image", async () => {
  const requests = [];
  const pix = await createPagBankPixOrder(order, "123.456.789-09", config, {
    now: () => Date.parse("2026-12-02T00:00:00.000Z"),
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), options });
      return requests.length === 1 ? jsonResponse(createdOrder()) : pngResponse();
    }
  });

  assert.equal(requests[0].url, `${PAGBANK_API_ORIGIN}/orders`);
  assert.equal(requests[0].options.method, "POST");
  assert.equal(requests[0].options.headers.Authorization, `Bearer ${config.accessToken}`);
  assert.equal(requests[0].options.headers["x-idempotency-key"], order.id);
  const body = JSON.parse(requests[0].options.body);
  assert.equal(body.reference_id, order.id);
  assert.equal(body.customer.tax_id, "12345678909");
  assert.deepEqual(body.customer.phones[0], {
    country: "55", area: "11", number: "999999999", type: "MOBILE"
  });
  assert.equal(body.items[0].unit_amount, 7192);
  assert.equal(body.charges[0].amount.value, 14384);
  assert.equal(body.charges[0].payment_method.type, "PIX");
  assert.deepEqual(body.notification_urls, [`https://loja.example.com${PAGBANK_WEBHOOK_PATH}`]);
  assert.equal(requests[1].url, createdOrder().charges[0].links[0].href);
  assert.equal(requests[1].options.headers.Authorization, `Bearer ${config.accessToken}`);
  assert.deepEqual(pix, {
    id: "ORDE_AAAA1111-BBBB-2222-CCCC-333333333333",
    chargeId: "CHAR_AAAA1111-BBBB-2222-CCCC-333333333333",
    providerStatus: "WAITING",
    qrCode: "000201-pix-copy-paste",
    qrImageUrl: `${PAGBANK_API_ORIGIN}/qrcode/QRCO_AAAA1111-BBBB-2222-CCCC-333333333333/png`,
    qrCodeBase64: png.toString("base64"),
    expirationDate: "2026-12-03T00:00:00.000Z"
  });
  assert.equal("accessToken" in pix, false);
});

test("rejects mismatched PagBank orders and never fetches QR links outside the official API origin", async () => {
  await assert.rejects(createPagBankPixOrder(order, "12345678909", config, {
    fetchImpl: async () => jsonResponse(createdOrder({
      charges: [{
        ...createdOrder().charges[0],
        amount: { value: 100, currency: "BRL" }
      }]
    }))
  }), /não corresponde ao pedido/);

  let fetchCount = 0;
  const pixWithoutTrustedImage = await createPagBankPixOrder(order, "12345678909", config, {
    fetchImpl: async () => {
      fetchCount++;
      return jsonResponse(createdOrder({
        charges: [{
          ...createdOrder().charges[0],
          links: [{ rel: "QRCODE.PNG", href: "https://attacker.example/qrcode/QRCO_TEST/png" }]
        }]
      }));
    }
  });
  assert.equal(pixWithoutTrustedImage.qrImageUrl, null);
  assert.equal(pixWithoutTrustedImage.qrCodeBase64, null);
  assert.equal(fetchCount, 1);

  await assert.rejects(createPagBankPixOrder(order, "1234567890", config, {
    fetchImpl: async () => { throw new Error("must not call the API"); }
  }), /CPF ou CNPJ válido/);
});

test("queries only a validated PagBank order ID using the server-side bearer token", async () => {
  let request;
  const result = await fetchPagBankOrder("ORDE_AAAA1111-BBBB-2222-CCCC-333333333333", config, {
    fetchImpl: async (url, options) => {
      request = { url: String(url), options };
      return jsonResponse({ id: "ORDE_AAAA1111-BBBB-2222-CCCC-333333333333" });
    }
  });
  assert.equal(request.url, `${PAGBANK_API_ORIGIN}/orders/ORDE_AAAA1111-BBBB-2222-CCCC-333333333333`);
  assert.equal(request.options.headers.Authorization, `Bearer ${config.accessToken}`);
  assert.deepEqual(result, { id: "ORDE_AAAA1111-BBBB-2222-CCCC-333333333333" });
  await assert.rejects(fetchPagBankOrder("https://attacker.example", config), /inválido/);
});

test("encrypted request payloads can be retried byte-for-byte without exposing CPF in storage", async () => {
  const encryptionKey = Buffer.alloc(32, 7);
  const expiry = "2026-12-03T00:00:00.000Z";
  const prepared = preparePagBankPixRequest(order, "12345678909", config, expiry);
  const encrypted = encryptPagBankRequest(prepared.body, encryptionKey);
  assert.equal(JSON.stringify(encrypted).includes("12345678909"), false);
  assert.equal(decryptPagBankRequest(encrypted, encryptionKey), prepared.body);
  assert.deepEqual(getPagBankRequestEncryptionKey({
    PAGBANK_REQUEST_ENCRYPTION_KEY: encryptionKey.toString("base64")
  }), encryptionKey);
  assert.equal(getPagBankRequestEncryptionKey({ PAGBANK_REQUEST_ENCRYPTION_KEY: "invalid" }), null);
  assert.throws(() => decryptPagBankRequest(encrypted, Buffer.alloc(32, 8)), /cannot be decrypted/);

  const requests = [];
  let callCount = 0;
  const fetchImpl = async (_url, options) => {
    requests.push({ key: options.headers["x-idempotency-key"], body: options.body });
    callCount++;
    if (callCount === 1) throw new DOMException("timeout", "TimeoutError");
    return jsonResponse(createdOrder());
  };
  await assert.rejects(submitPagBankPixRequest(prepared, order, config, { fetchImpl }), /timeout/);
  const retried = await submitPagBankPixRequest(prepared, order, config, { fetchImpl });
  assert.equal(retried.id, createdOrder().id);
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(requests[0].key, order.id);
  assert.equal(requests[0].body, prepared.body);
});

test("validates PagBank webhook authenticity against exact raw bytes", () => {
  const rawBody = Buffer.from('{"id":"ORDE_123","charges":[]}');
  const signature = createHash("sha256").update(config.accessToken).update("-").update(rawBody).digest("hex");
  assert.equal(verifyPagBankWebhook({ authenticityToken: signature, rawBody, accessToken: config.accessToken }), true);
  assert.equal(verifyPagBankWebhook({ authenticityToken: signature, rawBody: Buffer.concat([rawBody, Buffer.from(" ")]), accessToken: config.accessToken }), false);
  assert.equal(verifyPagBankWebhook({ authenticityToken: "invalid", rawBody, accessToken: config.accessToken }), false);
});

test("PagBank provider statuses remain distinct and unknown states never release inventory", () => {
  const statuses = [
    ["WAITING", "pending"],
    ["AUTHORIZED", "authorized"],
    ["IN_ANALYSIS", "in_process"],
    ["IN_DISPUTE", "in_mediation"],
    ["DECLINED", "rejected"],
    ["CANCELED", "cancelled"],
    ["CANCELLED", "cancelled"],
    ["EXPIRED", "expired"]
  ];
  for (const [providerStatus, expectedStatus] of statuses) {
    const store = pagBankStore();
    const providerOrder = {
      ...store.providerOrder,
      charges: [{ ...store.providerOrder.charges[0], status: providerStatus }]
    };
    const result = applyPagBankOrder(store, providerOrder, () => {});
    assert.equal(result.paymentStatus, expectedStatus, providerStatus);
    assert.equal(store.orders[0].stockReleased, ["rejected", "cancelled", "expired"].includes(expectedStatus));
  }

  const unknownStore = pagBankStore();
  const unknownResult = applyPagBankOrder(unknownStore, {
    ...unknownStore.providerOrder,
    charges: [{ ...unknownStore.providerOrder.charges[0], status: "NEW_PROVIDER_STATE" }]
  }, () => {});
  assert.equal(unknownResult.paymentStatus, "pending");
  assert.equal(unknownResult.providerStatus, "NEW_PROVIDER_STATE");
  assert.equal(unknownStore.products[0].stock, 3);

  const paidStore = pagBankStore();
  paidStore.orders[0].paymentStatus = "approved";
  const refunded = applyPagBankOrder(paidStore, {
    ...paidStore.providerOrder,
    charges: [{ ...paidStore.providerOrder.charges[0], status: "REFUNDED" }]
  }, () => {});
  assert.equal(refunded.paymentStatus, "refunded");
  assert.equal(paidStore.products[0].stock, 3);
});

test("expired stock is released only after an API-confirmed terminal status", () => {
  const waitingStore = pagBankStore();
  const waiting = applyPagBankOrder(waitingStore, {
    ...waitingStore.providerOrder,
    charges: [{ ...waitingStore.providerOrder.charges[0], status: "WAITING" }]
  }, () => {});
  assert.equal(waiting.paymentStatus, "pending");
  assert.equal(waitingStore.products[0].stock, 3);
  assert.equal(waitingStore.orders[0].stockReleased, false);

  const expiredStore = pagBankStore();
  const expired = applyPagBankOrder(expiredStore, {
    ...expiredStore.providerOrder,
    charges: [{ ...expiredStore.providerOrder.charges[0], status: "EXPIRED" }]
  }, () => {});
  assert.equal(expired.paymentStatus, "expired");
  assert.equal(expiredStore.products[0].stock, 5);
  assert.equal(expiredStore.orders[0].stockReleased, true);
});

test("checkout advances a waiting PagBank order only after an API-confirmed PAID response", async () => {
  const store = pagBankStore();
  let persisted = 0;
  const persist = () => { persisted++; };
  const paidOrder = {
    ...store.providerOrder,
    charges: [{ ...store.providerOrder.charges[0], status: "PAID" }]
  };
  const fetchedOrder = await fetchPagBankOrder(store.providerOrder.id, config, {
    fetchImpl: async (url, options) => {
      assert.equal(url, `${PAGBANK_API_ORIGIN}/orders/${store.providerOrder.id}`);
      assert.equal(options.method, undefined);
      return jsonResponse(paidOrder);
    }
  });
  const result = applyPagBankOrder(store, fetchedOrder, persist);
  assert.equal(result.paymentStatus, "approved");
  assert.equal(store.orders[0].status, "Em separação");
  assert.equal(persisted, 1);
  assert.equal(applyPagBankOrder(store, fetchedOrder, persist).paymentStatus, "approved");
  assert.equal(persisted, 1);
  assert.equal(store.products[0].stock, 3);

  const invalidStore = pagBankStore();
  assert.equal(applyPagBankOrder(invalidStore, {
    ...paidOrder,
    charges: [{ ...paidOrder.charges[0], amount: { value: 100, currency: "BRL" } }]
  }, persist), null);
});

test("PagBank approval preserves fulfillment progress and does not repair previously approved orders", () => {
  const paidStatuses = ["Em separação", "Enviado", "Entregue"];
  for (const status of paidStatuses) {
    const store = pagBankStore();
    store.orders[0].status = status;
    const result = applyPagBankOrder(store, {
      ...store.providerOrder,
      charges: [{ ...store.providerOrder.charges[0], status: "PAID" }]
    }, () => {});

    assert.equal(result.paymentStatus, "approved");
    assert.equal(store.orders[0].status, status);
    assert.equal(store.orders[0].stockReleased, false);
    assert.equal(store.products[0].stock, 3);
  }

  const previouslyApproved = pagBankStore();
  previouslyApproved.orders[0].paymentStatus = "approved";
  applyPagBankOrder(previouslyApproved, {
    ...previouslyApproved.providerOrder,
    charges: [{ ...previouslyApproved.providerOrder.charges[0], status: "PAID" }]
  }, () => {});
  assert.equal(previouslyApproved.orders[0].status, "Aguardando pagamento");
});

test("PagBank cancellations restore reserved stock once and Mercado Pago cannot update PagBank orders", () => {
  const store = pagBankStore();
  let persisted = 0;
  const canceledOrder = {
    ...store.providerOrder,
    charges: [{ ...store.providerOrder.charges[0], status: "CANCELED" }]
  };
  assert.equal(applyPagBankOrder(store, canceledOrder, () => { persisted++; }).paymentStatus, "cancelled");
  assert.equal(store.products[0].stock, 5);
  assert.equal(applyPagBankOrder(store, canceledOrder, () => { persisted++; }).paymentStatus, "cancelled");
  assert.equal(store.products[0].stock, 5);
  assert.equal(persisted, 1);

  const pagBankOrder = { ...store.orders[0], payment: "Pix via PagBank" };
  assert.equal(getOrderPaymentProvider(pagBankOrder), "pagbank");
  assert.equal(applyProviderPayment({ orders: [pagBankOrder], products: [] }, "123", {
    id: "123",
    external_reference: pagBankOrder.id,
    payment_method_id: "pix",
    payment_type_id: "bank_transfer",
    currency_id: "BRL",
    transaction_amount: order.total,
    status: "approved"
  }, () => {}), null);
  assert.equal(getOrderPaymentProvider({ payment: "Pix" }), "legacy");
});
