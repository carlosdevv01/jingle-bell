import assert from "node:assert/strict";
import test from "node:test";
import {
  applyMercadoPagoPayment,
  persistPagBankRequest,
  recordPagBankWebhook,
  reserveCheckout,
  updateOrderStatus
} from "./postgres-store.mjs";
import { encryptPagBankRequest } from "./pagbank-request-crypto.mjs";

function scriptedPool(handler) {
  const statements = [];
  const client = {
    async query(sql, values = []) {
      const statement = String(sql).replace(/\s+/g, " ").trim();
      statements.push({ statement, values });
      return handler(statement, values);
    },
    release() {}
  };
  return {
    statements,
    async connect() {
      return client;
    }
  };
}

function checkoutOrder(overrides = {}) {
  return {
    id: "CN-12345678-1234-4234-8234-123456789012",
    createdAt: "2026-12-02T18:00:00.000Z",
    status: "Aguardando pagamento",
    customer: { name: "Cliente", email: "cliente@example.com", phone: "" },
    address: { cep: "01001000" },
    items: [{ id: "produto-1", name: "Enfeite", quantity: 2, unitPrice: 10 }],
    subtotal: 20,
    shipping: 0,
    discount: 0,
    couponCode: null,
    total: 20,
    payment: "Pix via PagBank",
    paymentPendingConfiguration: false,
    paymentStatus: "pending",
    paymentPreferenceId: null,
    providerPaymentId: null,
    paymentQrCode: null,
    paymentQrCodeBase64: null,
    paymentExpiresAt: null,
    stockReleased: false,
    trackingCode: null,
    privacyAcknowledged: true,
    ...overrides
  };
}

function emptyOrderLookup(statement) {
  return statement.startsWith("SELECT id, created_at") && statement.includes("FROM orders WHERE id = $1");
}

test("checkout locks inventory and creates order plus items in one PostgreSQL transaction", async () => {
  const encryptionKey = Buffer.alloc(32, 3);
  const encryptedPayload = encryptPagBankRequest('{"customer":{"tax_id":"12345678909"}}', encryptionKey);
  const reservationExpiresAt = "2026-12-03T18:00:00.000Z";
  const nextAttemptAt = "2026-12-02T18:01:00.000Z";
  const pool = scriptedPool((statement) => {
    if (statement === "BEGIN" || statement === "COMMIT" || statement === "ROLLBACK") return { rowCount: 0, rows: [] };
    if (emptyOrderLookup(statement)) return { rowCount: 0, rows: [] };
    if (statement.startsWith("SELECT id, price, stock, active FROM products")) {
      return { rowCount: 1, rows: [{ id: "produto-1", price: "10.00", stock: 5, active: true }] };
    }
    if (statement.startsWith("UPDATE products SET stock = stock -")) return { rowCount: 1, rows: [{ id: "produto-1" }] };
    if (statement.startsWith("INSERT INTO orders")) return { rowCount: 1, rows: [] };
    if (statement.startsWith("INSERT INTO order_items")) return { rowCount: 1, rows: [] };
    throw new Error(`Unexpected SQL in checkout test: ${statement}`);
  });

  const result = await reserveCheckout(pool, checkoutOrder(), {
    idempotencyKey: "CN-12345678-1234-4234-8234-123456789012",
    encryptedPayload,
    reservationExpiresAt,
    nextAttemptAt
  });
  const queries = pool.statements.map(({ statement }) => statement);
  assert.equal(result.kind, "created");
  assert.equal(result.needsPayment, true);
  assert.equal(result.order.paymentProvider, "pagbank");
  assert.ok(queries[0] === "BEGIN");
  assert.ok(queries.some((query) => query.includes("ORDER BY id FOR UPDATE")));
  assert.ok(queries.some((query) => query.startsWith("UPDATE products SET stock = stock -")));
  assert.ok(queries.some((query) => query.startsWith("INSERT INTO orders")));
  assert.ok(queries.some((query) => query.startsWith("INSERT INTO order_items")));
  const orderInsert = pool.statements.find(({ statement }) => statement.startsWith("INSERT INTO orders"));
  assert.equal(orderInsert.values[22], "CN-12345678-1234-4234-8234-123456789012");
  assert.deepEqual(JSON.parse(orderInsert.values[23]), encryptedPayload);
  assert.equal(orderInsert.values[24], "prepared");
  assert.equal(orderInsert.values[25], reservationExpiresAt);
  assert.equal(orderInsert.values[26], nextAttemptAt);
  assert.equal(orderInsert.values[23].includes("12345678909"), false);
  assert.equal(queries.at(-1), "COMMIT");
  assert.equal(queries.some((query) => query.startsWith("DELETE FROM")), false);
});

