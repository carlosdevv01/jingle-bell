import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { createMercadoPagoWebhookWorker, enqueueMercadoPagoWebhook } from "./webhook-queue.mjs";
import {
  applyMercadoPagoPayment,
  applyMercadoPagoWebhookPayment,
  applyPagBankOrder,
  claimPagBankReconciliation,
  finishPagBankReconciliation,
  recordPagBankWebhook,
  renewPagBankReconciliation,
  reserveCheckout,
  savePagBankPayment
} from "./postgres-store.mjs";
import { getIsolatedPostgresTestConfig } from "./postgres-test-guard.mjs";

const config = getIsolatedPostgresTestConfig();

test("PostgreSQL integration target requires an explicit disposable test database", () => {
  assert.equal(getIsolatedPostgresTestConfig({}), null);
  assert.throws(
    () => getIsolatedPostgresTestConfig({ TEST_DATABASE_URL: "postgresql://user:pass@db-test.example/casa_test" }),
    /explicit disposable-database confirmation/
  );
  assert.throws(
    () => getIsolatedPostgresTestConfig({
      TEST_DATABASE_URL: "postgresql://user:pass@db-prod.example/production",
      TEST_DATABASE_DISPOSABLE: "I_CONFIRM_THIS_DATABASE_IS_DISPOSABLE"
    }),
    /production-looking/
  );
  assert.throws(
    () => getIsolatedPostgresTestConfig({
      TEST_DATABASE_URL: "postgresql://user:pass@db.example/casa",
      TEST_DATABASE_DISPOSABLE: "I_CONFIRM_THIS_DATABASE_IS_DISPOSABLE"
    }),
    /clearly marked/
  );
  assert.deepEqual(
    getIsolatedPostgresTestConfig({
      TEST_DATABASE_URL: "postgresql://user:pass@db-test.example/casa_integration",
      TEST_DATABASE_DISPOSABLE: "I_CONFIRM_THIS_DATABASE_IS_DISPOSABLE"
    }),
    {
      connectionString: "postgresql://user:pass@db-test.example/casa_integration",
      databaseName: "casa_integration"
    }
  );
});

function createOrder(productId, {
  id = `CN-${randomUUID().toUpperCase()}`,
  quantity = 1,
  unitPrice = 10
} = {}) {
  const subtotal = quantity * unitPrice;
  return {
    id,
    createdAt: new Date().toISOString(),
    status: "Aguardando pagamento",
    customer: { name: "Integration Test", email: "integration@example.test", phone: "" },
    address: { cep: "01001000" },
    items: [{ id: productId, name: "Disposable test item", quantity, unitPrice }],
    subtotal,
    shipping: 0,
    discount: 0,
    couponCode: null,
    total: subtotal,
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
    privacyAcknowledged: true
  };
}

function persistedRequest(order, now = Date.now()) {
  return {
    idempotencyKey: order.id,
    encryptedPayload: {
      version: 1,
      iv: "integration-test-only",
      ciphertext: "integration-test-only",
      authTag: "integration-test-only"
    },
    reservationExpiresAt: new Date(now + 60 * 60 * 1000),
    nextAttemptAt: new Date(now - 1000)
  };
}

function pagBankOrder(order, providerId, status) {
  return {
    id: providerId,
    reference_id: order.id,
    charges: [{
      payment_method: { type: "PIX" },
      amount: { currency: "BRL", value: Math.round(order.total * 100) },
      status
    }]
  };
}

function mercadoPagoPayment(paymentId, orderId, status) {
  return {
    id: paymentId,
    external_reference: orderId,
    status,
    currency_id: "BRL",
    transaction_amount: 10,
    payment_method_id: "pix",
    payment_type_id: "bank_transfer"
  };
}

