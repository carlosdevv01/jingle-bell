import assert from "node:assert/strict";
import test from "node:test";
import { encryptPagBankRequest } from "./pagbank-request-crypto.mjs";
import {
  createPagBankReconciliationWorker,
  reconcilePagBankOrder
} from "./pagbank-reconciliation.mjs";
import {
  claimPagBankReconciliation,
  renewPagBankReconciliation
} from "./postgres-store.mjs";
import { PAGBANK_API_ORIGIN, preparePagBankPixRequest } from "./pagbank.mjs";

const config = {
  accessToken: "sandbox-token-not-real",
  apiOrigin: PAGBANK_API_ORIGIN,
  siteOrigin: "https://loja.example.com"
};
const encryptionKey = Buffer.alloc(32, 4);
const order = {
  id: "CN-12345678-ABCD-4DEF-8123-123456789ABC",
  total: 20,
  customer: { name: "Cliente", email: "cliente@example.com", phone: "" },
  address: {
    cep: "01001000",
    street: "Rua Natal",
    number: "1",
    complement: "",
    district: "Centro",
    city: "São Paulo",
    state: "SP"
  },
  items: [{ id: "produto-1", name: "Enfeite", quantity: 1, unitPrice: 20 }]
};
const providerOrderId = "ORDE_AAAA1111-BBBB-2222-CCCC-333333333333";

function providerOrder(status) {
  return {
    id: providerOrderId,
    reference_id: order.id,
    charges: [{
      id: "CHAR_AAAA1111-BBBB-2222-CCCC-333333333333",
      status,
      amount: { currency: "BRL", value: 2000 },
      payment_method: { type: "PIX", pix: {} }
    }]
  };
}

function reconciliationPool(initialStatus = "pending") {
  const row = {
    id: order.id,
    created_at: new Date("2026-12-02T18:00:00.000Z"),
    status: "Aguardando pagamento",
    customer_json: order.customer,
    address_json: order.address,
    items_json: order.items,
    subtotal: "20.00",
    shipping: "0.00",
    total: "20.00",
    payment: "Pix via PagBank",
    payment_pending: false,
    tracking_code: null,
    privacy_acknowledged: true,
    discount: "0.00",
    coupon_code: null,
    payment_status: initialStatus,
    payment_preference_id: null,
    provider_payment_id: providerOrderId,
    payment_qr_code: null,
    payment_qr_code_base64: null,
    payment_expires_at: new Date("2026-12-03T18:00:00.000Z"),
    stock_released: false,
    payment_provider: "pagbank"
  };
  const product = { id: "produto-1", stock: 3 };
  const statements = [];
  async function query(sql, values = []) {
    const statement = String(sql).replace(/\s+/g, " ").trim();
    statements.push({ statement, values });
    if (["BEGIN", "COMMIT", "ROLLBACK"].includes(statement)) return { rowCount: 0, rows: [] };
    if (statement.startsWith("SELECT id, created_at")) return { rowCount: 1, rows: [row] };
    if (statement.startsWith("SELECT id FROM orders WHERE payment_provider = 'pagbank'")) {
      return { rowCount: 0, rows: [] };
    }
    if (statement.startsWith("UPDATE orders SET provider_payment_id")) {
      row.provider_payment_id = values[1];
      row.payment_qr_code = values[3] || row.payment_qr_code;
      row.payment_qr_code_base64 = values[4] || row.payment_qr_code_base64;
      return { rowCount: 1, rows: [] };
    }
    if (statement.startsWith("UPDATE orders SET pagbank_provider_status")) return { rowCount: 1, rows: [] };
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
    if (statement.startsWith("UPDATE orders SET payment_status")) {
      row.payment_status = values[1];
      row.status = values[2];
      row.stock_released = values[3];
      return { rowCount: 1, rows: [] };
    }
    if (statement.startsWith("UPDATE orders SET pagbank_reconcile_next_at")) {
      return { rowCount: 1, rows: [] };
    }
    if (statement.startsWith("UPDATE orders SET pagbank_reconcile_lease_until")) {
      row.pagbank_reconcile_next_at = values[1];
      return { rowCount: 1, rows: [] };
    }
    throw new Error(`Unexpected SQL in reconciliation test: ${statement}`);
  }
  return {
    statements,
    row,
    product,
    async query(sql, values) {
      return query(sql, values);
    },
    async connect() {
      return { query, release() {} };
    }
  };
}

test("reconciliation confirms payment and releases expired reservations only from API GET status", async (t) => {
  for (const [status, expectedPaymentStatus, expectedStock, expectedReleased, expectedOrderStatus] of [
    ["PAID", "approved", 3, false, "Em separação"],
    ["WAITING", "pending", 3, false, "Aguardando pagamento"],
    ["EXPIRED", "expired", 4, true, "Cancelado"]
  ]) {
    await t.test(status, async () => {
      const pool = reconciliationPool();
      const prepared = preparePagBankPixRequest(order, "12345678909", config, "2026-12-03T18:00:00.000Z");
      const candidate = {
        orderId: order.id,
        providerPaymentId: providerOrderId,
        idempotencyKey: order.id,
        encryptedPayload: encryptPagBankRequest(prepared.body, encryptionKey),
        expirationDate: "2026-12-03T18:00:00.000Z",
        attempts: 1,
        total: order.total
      };
      const requests = [];
      const result = await reconcilePagBankOrder(candidate, {
        pool,
        config,
        encryptionKey,
        now: () => Date.parse("2026-12-02T19:00:00.000Z"),
        fetchImpl: async (url, options) => {
          requests.push({ url: String(url), method: options.method || "GET" });
          return { ok: true, status: 200, json: async () => providerOrder(status) };
        }
      });

      assert.deepEqual(requests, [{
        url: `${PAGBANK_API_ORIGIN}/orders/${providerOrderId}`,
        method: "GET"
      }]);
      assert.equal(result.paymentStatus, expectedPaymentStatus);
      assert.equal(pool.row.payment_status, expectedPaymentStatus);
      assert.equal(pool.row.status, expectedOrderStatus);
      assert.equal(pool.row.stock_released, expectedReleased);
      assert.equal(pool.product.stock, expectedStock);
      const finished = pool.statements.find(({ statement }) =>
        statement.startsWith("UPDATE orders SET pagbank_reconcile_lease_until")
      );
      assert.equal(
        finished.values[1]?.toISOString() || null,
        expectedPaymentStatus === "pending"
          ? new Date(Date.parse("2026-12-02T19:00:00.000Z") + 5 * 60 * 1000).toISOString()
          : null
      );
    });
  }
});

