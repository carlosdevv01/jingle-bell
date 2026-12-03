import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { applyProviderPayment } from "./payment-state.mjs";
import {
  createMercadoPagoWebhookWorker,
  enqueueMercadoPagoWebhook,
  receiveMercadoPagoWebhook
} from "./webhook-queue.mjs";

const secret = "webhook-test-secret";
const paymentId = "987654321";
const orderId = "CN-ORDER-00000001";

class FakeWebhookPool {
  jobs = new Map();

  async query(sql, values = []) {
    if (sql.includes("INSERT INTO mercadopago_webhooks")) {
      const [id, now] = values;
      const existing = this.jobs.get(id);
      if (!existing) {
        this.jobs.set(id, {
          payment_id: id,
          status: "pending",
          attempts: 0,
          received_at: now,
          next_attempt_at: now,
          lease_until: null,
          last_error: null
        });
      } else if (existing.status === "ignored") {
        Object.assign(existing, { status: "pending", next_attempt_at: now, lease_until: null, last_error: null });
      }
      return { rowCount: 1, rows: [] };
    }

    if (sql.includes("SELECT MIN(CASE")) {
      const times = [...this.jobs.values()]
        .filter((job) => ["pending", "processing"].includes(job.status))
        .map((job) => Number(job.status === "pending" ? job.next_attempt_at : job.lease_until));
      return { rowCount: 1, rows: [{ next_at: times.length ? Math.min(...times) : null }] };
    }

    if (sql.includes("WITH candidate AS")) {
      const [claimedAt, leaseUntil] = values;
      const job = [...this.jobs.values()]
        .filter((candidate) =>
          (candidate.status === "pending" && candidate.next_attempt_at <= claimedAt) ||
          (candidate.status === "processing" && candidate.lease_until <= claimedAt)
        )
        .sort((left, right) => left.received_at - right.received_at)[0];
      if (!job) return { rowCount: 0, rows: [] };
      Object.assign(job, { status: "processing", attempts: job.attempts + 1, lease_until: leaseUntil });
      return { rowCount: 1, rows: [{ payment_id: job.payment_id, attempts: job.attempts }] };
    }

    if (sql.includes("SET lease_until = $4")) {
      const [id, attempt, now, leaseUntil] = values;
      const job = this.jobs.get(id);
      if (!job || job.status !== "processing" ||
          job.attempts !== Number(attempt) || job.lease_until <= now) {
        return { rowCount: 0, rows: [] };
      }
      job.lease_until = leaseUntil;
      return { rowCount: 1, rows: [{ payment_id: id }] };
    }

    if (sql.includes("SET status = $2")) {
      const [id, status, nextAttemptAt, lastError, attempt, now] = values;
      const job = this.jobs.get(id);
      if (!job || job.status !== "processing" ||
          job.attempts !== Number(attempt) || job.lease_until <= now) {
        return { rowCount: 0, rows: [] };
      }
      Object.assign(job, {
        status,
        lease_until: null,
        next_attempt_at: nextAttemptAt ?? job.next_attempt_at,
        last_error: lastError
      });
      return { rowCount: 1, rows: [] };
    }

    if (/SELECT status.*FROM mercadopago_webhooks WHERE payment_id = \$1/i.test(sql)) {
      const job = this.jobs.get(values[0]);
      return { rowCount: job ? 1 : 0, rows: job ? [{ ...job }] : [] };
    }
    if (/SELECT COUNT\(\*\) AS count FROM mercadopago_webhooks/i.test(sql)) {
      return { rowCount: 1, rows: [{ count: this.jobs.size }] };
    }
    throw new Error(`Unexpected fake PostgreSQL query: ${sql}`);
  }
}

function signatureFor(dataId, requestId = "request-test") {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const manifest = `id:${dataId.toLowerCase()};request-id:${requestId};ts:${timestamp};`;
  const signature = createHmac("sha256", secret).update(manifest).digest("hex");
  return { requestId, signature: `ts=${timestamp},v1=${signature}` };
}