test("reopening a PagBank attempt reuses the originally persisted idempotency key and ciphertext", async () => {
  const originalPayload = { version: 1, iv: "original-iv", ciphertext: "original-ciphertext", authTag: "original-tag" };
  const persistedExpiry = new Date("2026-12-03T18:00:00.000Z");
  const pool = scriptedPool((statement) => {
    if (statement === "BEGIN" || statement === "COMMIT" || statement === "ROLLBACK") return { rowCount: 0, rows: [] };
    if (statement.startsWith("SELECT payment_provider, payment_status")) {
      return {
        rowCount: 1,
        rows: [{
          payment_provider: "pagbank",
          payment_status: "pending",
          stock_released: false,
          payment_idempotency_key: "CN-12345678-1234-4234-8234-123456789012",
          pagbank_request_payload: originalPayload,
          provider_payment_id: null,
          payment_expires_at: persistedExpiry,
          stock_reservation_expires_at: persistedExpiry
        }]
      };
    }
    throw new Error(`Unexpected SQL in persisted retry test: ${statement}`);
  });

  const result = await persistPagBankRequest(pool, "CN-12345678-1234-4234-8234-123456789012", {
    idempotencyKey: "CN-12345678-1234-4234-8234-123456789012",
    encryptedPayload: { version: 1, iv: "new-iv", ciphertext: "new-ciphertext", authTag: "new-tag" },
    expirationDate: "2026-12-04T18:00:00.000Z"
  });
  assert.equal(result.kind, "existing");
  assert.deepEqual(result.encryptedPayload, originalPayload);
  assert.equal(result.expirationDate, persistedExpiry.toISOString());
  assert.deepEqual(pool.statements.map(({ statement }) => statement), ["BEGIN", "SELECT payment_provider, payment_status, stock_released, payment_idempotency_key, pagbank_request_payload, provider_payment_id, payment_expires_at, stock_reservation_expires_at FROM orders WHERE id = $1 FOR UPDATE", "COMMIT"]);
});

test("insufficient inventory refuses checkout before writing an order or reducing stock", async () => {
  const pool = scriptedPool((statement) => {
    if (statement === "BEGIN" || statement === "COMMIT" || statement === "ROLLBACK") return { rowCount: 0, rows: [] };
    if (emptyOrderLookup(statement)) return { rowCount: 0, rows: [] };
    if (statement.startsWith("SELECT id, price, stock, active FROM products")) {
      return { rowCount: 1, rows: [{ id: "produto-1", price: "10.00", stock: 1, active: true }] };
    }
    throw new Error(`Unexpected SQL in insufficient stock test: ${statement}`);
  });

  const result = await reserveCheckout(pool, checkoutOrder());
  const queries = pool.statements.map(({ statement }) => statement);
  assert.deepEqual(result, { kind: "stock_changed" });
  assert.equal(queries.some((query) => query.startsWith("UPDATE products")), false);
  assert.equal(queries.some((query) => query.startsWith("INSERT INTO orders")), false);
  assert.equal(queries.at(-1), "COMMIT");
});

test("failed order-item insert rolls back the inventory reservation", async () => {
  const pool = scriptedPool((statement) => {
    if (statement === "BEGIN" || statement === "ROLLBACK") return { rowCount: 0, rows: [] };
    if (statement === "COMMIT") throw new Error("unexpected commit");
    if (emptyOrderLookup(statement)) return { rowCount: 0, rows: [] };
    if (statement.startsWith("SELECT id, price, stock, active FROM products")) {
      return { rowCount: 1, rows: [{ id: "produto-1", price: "10.00", stock: 5, active: true }] };
    }
    if (statement.startsWith("UPDATE products SET stock = stock -")) return { rowCount: 1, rows: [{ id: "produto-1" }] };
    if (statement.startsWith("INSERT INTO orders")) return { rowCount: 1, rows: [] };
    if (statement.startsWith("INSERT INTO order_items")) throw new Error("item insert failure");
    throw new Error(`Unexpected SQL in rollback test: ${statement}`);
  });

  await assert.rejects(reserveCheckout(pool, checkoutOrder()), /item insert failure/);
  const queries = pool.statements.map(({ statement }) => statement);
  assert.ok(queries.some((query) => query.startsWith("UPDATE products SET stock = stock -")));
  assert.equal(queries.at(-1), "ROLLBACK");
  assert.equal(queries.includes("COMMIT"), false);
});