test("serverless PagBank batches are bounded and persist retry state for claimed work", async (t) => {
  let claims = 0;
  let retries = 0;
  const pool = {
    async query(sql) {
      const statement = String(sql).replace(/\s+/g, " ").trim();
      if (statement.startsWith("WITH candidate AS")) {
        claims += 1;
        if (claims > 4) return { rowCount: 0, rows: [] };
        return {
          rowCount: 1,
          rows: [{
            id: `CN-ORDER-${claims}`,
            provider_payment_id: null,
            payment_idempotency_key: `key-${claims}`,
            pagbank_request_payload: {},
            payment_expires_at: new Date("2026-12-03T18:00:00.000Z"),
            pagbank_reconcile_attempts: claims,
            total: "20.00",
            payment_status: "pending"
          }]
        };
      }
      if (statement.startsWith("UPDATE orders SET pagbank_reconcile_lease_until = $4")) {
        return { rowCount: 1, rows: [{ id: "CN-ORDER" }] };
      }
      if (statement.startsWith("UPDATE orders SET pagbank_reconcile_lease_until = NULL")) {
        return { rowCount: 1, rows: [{ id: "CN-ORDER" }] };
      }
      if (statement.startsWith("UPDATE orders SET pagbank_creation_status")) {
        retries += 1;
        return { rowCount: 1, rows: [] };
      }
      throw new Error(`Unexpected SQL in batch test: ${statement}`);
    }
  };
  const worker = createPagBankReconciliationWorker({
    pool,
    getConfig: () => null,
    getEncryptionKey: () => null,
    autoSchedule: false,
    logger: { error() {}, warn() {} }
  });
  t.after(() => worker.stop());

  assert.equal(await worker.runBatch(2), 2);
  assert.equal(claims, 2);
  assert.equal(retries, 2);
});

test("PagBank lease claims serialize, heartbeat renews, and expired owners are fenced", async () => {
  const state = {
    attempts: 0,
    leaseUntil: null,
    dueAt: new Date("2026-12-02T18:00:00.000Z")
  };
  const pool = {
    async query(sql, values = []) {
      const statement = String(sql).replace(/\s+/g, " ").trim();
      if (statement.startsWith("WITH candidate AS")) {
        const [claimNow, leaseUntil] = values;
        if (state.dueAt > claimNow || (state.leaseUntil && state.leaseUntil > claimNow)) {
          return { rowCount: 0, rows: [] };
        }
        state.attempts += 1;
        state.leaseUntil = leaseUntil;
        return {
          rowCount: 1,
          rows: [{
            id: order.id,
            provider_payment_id: providerOrderId,
            payment_idempotency_key: order.id,
            pagbank_request_payload: {},
            payment_expires_at: new Date("2026-12-03T18:00:00.000Z"),
            pagbank_reconcile_attempts: state.attempts,
            total: "20.00",
            payment_status: "pending"
          }]
        };
      }
      if (statement.startsWith("UPDATE orders SET pagbank_reconcile_lease_until = $4")) {
        const [orderId, attempt, renewAt, leaseUntil] = values;
        if (orderId !== order.id || state.attempts !== Number(attempt) || state.leaseUntil <= renewAt) {
          return { rowCount: 0, rows: [] };
        }
        state.leaseUntil = leaseUntil;
        return { rowCount: 1, rows: [{ id: order.id }] };
      }
      throw new Error(`Unexpected lease SQL: ${statement}`);
    }
  };
  const startedAt = new Date("2026-12-02T18:00:01.000Z");
  const [first, simultaneous] = await Promise.all([
    claimPagBankReconciliation(pool, startedAt, new Date(startedAt.getTime() + 30000)),
    claimPagBankReconciliation(pool, startedAt, new Date(startedAt.getTime() + 30000))
  ]);
  assert.equal([first, simultaneous].filter(Boolean).length, 1);
  assert.equal(state.attempts, 1);

  const leaseRenewed = await renewPagBankReconciliation(
    pool,
    order.id,
    1,
    new Date("2026-12-02T18:00:10.000Z"),
    new Date("2026-12-02T18:00:40.000Z")
  );
  assert.equal(leaseRenewed, true);
  const recovered = await claimPagBankReconciliation(
    pool,
    new Date("2026-12-02T18:00:41.000Z"),
    new Date("2026-12-02T18:01:11.000Z")
  );
  assert.equal(recovered.attempts, 2);
  assert.equal(await renewPagBankReconciliation(
    pool,
    order.id,
    1,
    new Date("2026-12-02T18:00:42.000Z"),
    new Date("2026-12-02T18:01:12.000Z")
  ), false);
});