function createStore() {
  return {
    products: [],
    orders: [{
      id: orderId,
      total: 143.84,
      status: "Aguardando pagamento",
      paymentStatus: "pending",
      paymentProvider: "mercadopago",
      providerPaymentId: null,
      paymentPreferenceId: null,
      items: [],
      stockReleased: false
    }]
  };
}

function confirmedPayment(overrides = {}) {
  return {
    id: paymentId,
    external_reference: orderId,
    status: "approved",
    payment_method_id: "pix",
    payment_type_id: "bank_transfer",
    currency_id: "BRL",
    transaction_amount: 143.84,
    ...overrides
  };
}

function createWorker(pool, store, fetchPayment, { persist = () => {}, logger = { warn() {}, error() {} }, now } = {}) {
  return createMercadoPagoWebhookWorker({
    pool,
    fetchPayment,
    applyPayment: (id, payment) => applyProviderPayment(store, id, payment, persist),
    logger,
    ...(now ? { now } : {})
  });
}

async function receivePayment(pool, dataId = paymentId, requestId = `request-${dataId}`, signatureOverride) {
  const signed = signatureFor(dataId, requestId);
  return receiveMercadoPagoWebhook({
    signature: signatureOverride || signed.signature,
    requestId: signed.requestId,
    dataId,
    type: "payment",
    secret,
    enqueue: (id) => enqueueMercadoPagoWebhook(pool, id)
  });
}

test("a transient provider 404 is retried and does not approve an unknown payment", async (t) => {
  const pool = new FakeWebhookPool();
  const store = createStore();
  const calls = [];
  let clock = Date.now();
  let lookups = 0;
  const receipt = await receivePayment(pool, "123456");
  clock = Date.now() + 1;
  const worker = createMercadoPagoWebhookWorker({
    pool,
    autoSchedule: false,
    fetchPayment: async () => {
      lookups += 1;
      if (lookups === 1) {
        const error = new Error("not found");
        error.status = 404;
        throw error;
      }
      return confirmedPayment({ id: "123456" });
    },
    applyPayment: (id, payment) => {
      calls.push([id]);
      return applyProviderPayment(store, id, payment, () => {});
    },
    logger: { warn: (...args) => calls.push(args), error: (...args) => calls.push(args) },
    now: () => clock
  });
  t.after(() => worker.stop());

  assert.equal(receipt.status, 200);
  assert.deepEqual(receipt.body, { received: true });
  assert.equal(receipt.queued, true);
  await worker.runBatch(1);
  let job = (await pool.query("SELECT status FROM mercadopago_webhooks WHERE payment_id = $1", ["123456"])).rows[0];
  assert.equal(job.status, "pending");
  assert.equal(job.attempts, 1);
  assert.equal(job.last_error, "payment_not_found");
  assert.equal(store.orders[0].paymentStatus, "pending");
  clock = job.next_attempt_at;
  await worker.runBatch(1);
  job = (await pool.query("SELECT status FROM mercadopago_webhooks WHERE payment_id = $1", ["123456"])).rows[0];
  assert.equal(job.status, "completed");
  assert.equal(store.orders[0].paymentStatus, "approved");
  assert.equal(lookups, 2);
});

test("pending API status leaves the order pending", async (t) => {
  const pool = new FakeWebhookPool();
  const store = createStore();
  let persistCount = 0;
  const worker = createWorker(pool, store, async () => confirmedPayment({ status: "pending" }), {
    persist: () => { persistCount += 1; }
  });
  t.after(() => worker.stop());

  assert.equal((await receivePayment(pool)).status, 200);
  await worker.wake();
  assert.equal(store.orders[0].paymentStatus, "pending");
  assert.equal(store.orders[0].providerPaymentId, paymentId);
  assert.equal(persistCount, 1);
});