test("isolated PostgreSQL checkout, payment, webhook, and recovery scenarios", {
  skip: !config && "Set TEST_DATABASE_URL and TEST_DATABASE_DISPOSABLE only for an isolated test database."
}, async (t) => {
  const pool = new pg.Pool({
    connectionString: config.connectionString,
    max: 3,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 10000,
    application_name: "casa_natal_isolated_integration_tests"
  });
  const productIds = [];
  const orderIds = [];
  const mercadoPagoIds = [];
  const pagBankHashes = [];
  let schemaReady = false;

  t.after(async () => {
    try {
      if (schemaReady) {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          if (mercadoPagoIds.length) {
            await client.query(
              "DELETE FROM mercadopago_webhooks WHERE payment_id = ANY($1::text[])",
              [mercadoPagoIds]
            );
          }
          if (pagBankHashes.length) {
            await client.query(
              "DELETE FROM pagbank_webhooks WHERE notification_sha256 = ANY($1::text[])",
              [pagBankHashes]
            );
          }
          if (orderIds.length) {
            await client.query("DELETE FROM order_items WHERE order_id = ANY($1::text[])", [orderIds]);
            await client.query("DELETE FROM orders WHERE id = ANY($1::text[])", [orderIds]);
          }
          if (productIds.length) {
            await client.query("DELETE FROM products WHERE id = ANY($1::text[])", [productIds]);
          }
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      }
    } finally {
      await pool.end();
    }
  });

  const identity = await pool.query("SELECT current_database() AS database_name");
  assert.equal(identity.rows[0].database_name, config.databaseName);
  assert.match(identity.rows[0].database_name, /(?:^|[-_])(test|testing|integration|preview|staging)(?:$|[-_])/i);
  const migration = await pool.query(
    "SELECT version FROM schema_migrations WHERE version = $1",
    ["005_serverless_admin_auth"]
  );
  assert.equal(migration.rowCount, 1, "Apply reviewed migrations manually before running this test.");
  schemaReady = true;

  async function addProduct(stock, price = 10) {
    const id = `integration-${randomUUID()}`;
    productIds.push(id);
    await pool.query(
      `INSERT INTO products
         (id, name, category, description, price, stock, image, images_json, active)
       VALUES ($1, 'Disposable test item', 'Integration', 'Temporary test row', $2, $3, '', '[]'::jsonb, TRUE)`,
      [id, price, stock]
    );
    return id;
  }

  async function checkout(order, includeRequest = true) {
    orderIds.push(order.id);
    return reserveCheckout(pool, order, includeRequest ? persistedRequest(order) : null);
  }

  async function assertStock(productId, expected) {
    const result = await pool.query("SELECT stock FROM products WHERE id = $1", [productId]);
    assert.equal(result.rows[0]?.stock, expected);
  }

  const sameKeyProduct = await addProduct(10);
  const sameKeyOrder = createOrder(sameKeyProduct, { quantity: 2 });
  const identicalResults = await Promise.all([
    checkout(sameKeyOrder),
    checkout(createOrder(sameKeyProduct, { id: sameKeyOrder.id, quantity: 2 }))
  ]);
  assert.deepEqual(identicalResults.map(({ kind }) => kind).sort(), ["created", "existing"]);
  await assertStock(sameKeyProduct, 8);

  const divergentProduct = await addProduct(8);
  const divergentOrder = createOrder(divergentProduct, { quantity: 2 });
  const conflictingOrder = createOrder(divergentProduct, { id: divergentOrder.id, quantity: 1 });
  const divergentResults = await Promise.all([
    checkout(divergentOrder),
    checkout(conflictingOrder)
  ]);
  assert.deepEqual(divergentResults.map(({ kind }) => kind).sort(), ["conflict", "created"]);
  await assertStock(divergentProduct, 8 - divergentResults.find(({ kind }) => kind === "created").order.items[0].quantity);

  const scarceProduct = await addProduct(1);
  const scarceOrders = [
    createOrder(scarceProduct),
    createOrder(scarceProduct)
  ];
  const scarceResults = await Promise.all(scarceOrders.map((order) => checkout(order)));
  assert.deepEqual(scarceResults.map(({ kind }) => kind).sort(), ["created", "stock_changed"]);
  await assertStock(scarceProduct, 0);

  const paidProviderId = `ORDE_${randomUUID().toUpperCase()}`;
  assert.equal(await savePagBankPayment(pool, sameKeyOrder.id, {
    id: paidProviderId,
    providerStatus: "PAID",
    qrCode: null,
    qrCodeBase64: null
  }), true);
  const approved = await applyPagBankOrder(pool, pagBankOrder(sameKeyOrder, paidProviderId, "PAID"));
  assert.equal(approved.paymentStatus, "approved");
  const delayed = await applyPagBankOrder(pool, pagBankOrder(sameKeyOrder, paidProviderId, "WAITING"));
  assert.equal(delayed.paymentStatus, "approved");
  await assertStock(sameKeyProduct, 8);

  const notificationHash = randomUUID().replaceAll("-", "").padEnd(64, "a").slice(0, 64);
  pagBankHashes.push(notificationHash);
  const firstPagBankWebhook = await recordPagBankWebhook(pool, {
    notificationHash,
    notifiedOrderId: paidProviderId,
    providerOrder: pagBankOrder(sameKeyOrder, paidProviderId, "PAID")
  });
  const duplicatePagBankWebhook = await recordPagBankWebhook(pool, {
    notificationHash,
    notifiedOrderId: paidProviderId,
    providerOrder: pagBankOrder(sameKeyOrder, paidProviderId, "PAID")
  });
  assert.equal(firstPagBankWebhook.duplicate, false);
  assert.equal(duplicatePagBankWebhook.duplicate, true);
  await assertStock(sameKeyProduct, 8);

  const rejectedOrder = scarceResults.find(({ kind }) => kind === "created").order;
  const rejectedProviderId = `ORDE_${randomUUID().toUpperCase()}`;
  assert.equal(await savePagBankPayment(pool, rejectedOrder.id, {
    id: rejectedProviderId,
    providerStatus: "DECLINED",
    qrCode: null,
    qrCodeBase64: null
  }), true);
  const rejected = await applyPagBankOrder(pool, pagBankOrder(rejectedOrder, rejectedProviderId, "DECLINED"));
  assert.equal(rejected.paymentStatus, "rejected");
  await assertStock(scarceProduct, 1);

  const rollbackProduct = await addProduct(4);
  const invalidOrder = createOrder(rollbackProduct, { quantity: 0, unitPrice: 0 });
  await assert.rejects(checkout(invalidOrder));
  const rollbackOrder = await pool.query("SELECT id FROM orders WHERE id = $1", [invalidOrder.id]);
  assert.equal(rollbackOrder.rowCount, 0);
  await assertStock(rollbackProduct, 4);

  const leaseProduct = await addProduct(2);
  const leaseOrder = createOrder(leaseProduct);
  const leaseCheckout = await checkout(leaseOrder);
  assert.equal(leaseCheckout.kind, "created");
  const now = new Date();
  const firstLeaseUntil = new Date(now.getTime() + 30000);
  const firstLease = await claimPagBankReconciliation(pool, now, firstLeaseUntil);
  assert.equal(firstLease.orderId, leaseOrder.id);
  assert.equal(await renewPagBankReconciliation(
    pool,
    leaseOrder.id,
    firstLease.attempts,
    now,
    new Date(now.getTime() + 60000)
  ), true);
  assert.equal(await claimPagBankReconciliation(pool, now, firstLeaseUntil), null);

  const expiredAt = new Date(now.getTime() + 60001);
  const recoveredLease = await claimPagBankReconciliation(pool, expiredAt, new Date(expiredAt.getTime() + 30000));
  assert.equal(recoveredLease.orderId, leaseOrder.id);
  assert.equal(recoveredLease.attempts, firstLease.attempts + 1);
  assert.equal(await renewPagBankReconciliation(
    pool,
    leaseOrder.id,
    firstLease.attempts,
    expiredAt,
    new Date(expiredAt.getTime() + 60000)
  ), false);
  assert.equal(await finishPagBankReconciliation(
    pool,
    leaseOrder.id,
    new Date(expiredAt.getTime() + 5 * 60 * 1000),
    { leaseAttempt: recoveredLease.attempts }
  ), true);

  async function addMercadoPagoOrder() {
    const id = `CN-${randomUUID().toUpperCase()}`;
    orderIds.push(id);
    await pool.query(
      `INSERT INTO orders
         (id, created_at, status, customer_json, address_json, items_json,
          subtotal, shipping, total, payment, discount, payment_status, payment_provider)
       VALUES ($1, NOW(), 'Aguardando pagamento', '{}'::jsonb, '{}'::jsonb, '[]'::jsonb,
          10, 0, 10, 'Pix via Mercado Pago', 0, 'pending', 'mercadopago')`,
      [id]
    );
    return id;
  }

  const mercadoPagoOrderId = await addMercadoPagoOrder();
  const paymentId = `test-${randomUUID()}`;
  mercadoPagoIds.push(paymentId);
  await enqueueMercadoPagoWebhook(pool, paymentId);
  await enqueueMercadoPagoWebhook(pool, paymentId);
  const worker = createMercadoPagoWebhookWorker({
    pool,
    fetchPayment: async () => mercadoPagoPayment(paymentId, mercadoPagoOrderId, "approved"),
    applyPayment: (id, payment, job) =>
      applyMercadoPagoWebhookPayment(pool, id, payment, Number(job.attempts), Date.now()),
    autoSchedule: false,
    logger: { error() {}, warn() {} }
  });
  assert.equal(await worker.runBatch(1), 1);
  worker.stop();
  const completedJob = await pool.query(
    "SELECT status, attempts FROM mercadopago_webhooks WHERE payment_id = $1",
    [paymentId]
  );
  assert.deepEqual(completedJob.rows[0], { status: "completed", attempts: 1 });
  const approvedMp = await applyMercadoPagoPayment(
    pool,
    paymentId,
    mercadoPagoPayment(paymentId, mercadoPagoOrderId, "pending")
  );
  assert.equal(approvedMp.paymentStatus, "approved");

  const rejectedMpOrderId = await addMercadoPagoOrder();
  const rejectedMpId = `test-${randomUUID()}`;
  const rejectedMp = await applyMercadoPagoPayment(
    pool,
    rejectedMpId,
    mercadoPagoPayment(rejectedMpId, rejectedMpOrderId, "rejected")
  );
  assert.equal(rejectedMp.paymentStatus, "rejected");
});