test("order cancellation restores reserved stock and status atomically", async () => {
  const row = {
    id: "CN-ORDER-00000001",
    created_at: new Date("2026-12-02T18:00:00.000Z"),
    status: "Aguardando pagamento",
    customer_json: { email: "cliente@example.com" },
    address_json: {},
    items_json: [{ id: "produto-1", name: "Enfeite", quantity: 2, unitPrice: 10 }],
    subtotal: "20.00",
    shipping: "0.00",
    total: "20.00",
    payment: "Pix via PagBank",
    payment_pending: false,
    tracking_code: null,
    privacy_acknowledged: true,
    discount: "0.00",
    coupon_code: null,
    payment_status: "cancelled",
    payment_preference_id: null,
    provider_payment_id: "ORDE_TEST",
    payment_qr_code: null,
    payment_qr_code_base64: null,
    payment_expires_at: null,
    stock_released: false,
    payment_provider: "pagbank"
  };
  const pool = scriptedPool((statement) => {
    if (statement === "BEGIN" || statement === "COMMIT" || statement === "ROLLBACK") return { rowCount: 0, rows: [] };
    if (statement.startsWith("SELECT id, created_at") && statement.includes("FROM orders WHERE id = $1")) {
      return { rowCount: 1, rows: [row] };
    }
    if (statement.startsWith("SELECT line_number, product_id")) {
      return { rowCount: 1, rows: [{ line_number: 0, product_id: "produto-1", name: "Enfeite", quantity: 2, unit_price: "10.00" }] };
    }
    if (statement.startsWith("SELECT id, stock FROM products")) {
      return { rowCount: 1, rows: [{ id: "produto-1", stock: 3 }] };
    }
    if (statement.startsWith("UPDATE products SET stock = stock +")) return { rowCount: 1, rows: [{ id: "produto-1" }] };
    if (statement.startsWith("UPDATE orders SET status")) return { rowCount: 1, rows: [] };
    throw new Error(`Unexpected SQL in order cancellation test: ${statement}`);
  });

  const result = await updateOrderStatus(pool, row.id, "Cancelado", null);
  const queries = pool.statements.map(({ statement }) => statement);
  assert.equal(result.order.status, "Cancelado");
  assert.equal(result.order.stockReleased, true);
  assert.ok(queries.some((query) => query.includes("ORDER BY id FOR UPDATE")));
  assert.ok(queries.some((query) => query.startsWith("UPDATE products SET stock = stock +")));
  assert.ok(queries.some((query) => query.startsWith("UPDATE orders SET status")));
  assert.equal(queries.at(-1), "COMMIT");
});

test("PagBank webhook receipt and payment update are durably idempotent", async () => {
  const orderRow = {
    id: "CN-ORDER-00000001",
    created_at: new Date("2026-12-02T18:00:00.000Z"),
    status: "Aguardando pagamento",
    customer_json: { email: "cliente@example.com" },
    address_json: {},
    items_json: [{ id: "produto-1", name: "Enfeite", quantity: 1, unitPrice: 20 }],
    subtotal: "20.00",
    shipping: "0.00",
    total: "20.00",
    payment: "Pix via PagBank",
    payment_pending: false,
    tracking_code: null,
    privacy_acknowledged: true,
    discount: "0.00",
    coupon_code: null,
    payment_status: "pending",
    payment_preference_id: null,
    provider_payment_id: "ORDE_TEST",
    payment_qr_code: null,
    payment_qr_code_base64: null,
    payment_expires_at: null,
    stock_released: false,
    payment_provider: "pagbank"
  };
  let recorded = false;
  const product = { id: "produto-1", stock: 3 };
  const pool = scriptedPool((statement, values) => {
    if (statement === "BEGIN" || statement === "COMMIT" || statement === "ROLLBACK") return { rowCount: 0, rows: [] };
    if (statement.startsWith("INSERT INTO pagbank_webhooks")) {
      if (recorded) return { rowCount: 0, rows: [] };
      recorded = true;
      return { rowCount: 1, rows: [{ notification_sha256: values[0] }] };
    }
    if (statement.startsWith("SELECT id, created_at") && statement.includes("FROM orders WHERE id = $1")) {
      return { rowCount: 1, rows: [orderRow] };
    }
    if (statement.startsWith("SELECT id FROM orders WHERE payment_provider = 'pagbank'")) {
      return { rowCount: 0, rows: [] };
    }
    if (statement.startsWith("SELECT line_number, product_id")) {
      return {
        rowCount: 1,
        rows: [{ line_number: 0, product_id: "produto-1", name: "Enfeite", quantity: 1, unit_price: "20.00" }]
      };
    }
    if (statement.startsWith("SELECT id, stock FROM products")) return { rowCount: 1, rows: [product] };
    if (statement.startsWith("UPDATE products SET stock = stock +")) {
      product.stock += values[1];
      return { rowCount: 1, rows: [product] };
    }
    if (statement.startsWith("UPDATE orders SET pagbank_provider_status")) {
      return { rowCount: 1, rows: [] };
    }
    if (statement.startsWith("UPDATE orders SET payment_status")) {
      orderRow.payment_status = values[1];
      orderRow.status = values[2];
      orderRow.stock_released = values[3];
      return { rowCount: 1, rows: [] };
    }
    if (statement.startsWith("UPDATE pagbank_webhooks")) return { rowCount: 1, rows: [] };
    throw new Error(`Unexpected SQL in PagBank webhook test: ${statement}`);
  });
  const notification = {
    notificationHash: "a".repeat(64),
    notifiedOrderId: "ORDE_TEST",
    providerOrder: {
      id: "ORDE_TEST",
      reference_id: orderRow.id,
      charges: [{
        status: "PAID",
        amount: { currency: "BRL", value: 2000 },
        payment_method: { type: "PIX" }
      }]
    }
  };

  const first = await recordPagBankWebhook(pool, notification);
  const duplicate = await recordPagBankWebhook(pool, notification);
  const statements = pool.statements.map(({ statement }) => statement);
  assert.equal(first.duplicate, false);
  assert.equal(first.result.paymentStatus, "approved");
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.result.paymentStatus, "approved");
  assert.equal(orderRow.status, "Em separação");
  assert.equal(orderRow.stock_released, false);
  assert.equal(product.stock, 3);
  assert.equal(statements.filter((query) => query.startsWith("UPDATE orders SET payment_status")).length, 1);
  assert.equal(statements.filter((query) => query.startsWith("UPDATE pagbank_webhooks")).length, 1);
  assert.equal(statements.filter((query) => query.startsWith("UPDATE products")).length, 0);
});