test("webhook retries stop at the retry limit and enter dead letter", async (t) => {
  const pool = new FakeWebhookPool();
  let clock = 1000;
  const errors = [];
  const worker = createMercadoPagoWebhookWorker({
    pool,
    autoSchedule: false,
    now: () => clock,
    fetchPayment: async () => {
      const error = new Error("not found");
      error.status = 404;
      throw error;
    },
    applyPayment: async () => null,
    logger: { warn() {}, error: (...args) => errors.push(args) }
  });
  t.after(() => worker.stop());

  await enqueueMercadoPagoWebhook(pool, paymentId, clock);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await worker.runBatch(1);
    const job = pool.jobs.get(paymentId);
    if (job.status === "dead_letter") break;
    clock = job.next_attempt_at;
  }
  assert.equal(pool.jobs.get(paymentId).status, "dead_letter");
  assert.equal(pool.jobs.get(paymentId).attempts, 6);
  assert.equal(pool.jobs.get(paymentId).last_error, "payment_not_found");
  assert.equal(errors.length, 1);
});

test("webhook received before local provider ID persistence links the payment by external reference", async (t) => {
  const pool = new FakeWebhookPool();
  const store = createStore();
  let fetchCount = 0;
  let persistCount = 0;
  let resolvePayment;
  const apiResponse = new Promise((resolve) => { resolvePayment = resolve; });
  const worker = createWorker(pool, store, async (id) => {
    assert.equal(id, paymentId);
    fetchCount += 1;
    return apiResponse;
  }, {
    persist: () => { persistCount += 1; }
  });
  t.after(() => worker.stop());

  const receipt = await receivePayment(pool);
  assert.equal(receipt.status, 200);
  assert.deepEqual(receipt.body, { received: true });
  assert.equal(store.orders[0].paymentStatus, "pending");
  const processing = worker.wake();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fetchCount, 1);
  assert.equal(store.orders[0].paymentStatus, "pending");
  assert.equal(persistCount, 0);

  resolvePayment(confirmedPayment());
  await processing;
  assert.equal(store.orders[0].paymentStatus, "approved");
  assert.equal(store.orders[0].providerPaymentId, paymentId);
  assert.equal(persistCount, 1);
});

test("webhook is retried when its order is temporarily absent from local storage", async (t) => {
  const pool = new FakeWebhookPool();
  let clock = Date.now();
  let applyCount = 0;
  const worker = createMercadoPagoWebhookWorker({
    pool,
    autoSchedule: false,
    now: () => clock,
    fetchPayment: async () => confirmedPayment(),
    applyPayment: async () => {
      applyCount += 1;
      return applyCount === 1 ? { kind: "order_not_found" } : { paymentStatus: "approved" };
    },
    logger: { warn() {}, error() {} }
  });
  t.after(() => worker.stop());

  await enqueueMercadoPagoWebhook(pool, paymentId, clock);
  await worker.runBatch(1);
  assert.equal(pool.jobs.get(paymentId).status, "pending");
  assert.equal(pool.jobs.get(paymentId).last_error, "order_not_found");
  clock = pool.jobs.get(paymentId).next_attempt_at;
  await worker.runBatch(1);
  assert.equal(pool.jobs.get(paymentId).status, "completed");
  assert.equal(applyCount, 2);
});

test("rejected API status never approves the order", async (t) => {
  const pool = new FakeWebhookPool();
  const store = createStore();
  const worker = createWorker(pool, store, async () => confirmedPayment({ status: "rejected" }));
  t.after(() => worker.stop());

  await receivePayment(pool);
  await worker.wake();
  assert.equal(store.orders[0].paymentStatus, "rejected");
  assert.notEqual(store.orders[0].paymentStatus, "approved");
});

test("amount and order-reference mismatches are ignored without approving or persisting the order", async (t) => {
  for (const [description, overrides] of [
    ["amount mismatch", { transaction_amount: 1 }],
    ["order-reference mismatch", { external_reference: "CN-ANOTHER-ORDER" }]
  ]) {
    await t.test(description, async (subtest) => {
      const pool = new FakeWebhookPool();
      const store = createStore();
      let persistCount = 0;
      const worker = createWorker(pool, store, async () => confirmedPayment(overrides), {
        persist: () => { persistCount += 1; }
      });
      subtest.after(() => worker.stop());

      await receivePayment(pool);
      await worker.wake();
      assert.equal(store.orders[0].paymentStatus, "pending");
      assert.equal(store.orders[0].providerPaymentId, null);
      assert.equal(persistCount, 0);
      assert.equal((await pool.query("SELECT status FROM mercadopago_webhooks WHERE payment_id = $1", [paymentId])).rows[0].status, "ignored");
    });
  }
});

