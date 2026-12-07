import assert from "node:assert/strict";
import test from "node:test";
import {
  applyMercadoPagoWebhookPayment,
  applyMercadoPagoPayment,
  assertRuntimeDatabase,
  cleanupExpiredAdminData,
  expireUnlinkedMercadoPagoOrder,
  listMercadoPagoOrdersForRecovery,
  prepareMercadoPagoPaymentAttempt,
  reserveCheckout,
  saveMercadoPagoPayment,
  updateOrderStatus
} from "./postgres-store.mjs";

function scriptedPool(handler) {
  const statements = [];
  const client = {
    async query(sql, values = []) {
      const statement = String(sql).replace(/\s+/g, " ").trim();
      statements.push({ statement, values });
      if (statement.startsWith("SELECT pg_advisory_xact_lock")) return { rowCount: 1, rows: [] };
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
    payment: "Pix via Mercado Pago",
    paymentProvider: "mercadopago",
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

test("runtime database guard refuses a schema with missing migrations", async () => {
  const migrationPool = {
    async query(sql, values) {
      if (String(sql).includes("FROM schema_migrations")) {
        assert.deepEqual(values, [[
          "001_initial_schema",
          "002_payment_provider_and_import_tracking",
          "003_runtime_postgres_webhooks",
          "004_pagbank_reconciliation",
          "005_serverless_admin_auth",
          "006_payment_recovery_and_rate_limits"
        ]]);
        return {
          rows: [
            { version: "001_initial_schema" },
            { version: "003_runtime_postgres_webhooks" },
            { version: "005_serverless_admin_auth" }
          ],
          rowCount: 3
        };
      }
      assert.fail(`Unexpected SQL in runtime database guard: ${sql}`);
    }
  };
  await assert.rejects(assertRuntimeDatabase(migrationPool), /missing 002_payment_provider_and_import_tracking, 004_pagbank_reconciliation, 006_payment_recovery_and_rate_limits/);
});

test("runtime database guard allows an empty catalog when required migrations are present", async () => {
  const statements = [];
  const migrationPool = {
    async query(sql, values) {
      statements.push(String(sql));
      assert.match(String(sql), /FROM schema_migrations/);
      return { rows: values[0].map((version) => ({ version })), rowCount: values[0].length };
    }
  };

  await assert.doesNotReject(assertRuntimeDatabase(migrationPool));
  assert.equal(statements.length, 1);
});

test("checkout locks inventory and creates order plus items in one PostgreSQL transaction", async () => {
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

  const result = await reserveCheckout(pool, checkoutOrder());
  const queries = pool.statements.map(({ statement }) => statement);
  assert.equal(result.kind, "created");
  assert.equal(result.needsPayment, true);
  assert.equal(result.order.paymentProvider, "mercadopago");
  assert.ok(queries[0] === "BEGIN");
  assert.ok(queries.some((query) => query.includes("ORDER BY id FOR UPDATE")));
  assert.ok(queries.some((query) => query.startsWith("UPDATE products SET stock = stock -")));
  assert.ok(queries.some((query) => query.startsWith("INSERT INTO orders")));
  assert.ok(queries.some((query) => query.startsWith("INSERT INTO order_items")));
  const orderInsert = pool.statements.find(({ statement }) => statement.startsWith("INSERT INTO orders"));
  assert.equal(orderInsert.values[22], "mercadopago");
  assert.equal(orderInsert.values[23], "CN-12345678-1234-4234-8234-123456789012");
  assert.equal(orderInsert.statement.includes("pagbank_request_payload"), false);
  assert.equal(queries.at(-1), "COMMIT");
  assert.equal(queries.some((query) => query.startsWith("DELETE FROM")), false);
});

test("payment attempt fingerprint and idempotency key are persisted before provider creation", async () => {
  const order = checkoutOrder();
  const row = {
    id: order.id,
    created_at: new Date(order.createdAt),
    status: order.status,
    customer_json: order.customer,
    address_json: order.address,
    items_json: order.items,
    subtotal: order.subtotal,
    shipping: order.shipping,
    total: order.total,
    payment: order.payment,
    payment_pending: false,
    tracking_code: null,
    privacy_acknowledged: true,
    discount: 0,
    coupon_code: null,
    payment_status: "pending",
    payment_preference_id: null,
    provider_payment_id: null,
    payment_qr_code: null,
    payment_qr_code_base64: null,
    payment_expires_at: new Date(Date.now() + 60_000),
    stock_released: false,
    payment_provider: "mercadopago",
    payment_creation_fingerprint: null,
    payment_creation_status: "prepared",
    payment_creation_attempts: 0,
    payment_reconcile_attempts: 0,
    payment_reconcile_next_at: new Date()
  };
  const pool = scriptedPool((statement, values) => {
    if (statement === "BEGIN" || statement === "COMMIT" || statement === "ROLLBACK") {
      return { rowCount: 0, rows: [] };
    }
    if (emptyOrderLookup(statement)) return { rowCount: 1, rows: [{ ...row }] };
    if (statement.startsWith("UPDATE orders SET payment_creation_fingerprint")) {
      row.payment_creation_fingerprint ||= values[1];
      row.payment_creation_status = "prepared";
      row.payment_creation_attempts += 1;
      row.payment_reconcile_next_at = new Date();
      return { rowCount: 1, rows: [] };
    }
    throw new Error(`Unexpected SQL in payment attempt test: ${statement}`);
  });

  const first = await prepareMercadoPagoPaymentAttempt(pool, order.id, "payload-hmac", row.payment_expires_at);
  const second = await prepareMercadoPagoPaymentAttempt(pool, order.id, "payload-hmac", row.payment_expires_at);
  const conflict = await prepareMercadoPagoPaymentAttempt(pool, order.id, "different-payload-hmac", row.payment_expires_at);
  assert.equal(first.kind, "prepared");
  assert.equal(first.order.paymentCreationFingerprint, "payload-hmac");
  assert.equal(second.order.paymentCreationAttempts, 2);
  assert.deepEqual(conflict, { kind: "conflict" });
  assert.equal(pool.statements.filter(({ statement }) =>
    statement.startsWith("UPDATE orders SET payment_creation_fingerprint")).length, 2);
  assert.ok(pool.statements.some(({ statement }) =>
    statement.includes("payment_idempotency_key = COALESCE(payment_idempotency_key, id)")));
});

test("automatic reconciliation excludes historical orders from before migration 006", async () => {
  let statement = "";
  const orders = await listMercadoPagoOrdersForRecovery({
    async query(sql) {
      statement = String(sql);
      return { rowCount: 0, rows: [] };
    }
  });
  assert.deepEqual(orders, []);
  assert.match(statement, /payment_creation_status <> 'not_started'/);
  assert.match(statement, /payment_provider = 'mercadopago'/);
});

test("unlinked payment expiry releases reserved stock exactly once", async () => {
  const order = checkoutOrder({
    paymentExpiresAt: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
    paymentReconcileAttempts: 3
  });
  const row = {
    id: order.id,
    created_at: new Date(order.createdAt),
    status: order.status,
    customer_json: order.customer,
    address_json: order.address,
    items_json: order.items,
    subtotal: order.subtotal,
    shipping: order.shipping,
    total: order.total,
    payment: order.payment,
    payment_pending: false,
    tracking_code: null,
    privacy_acknowledged: true,
    discount: 0,
    coupon_code: null,
    payment_status: "pending",
    payment_preference_id: null,
    provider_payment_id: null,
    payment_qr_code: null,
    payment_qr_code_base64: null,
    payment_expires_at: new Date(order.paymentExpiresAt),
    stock_released: false,
    payment_provider: "mercadopago",
    payment_creation_fingerprint: null,
    payment_creation_status: "prepared",
    payment_creation_attempts: 1,
    payment_reconcile_attempts: 3,
    payment_reconcile_next_at: new Date()
  };
  const product = { id: "produto-1", stock: 3 };
  const pool = {
    async connect() {
      return {
        async query(sql) {
          const statement = String(sql).replace(/\s+/g, " ").trim();
          if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement)) return { rowCount: 0, rows: [] };
          if (emptyOrderLookup(statement)) return { rowCount: 1, rows: [{ ...row }] };
          if (statement.startsWith("SELECT line_number, product_id")) {
            return { rowCount: 1, rows: [{ product_id: product.id, quantity: 2, name: "Enfeite" }] };
          }
          if (statement.startsWith("SELECT id, stock FROM products")) {
            return { rowCount: 1, rows: [{ ...product }] };
          }
          if (statement.startsWith("UPDATE products SET stock = stock +")) {
            product.stock += 2;
            return { rowCount: 1, rows: [{ id: product.id }] };
          }
          if (statement.startsWith("UPDATE orders SET payment_status = 'expired'")) {
            row.payment_status = "expired";
            row.status = "Cancelado";
            row.stock_released = true;
            return { rowCount: 1, rows: [] };
          }
          throw new Error(`Unexpected SQL in expiry test: ${statement}`);
        },
        release() {}
      };
    }
  };
  const now = new Date();
  assert.equal(await expireUnlinkedMercadoPagoOrder(pool, order.id, now), true);
  assert.equal(await expireUnlinkedMercadoPagoOrder(pool, order.id, now), false);
  assert.equal(product.stock, 5);
  assert.equal(row.payment_status, "expired");
  assert.equal(row.stock_released, true);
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
    payment: "Pix via Mercado Pago",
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
    payment_provider: "mercadopago"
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

test("Mercado Pago cannot change historical PagBank orders", async () => {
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
  const pool = scriptedPool((statement) => {
    if (statement === "BEGIN" || statement === "COMMIT" || statement === "ROLLBACK") return { rowCount: 0, rows: [] };
    if (statement.startsWith("SELECT id, created_at") && statement.includes("FROM orders WHERE id = $1")) {
      return { rowCount: 1, rows: [orderRow] };
    }
    throw new Error(`Unexpected SQL in historical payment test: ${statement}`);
  });
  const applied = await applyMercadoPagoPayment(pool, "987654321", {
    id: "987654321",
    external_reference: orderRow.id,
    status: "approved",
    payment_method_id: "pix",
    payment_type_id: "bank_transfer",
    currency_id: "BRL",
    transaction_amount: 20
  });
  assert.equal(applied, null);
  assert.equal(orderRow.payment_provider, "pagbank");
  assert.equal(orderRow.payment_status, "pending");
  assert.equal(pool.statements.some(({ statement }) => statement.startsWith("UPDATE orders")), false);
});

test("Mercado Pago PIX confirmation is idempotent and leaves order fulfillment status unchanged", async () => {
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
    if (statement.startsWith("UPDATE orders SET provider_payment_id") && statement.includes("payment_status = $3")) {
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

test("rejected Mercado Pago PIX releases reserved stock exactly once", async () => {
  const orderRow = {
    id: "CN-ORDER-00000001",
    created_at: new Date("2026-12-02T18:00:00.000Z"),
    status: "Aguardando pagamento",
    customer_json: {},
    address_json: {},
    items_json: [{ id: "produto-1", name: "Enfeite", quantity: 2, unitPrice: 10 }],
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
    payment_qr_code: "pix-code",
    payment_qr_code_base64: "image",
    payment_expires_at: null,
    stock_released: false,
    payment_provider: "mercadopago"
  };
  const product = { id: "produto-1", stock: 3 };
  const pool = scriptedPool((statement, values) => {
    if (statement === "BEGIN" || statement === "COMMIT" || statement === "ROLLBACK") {
      return { rowCount: 0, rows: [] };
    }
    if (statement.startsWith("SELECT id, created_at") && statement.includes("FROM orders WHERE id = $1")) {
      return { rowCount: 1, rows: [{ ...orderRow }] };
    }
    if (statement.startsWith("SELECT id FROM orders WHERE payment_provider = 'mercadopago'")) {
      return { rowCount: 0, rows: [] };
    }
    if (statement.startsWith("UPDATE orders SET provider_payment_id") &&
        statement.includes("payment_qr_code = COALESCE($3, payment_qr_code)")) {
      orderRow.provider_payment_id = values[1];
      orderRow.payment_qr_code = values[2];
      orderRow.payment_qr_code_base64 = values[3];
      orderRow.payment_expires_at = values[4];
      return { rowCount: 1, rows: [] };
    }
    if (statement.startsWith("SELECT line_number, product_id")) {
      return {
        rowCount: 1,
        rows: [{ line_number: 0, product_id: "produto-1", name: "Enfeite", quantity: 2, unit_price: "10.00" }]
      };
    }
    if (statement.startsWith("SELECT id, stock FROM products")) return { rowCount: 1, rows: [product] };
    if (statement.startsWith("UPDATE products SET stock = stock +")) {
      product.stock += values[1];
      return { rowCount: 1, rows: [product] };
    }
    if (statement.startsWith("UPDATE orders SET provider_payment_id") && statement.includes("payment_status = $3")) {
      orderRow.provider_payment_id = values[1];
      orderRow.payment_status = values[2];
      orderRow.payment = values[3];
      orderRow.status = values[4];
      orderRow.stock_released = values[5];
      return { rowCount: 1, rows: [] };
    }
    throw new Error(`Unexpected SQL in Mercado Pago stock release test: ${statement}`);
  });
  const rejectedPayment = {
    id: "987654321",
    external_reference: orderRow.id,
    status: "rejected",
    currency_id: "BRL",
    transaction_amount: 20,
    payment_method_id: "pix",
    payment_type_id: "bank_transfer"
  };

  assert.equal(await saveMercadoPagoPayment(pool, orderRow.id, {
    id: rejectedPayment.id,
    providerStatus: rejectedPayment.status,
    qrCode: "pix-code",
    qrCodeBase64: "image",
    expiresAt: "2026-12-03T18:00:00.000Z"
  }), true);
  assert.equal(orderRow.payment_status, "pending");
  const first = await applyMercadoPagoPayment(pool, rejectedPayment.id, rejectedPayment);
  const duplicate = await applyMercadoPagoPayment(pool, rejectedPayment.id, rejectedPayment);
  const statements = pool.statements.map(({ statement }) => statement);
  assert.equal(first.paymentStatus, "rejected");
  assert.equal(duplicate.paymentStatus, "rejected");
  assert.equal(orderRow.status, "Cancelado");
  assert.equal(orderRow.stock_released, true);
  assert.equal(product.stock, 5);
  assert.equal(statements.filter((query) => query.startsWith("UPDATE products SET stock = stock +")).length, 1);
  assert.equal(statements.filter((query) =>
    query.startsWith("UPDATE orders SET provider_payment_id") && query.includes("payment_status = $3")
  ).length, 1);
});

function createMutex() {
  let tail = Promise.resolve();
  return async () => {
    let release;
    const previous = tail;
    tail = new Promise((resolve) => { release = resolve; });
    await previous;
    return release;
  };
}

function concurrentCheckoutPool(initialStock) {
  const products = new Map([["produto-1", { id: "produto-1", price: "10.00", stock: initialStock, active: true }]]);
  const orders = new Map();
  const locks = new Map();
  const statements = [];
  function lockFor(key) {
    if (!locks.has(key)) locks.set(key, createMutex());
    return locks.get(key);
  }
  const pool = {
    products,
    orders,
    statements,
    async connect() {
      const releases = [];
      return {
        async query(sql, values = []) {
          const statement = String(sql).replace(/\s+/g, " ").trim();
          statements.push(statement);
          if (statement === "BEGIN") return { rowCount: 0, rows: [] };
          if (statement.startsWith("SELECT pg_advisory_xact_lock")) {
            releases.push(await lockFor(`checkout:${values[0]}`)());
            return { rowCount: 1, rows: [] };
          }
          if (statement.startsWith("SELECT id, created_at") && statement.includes("FROM orders WHERE id = $1")) {
            const row = orders.get(values[0]);
            return { rowCount: row ? 1 : 0, rows: row ? [{ ...row }] : [] };
          }
          if (statement.startsWith("SELECT id, price, stock, active FROM products")) {
            for (const id of values[0]) releases.push(await lockFor(`product:${id}`)());
            return {
              rowCount: values[0].length,
              rows: values[0].map((id) => products.get(id)).filter(Boolean).map((product) => ({ ...product }))
            };
          }
          if (statement.startsWith("UPDATE products SET stock = stock -")) {
            const product = products.get(values[0]);
            if (!product || !product.active || product.stock < values[1]) return { rowCount: 0, rows: [] };
            product.stock -= values[1];
            return { rowCount: 1, rows: [{ id: product.id }] };
          }
          if (statement.startsWith("INSERT INTO orders")) {
            const [
              id, created_at, status, customer_json, address_json, items_json,
              subtotal, shipping, total, payment, payment_pending, tracking_code,
              privacy_acknowledged, discount, coupon_code, payment_status,
              payment_preference_id, provider_payment_id, payment_qr_code,
              payment_qr_code_base64, payment_expires_at, stock_released,
              payment_provider, payment_idempotency_key
            ] = values;
            orders.set(id, {
              id, created_at, status,
              customer_json: JSON.parse(customer_json),
              address_json: JSON.parse(address_json),
              items_json: JSON.parse(items_json),
              subtotal, shipping, total, payment, payment_pending, tracking_code,
              privacy_acknowledged, discount, coupon_code, payment_status,
              payment_preference_id, provider_payment_id, payment_qr_code,
              payment_qr_code_base64, payment_expires_at, stock_released,
              payment_provider,
              payment_idempotency_key
            });
            return { rowCount: 1, rows: [] };
          }
          if (statement.startsWith("INSERT INTO order_items")) return { rowCount: 1, rows: [] };
          if (statement === "COMMIT" || statement === "ROLLBACK") {
            while (releases.length) releases.pop()();
            return { rowCount: 0, rows: [] };
          }
          throw new Error(`Unexpected SQL in concurrent checkout test: ${statement}`);
        },
        release() {}
      };
    }
  };
  return pool;
}

test("simultaneous identical checkout keys reserve stock once and share the saved order", async () => {
  const pool = concurrentCheckoutPool(3);
  const order = checkoutOrder();
  const [first, second] = await Promise.all([
    reserveCheckout(pool, order),
    reserveCheckout(pool, { ...order, items: order.items.map((item) => ({ ...item })) })
  ]);
  assert.deepEqual([first.kind, second.kind].sort(), ["created", "existing"]);
  assert.equal(first.order.id, second.order.id);
  assert.equal(pool.products.get("produto-1").stock, 1);
  assert.equal(pool.orders.size, 1);
  assert.equal(pool.statements.filter((statement) => statement.startsWith("INSERT INTO orders")).length, 1);
});

test("simultaneous divergent checkout content with one key conflicts without a second reservation", async () => {
  const pool = concurrentCheckoutPool(5);
  const firstOrder = checkoutOrder();
  const divergentOrder = checkoutOrder({
    total: 10,
    subtotal: 10,
    items: [{ id: "produto-1", name: "Enfeite", quantity: 1, unitPrice: 10 }]
  });
  const results = await Promise.all([
    reserveCheckout(pool, firstOrder),
    reserveCheckout(pool, divergentOrder)
  ]);
  assert.deepEqual(results.map((result) => result.kind).sort(), ["conflict", "created"]);
  assert.equal(pool.orders.size, 1);
  assert.equal(pool.products.get("produto-1").stock, 5 - (pool.orders.get(firstOrder.id).items_json[0].quantity));
  assert.equal(pool.statements.filter((statement) => statement.startsWith("INSERT INTO orders")).length, 1);
  assert.equal(pool.statements.filter((statement) => statement === "ROLLBACK").length, 1);
});

test("different concurrent keys cannot reserve more stock than is available", async () => {
  const pool = concurrentCheckoutPool(1);
  const firstOrder = checkoutOrder({
    id: "CN-11111111-1234-4234-8234-123456789012",
    items: [{ id: "produto-1", name: "Enfeite", quantity: 1, unitPrice: 10 }],
    subtotal: 10,
    total: 10
  });
  const secondOrder = checkoutOrder({
    id: "CN-22222222-1234-4234-8234-123456789012",
    items: [{ id: "produto-1", name: "Enfeite", quantity: 1, unitPrice: 10 }],
    subtotal: 10,
    total: 10
  });
  const results = await Promise.all([
    reserveCheckout(pool, firstOrder),
    reserveCheckout(pool, secondOrder)
  ]);
  assert.deepEqual(results.map((result) => result.kind).sort(), ["created", "stock_changed"]);
  assert.equal(pool.products.get("produto-1").stock, 0);
  assert.equal(pool.orders.size, 1);
  assert.equal(pool.statements.filter((statement) => statement.startsWith("INSERT INTO orders")).length, 1);
});

test("a stale Mercado Pago worker generation cannot apply its fetched payment", async () => {
  const pool = scriptedPool((statement) => {
    if (statement === "BEGIN" || statement === "COMMIT" || statement === "ROLLBACK") {
      return { rowCount: 0, rows: [] };
    }
    if (statement.startsWith("SELECT payment_id FROM mercadopago_webhooks")) {
      return { rowCount: 0, rows: [] };
    }
    throw new Error(`Unexpected SQL in stale webhook worker test: ${statement}`);
  });
  const result = await applyMercadoPagoWebhookPayment(
    pool,
    "987654321",
    { id: "987654321", external_reference: "CN-ORDER", status: "approved" },
    1,
    Date.now()
  );
  assert.deepEqual(result, { kind: "lease_lost" });
  assert.equal(pool.statements.some(({ statement }) => statement.includes("UPDATE orders")), false);
});

test("admin cleanup removes only expired sessions and out-of-window login attempts in small batches", async () => {
  const now = new Date("2026-12-02T20:00:00.000Z");
  const sessions = [
    { id: "expired", expiresAt: new Date("2026-12-02T19:00:00.000Z") },
    { id: "valid", expiresAt: new Date("2026-12-02T21:00:00.000Z") }
  ];
  const attempts = [
    { id: "old", windowStartedAt: new Date("2026-12-02T19:00:00.000Z"), blockedUntil: null, updatedAt: new Date("2026-12-02T19:00:00.000Z") },
    { id: "recent", windowStartedAt: new Date("2026-12-02T19:55:00.000Z"), blockedUntil: null, updatedAt: new Date("2026-12-02T19:55:00.000Z") },
    { id: "still-blocked", windowStartedAt: new Date("2026-12-02T19:00:00.000Z"), blockedUntil: new Date("2026-12-02T21:00:00.000Z"), updatedAt: new Date("2026-12-02T19:00:00.000Z") }
  ];
  const pool = {
    async query(sql, [cutoff, limit]) {
      assert.match(sql, /FOR UPDATE SKIP LOCKED/);
      assert.match(sql, /LIMIT \$2/);
      if (sql.includes("FROM admin_sessions")) {
        const selected = sessions.filter((row) => row.expiresAt <= cutoff).slice(0, limit);
        for (const row of selected) sessions.splice(sessions.indexOf(row), 1);
        return { rowCount: selected.length, rows: [] };
      }
      assert.match(sql, /window_started_at <= \$1::timestamptz - INTERVAL '15 minutes'/);
      const selected = attempts.filter((row) =>
        row.windowStartedAt <= new Date(cutoff.getTime() - 15 * 60 * 1000) &&
        (!row.blockedUntil || row.blockedUntil <= cutoff)
      ).slice(0, limit);
      for (const row of selected) attempts.splice(attempts.indexOf(row), 1);
      return { rowCount: selected.length, rows: [] };
    }
  };

  assert.deepEqual(await cleanupExpiredAdminData(pool, now, 1), { sessions: 1, attempts: 1 });
  assert.deepEqual(sessions.map(({ id }) => id), ["valid"]);
  assert.deepEqual(attempts.map(({ id }) => id), ["recent", "still-blocked"]);
});