test("legacy Mercado Pago payment updates persist without changing the order status", async () => {
  const orderRow = {
    id: "CN-ORDER-00000001",
    created_at: new Date("2026-12-02T18:00:00.000Z"),
    status: "Aguardando pagamento",
    customer_json: { email: "cliente@example.com" },
    address_json: {},
    items_json: [],
    subtotal: "20.00",
    shipping: "0.00",
    total: "20.00",
    payment: "Pix via Mercado Pago",
    payment_pending: false,
    tracking_code: null,
    privacy_acknowledged: true,
    discount: "0.00",
    coupon_code: null,
    payment_status: "pending",
    payment_preference_id: null,
    provider_payment_id: null,
    payment_qr_code: null,
    payment_qr_code_base64: null,
    payment_expires_at: null,
    stock_released: false,
    payment_provider: "mercadopago"
  };
  const pool = scriptedPool((statement, values) => {
    if (statement === "BEGIN" || statement === "COMMIT" || statement === "ROLLBACK") return { rowCount: 0, rows: [] };
    if (statement.startsWith("SELECT id, created_at") && statement.includes("FROM orders WHERE id = $1")) {
      return { rowCount: 1, rows: [orderRow] };
    }
    if (statement.startsWith("SELECT id FROM orders WHERE payment_provider = 'mercadopago'")) {
      return { rowCount: 0, rows: [] };
    }
    if (statement.startsWith("UPDATE orders SET provider_payment_id")) {
      orderRow.provider_payment_id = values[1];
      orderRow.payment_status = values[2];
      orderRow.payment = values[3];
      orderRow.status = values[4];
      orderRow.stock_released = values[5];
      return { rowCount: 1, rows: [] };
    }
    throw new Error(`Unexpected SQL in Mercado Pago persistence test: ${statement}`);
  });
  const payment = {
    id: "987654321",
    external_reference: orderRow.id,
    status: "approved",
    payment_method_id: "pix",
    payment_type_id: "bank_transfer",
    currency_id: "BRL",
    transaction_amount: 20
  };

  const first = await applyMercadoPagoPayment(pool, payment.id, payment);
  const duplicate = await applyMercadoPagoPayment(pool, payment.id, payment);
  const statements = pool.statements.map(({ statement }) => statement);
  assert.equal(first.paymentStatus, "approved");
  assert.equal(duplicate.paymentStatus, "approved");
  assert.equal(orderRow.payment_provider, "mercadopago");
  assert.equal(orderRow.status, "Aguardando pagamento");
  assert.equal(statements.filter((query) => query.startsWith("UPDATE orders SET provider_payment_id")).length, 1);
});