test("duplicate signed webhooks produce only one queue job and one order confirmation", async (t) => {
  const pool = new FakeWebhookPool();
  const store = createStore();
  let fetchCount = 0;
  let persistCount = 0;
  const worker = createWorker(pool, store, async () => {
    fetchCount += 1;
    return confirmedPayment();
  }, {
    persist: () => { persistCount += 1; }
  });
  t.after(() => worker.stop());

  assert.equal((await receivePayment(pool, paymentId, "same-request")).status, 200);
  assert.equal((await receivePayment(pool, paymentId, "same-request")).status, 200);
  assert.equal((await pool.query("SELECT COUNT(*) AS count FROM mercadopago_webhooks")).rows[0].count, 1);
  await worker.wake();
  assert.equal(store.orders[0].paymentStatus, "approved");
  assert.equal(fetchCount, 1);
  assert.equal(persistCount, 1);
});

test("webhook without a valid signature does not enqueue or change the order", async (t) => {
  const pool = new FakeWebhookPool();
  const store = createStore();
  let fetchCount = 0;
  const worker = createWorker(pool, store, async () => {
    fetchCount += 1;
    return confirmedPayment();
  });
  t.after(() => worker.stop());

  const receipt = await receivePayment(pool, paymentId, "invalid-request", "ts=1704908010,v1=invalid");
  assert.equal(receipt.status, 401);
  assert.equal(receipt.queued, false);
  assert.equal((await pool.query("SELECT COUNT(*) AS count FROM mercadopago_webhooks")).rows[0].count, 0);
  await worker.wake();
  assert.equal(fetchCount, 0);
  assert.equal(store.orders[0].paymentStatus, "pending");
});

test("API response for a different payment ID is ignored", async (t) => {
  const pool = new FakeWebhookPool();
  const store = createStore();
  let persistCount = 0;
  const worker = createWorker(pool, store, async () => confirmedPayment({ id: "123456789" }), {
    persist: () => { persistCount += 1; }
  });
  t.after(() => worker.stop());

  await enqueueMercadoPagoWebhook(pool, paymentId);
  await worker.wake();
  assert.equal(store.orders[0].paymentStatus, "pending");
  assert.equal(store.orders[0].providerPaymentId, null);
  assert.equal(persistCount, 0);
  assert.equal((await pool.query("SELECT status FROM mercadopago_webhooks WHERE payment_id = $1", [paymentId])).rows[0].status, "ignored");
});

test("temporary API failures are durably retried after a worker restart", async (t) => {
  const pool = new FakeWebhookPool();
  const store = createStore();
  const errors = [];
  let clock = 10000;
  let fetchCount = 0;
  let persistCount = 0;
  const createWorkerAtCurrentClock = () => createWorker(pool, store, async () => {
    fetchCount += 1;
    if (fetchCount === 1) {
      const error = new Error("unavailable");
      error.status = 503;
      throw error;
    }
    return confirmedPayment();
  }, {
    now: () => clock,
    persist: () => { persistCount += 1; },
    logger: { warn() {}, error: (...args) => errors.push(args) }
  });
  let worker = createWorkerAtCurrentClock();
  t.after(() => worker.stop());

  await enqueueMercadoPagoWebhook(pool, paymentId, clock);
  await worker.wake();
  const pending = (await pool.query("SELECT status, attempts, next_attempt_at, last_error FROM mercadopago_webhooks WHERE payment_id = $1", [paymentId])).rows[0];
  assert.equal(pending.status, "pending");
  assert.equal(pending.attempts, 1);
  assert.equal(pending.next_attempt_at, clock + 1000);
  assert.equal(pending.last_error, "HTTP_503");
  assert.equal(store.orders[0].paymentStatus, "pending");
  assert.equal(persistCount, 0);
  assert.equal(errors.length, 1);

  worker.stop();
  worker = createWorkerAtCurrentClock();
  clock = pending.next_attempt_at;
  await worker.wake();
  assert.equal(store.orders[0].paymentStatus, "approved");
  assert.equal(store.orders[0].providerPaymentId, paymentId);
  assert.equal(persistCount, 1);
  assert.equal(fetchCount, 2);
  const completed = (await pool.query("SELECT status, attempts FROM mercadopago_webhooks WHERE payment_id = $1", [paymentId])).rows[0];
  assert.equal(completed.status, "completed");
  assert.equal(completed.attempts, 2);
});

