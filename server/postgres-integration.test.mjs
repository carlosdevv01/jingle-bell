import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import {
  applyMercadoPagoPayment,
  applyMercadoPagoWebhookPayment,
  reserveCheckout
} from "./postgres-store.mjs";
import { createMercadoPagoWebhookWorker, enqueueMercadoPagoWebhook } from "./webhook-queue.mjs";
import { getIsolatedPostgresTestConfig } from "./postgres-test-guard.mjs";

const config = getIsolatedPostgresTestConfig();

test("PostgreSQL integration target requires an explicit disposable test database", () => {
  assert.equal(getIsolatedPostgresTestConfig({}), null);
  assert.throws(
    () => getIsolatedPostgresTestConfig({ TEST_DATABASE_URL: "postgres://db-test.example/casa_test" }),
    /explicit disposable-database confirmation/
  );
  assert.throws(
    () => getIsolatedPostgresTestConfig({
      TEST_DATABASE_URL: "postgres://db-prod.example/production",
      TEST_DATABASE_DISPOSABLE: "I_CONFIRM_THIS_DATABASE_IS_DISPOSABLE"
    }),
    /production-looking/
  );
  assert.throws(
    () => getIsolatedPostgresTestConfig({
      TEST_DATABASE_URL: "postgres://db.example/casa",
      TEST_DATABASE_DISPOSABLE: "I_CONFIRM_THIS_DATABASE_IS_DISPOSABLE"
    }),
    /clearly marked/
  );
  assert.deepEqual(
    getIsolatedPostgresTestConfig({
      TEST_DATABASE_URL: "postgres://db-test.example/casa_integration",
      TEST_DATABASE_DISPOSABLE: "I_CONFIRM_THIS_DATABASE_IS_DISPOSABLE"
    }),
    {
      connectionString: "postgres://db-test.example/casa_integration",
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
    privacyAcknowledged: true
  };
}

function mercadoPagoPayment(paymentId, order, status, statusDetail) {
  return {
    id: paymentId,
    external_reference: order.id,
    status,
    ...(statusDetail ? { status_detail: statusDetail } : {}),
    currency_id: "BRL",
    transaction_amount: order.total,
    payment_method_id: "pix",
    payment_type_id: "bank_transfer"
  };
}

test("isolated PostgreSQL preserves PIX checkout, payment, webhook idempotency, and stock", {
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
    ["006_payment_recovery_and_rate_limits"]
  );
  assert.equal(migration.rowCount, 1, "Apply reviewed migrations manually before running this test.");
  schemaReady = true;

  async function addProduct(stock) {
    const id = `integration-${randomUUID()}`;
    productIds.push(id);
    await pool.query(
      `INSERT INTO products
         (id, name, category, description, price, stock, image, images_json, active)
       VALUES ($1, 'Disposable test item', 'Integration', 'Temporary test row', 10, $2, '', '[]'::jsonb, TRUE)`,
      [id, stock]
    );
    return id;
  }

  async function checkout(order) {
    orderIds.push(order.id);
    return reserveCheckout(pool, order);
  }

  async function assertStock(productId, expected) {
    const result = await pool.query("SELECT stock FROM products WHERE id = $1", [productId]);
    assert.equal(result.rows[0]?.stock, expected);
  }

  const paidProduct = await addProduct(10);
  const paidOrder = createOrder(paidProduct, { quantity: 2 });
  const reservations = await Promise.all([
    checkout(paidOrder),
    checkout(createOrder(paidProduct, { id: paidOrder.id, quantity: 2 }))
  ]);
  assert.deepEqual(reservations.map(({ kind }) => kind).sort(), ["created", "existing"]);
  await assertStock(paidProduct, 8);

  const paidId = `test-${randomUUID()}`;
  const approved = await applyMercadoPagoPayment(
    pool,
    paidId,
    mercadoPagoPayment(paidId, paidOrder, "approved")
  );
  const stalePending = await applyMercadoPagoPayment(
    pool,
    paidId,
    mercadoPagoPayment(paidId, paidOrder, "pending")
  );
  assert.equal(approved.paymentStatus, "approved");
  assert.equal(stalePending.paymentStatus, "approved");
  await assertStock(paidProduct, 8);

  for (const [status, detail, expectedStatus] of [
    ["rejected", undefined, "rejected"],
    ["cancelled", "expired", "expired"]
  ]) {
    const productId = await addProduct(4);
    const order = createOrder(productId);
    const reservation = await checkout(order);
    assert.equal(reservation.kind, "created");
    const paymentId = `test-${randomUUID()}`;
    const result = await applyMercadoPagoPayment(
      pool,
      paymentId,
      mercadoPagoPayment(paymentId, order, status, detail)
    );
    assert.equal(result.paymentStatus, expectedStatus);
    await assertStock(productId, 4);
    const duplicate = await applyMercadoPagoPayment(
      pool,
      paymentId,
      mercadoPagoPayment(paymentId, order, status, detail)
    );
    assert.equal(duplicate.paymentStatus, expectedStatus);
    await assertStock(productId, 4);
  }

  const webhookProduct = await addProduct(2);
  const webhookOrder = createOrder(webhookProduct);
  await checkout(webhookOrder);
  const webhookPaymentId = `test-${randomUUID()}`;
  mercadoPagoIds.push(webhookPaymentId);
  await enqueueMercadoPagoWebhook(pool, webhookPaymentId);
  await enqueueMercadoPagoWebhook(pool, webhookPaymentId);
  const worker = createMercadoPagoWebhookWorker({
    pool,
    fetchPayment: async () => mercadoPagoPayment(webhookPaymentId, webhookOrder, "approved"),
    applyPayment: (id, payment, job) =>
      applyMercadoPagoWebhookPayment(pool, id, payment, Number(job.attempts), Date.now()),
    autoSchedule: false,
    logger: { error() {}, warn() {} }
  });
  assert.equal(await worker.runBatch(1), 1);
  worker.stop();
  const completedJob = await pool.query(
    "SELECT status, attempts FROM mercadopago_webhooks WHERE payment_id = $1",
    [webhookPaymentId]
  );
  assert.deepEqual(completedJob.rows[0], { status: "completed", attempts: 1 });
  await assertStock(webhookProduct, 2);
});