test("serverless Mercado Pago batches stop at their configured bound without scheduling background work", async (t) => {
  const pool = new FakeWebhookPool();
  for (const id of ["1001", "1002", "1003", "1004", "1005"]) {
    await enqueueMercadoPagoWebhook(pool, id, 1000);
  }
  const worker = createMercadoPagoWebhookWorker({
    pool,
    autoSchedule: false,
    fetchPayment: async () => {
      const error = new Error("not found");
      error.status = 404;
      throw error;
    },
    applyPayment: async () => null,
    logger: { warn() {}, error() {} },
    now: () => 1000
  });
  t.after(() => worker.stop());

  assert.equal(await worker.runBatch(2), 2);
  assert.equal([...pool.jobs.values()].filter((job) => job.status === "pending").length, 5);
  assert.equal([...pool.jobs.values()].filter((job) => job.status === "ignored").length, 0);
  assert.equal([...pool.jobs.values()].filter((job) => job.attempts === 1).length, 2);
});

test("Mercado Pago heartbeat renews a lease during a slow provider lookup", async (t) => {
  const pool = new FakeWebhookPool();
  let clock = 1000;
  let signalStarted;
  let resolveLookup;
  const started = new Promise((resolve) => { signalStarted = resolve; });
  const lookup = new Promise((resolve) => { resolveLookup = resolve; });
  const worker = createMercadoPagoWebhookWorker({
    pool,
    autoSchedule: false,
    heartbeatInterval: 2,
    now: () => clock,
    fetchPayment: async () => {
      signalStarted();
      return lookup;
    },
    applyPayment: async () => true,
    logger: { warn() {}, error() {} }
  });
  t.after(() => worker.stop());

  await enqueueMercadoPagoWebhook(pool, paymentId, clock);
  const execution = worker.runBatch(1);
  await started;
  clock = 20000;
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.ok(pool.jobs.get(paymentId).lease_until > 31000);

  clock = 32000;
  resolveLookup(confirmedPayment());
  await execution;
  assert.equal(pool.jobs.get(paymentId).status, "completed");
  assert.equal(pool.jobs.get(paymentId).attempts, 1);
});

test("an expired Mercado Pago lease cannot let an old execution overwrite a newer claim", async (t) => {
  const pool = new FakeWebhookPool();
  let clock = 1000;
  let signalStarted;
  let resolveOldLookup;
  const started = new Promise((resolve) => { signalStarted = resolve; });
  const oldLookup = new Promise((resolve) => { resolveOldLookup = resolve; });
  let applied = 0;
  const firstWorker = createMercadoPagoWebhookWorker({
    pool,
    autoSchedule: false,
    now: () => clock,
    fetchPayment: async () => {
      signalStarted();
      return oldLookup;
    },
    applyPayment: async () => { applied += 1; return true; },
    logger: { warn() {}, error() {} }
  });
  const secondWorker = createMercadoPagoWebhookWorker({
    pool,
    autoSchedule: false,
    now: () => clock,
    fetchPayment: async () => confirmedPayment(),
    applyPayment: async () => { applied += 1; return true; },
    logger: { warn() {}, error() {} }
  });
  t.after(() => {
    firstWorker.stop();
    secondWorker.stop();
  });

  await enqueueMercadoPagoWebhook(pool, paymentId, clock);
  const oldExecution = firstWorker.runBatch(1);
  await started;
  clock = 32000;
  await secondWorker.runBatch(1);
  resolveOldLookup(confirmedPayment());
  await oldExecution;

  const job = pool.jobs.get(paymentId);
  assert.equal(job.status, "completed");
  assert.equal(job.attempts, 2);
  assert.equal(applied, 1);
});
