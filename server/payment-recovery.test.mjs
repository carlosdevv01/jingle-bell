import assert from "node:assert/strict";
import test from "node:test";
import { runMercadoPagoPaymentAttempt, recoverMercadoPagoOrders } from "./payment-recovery.mjs";

const order = {
  id: "CN-ORDER-00000001",
  total: 25,
  paymentExpiresAt: "2026-12-04T00:00:00.000Z",
  paymentReconcileAttempts: 0,
  providerPaymentId: null
};

function providerPayment(overrides = {}) {
  return {
    id: "987654321",
    external_reference: order.id,
    currency_id: "BRL",
    transaction_amount: 25,
    payment_method_id: "pix",
    payment_type_id: "bank_transfer",
    status: "pending",
    date_of_expiration: order.paymentExpiresAt,
    point_of_interaction: { transaction_data: { qr_code: "copy", qr_code_base64: "image" } },
    ...overrides
  };
}

test("lost creation response recovers the already-created payment by reference without creating again", async () => {
  const payment = providerPayment();
  let created = 0;
  let saved = 0;
  const outcome = await runMercadoPagoPaymentAttempt({
    order,
    request: { body: { external_reference: order.id } },
    searchByReference: async (reference) => ({
      results: [{ ...payment, external_reference: reference }]
    }),
    fetchPayment: async (id) => {
      assert.equal(id, payment.id);
      return payment;
    },
    createPayment: async () => { created += 1; },
    validatePayment: (candidate) => candidate,
    savePayment: async () => { saved += 1; }
  });
  assert.equal(outcome.recovered, true);
  assert.equal(outcome.providerPayment.id, payment.id);
  assert.equal(created, 0);
  assert.equal(saved, 1);
});

test("database failure after provider creation leaves a retry able to recover by reference", async () => {
  const payment = providerPayment();
  let providerHasPayment = false;
  let createCount = 0;
  let saveCount = 0;
  const dependencies = {
    order,
    request: { idempotencyKey: order.id, body: { external_reference: order.id } },
    searchByReference: async () => ({ results: providerHasPayment ? [payment] : [] }),
    fetchPayment: async () => payment,
    createPayment: async (request) => {
      createCount += 1;
      assert.equal(request.idempotencyKey, order.id);
      providerHasPayment = true;
      return payment;
    },
    validatePayment: (candidate) => candidate,
    savePayment: async () => {
      saveCount += 1;
      if (saveCount === 1) throw new Error("database unavailable");
    }
  };

  await assert.rejects(runMercadoPagoPaymentAttempt(dependencies), /database unavailable/);
  const retried = await runMercadoPagoPaymentAttempt(dependencies);
  assert.equal(retried.recovered, true);
  assert.equal(createCount, 1);
  assert.equal(saveCount, 2);
});

test("every retry passes the same idempotency key and byte-equivalent payload", async () => {
  const request = {
    idempotencyKey: order.id,
    body: {
      transaction_amount: 25,
      external_reference: order.id,
      date_of_expiration: order.paymentExpiresAt,
      payment_method_id: "pix"
    }
  };
  const calls = [];
  const makeAttempt = () => runMercadoPagoPaymentAttempt({
    order,
    request: structuredClone(request),
    searchByReference: async () => ({ results: [] }),
    fetchPayment: async () => null,
    createPayment: async (attempt) => {
      calls.push(attempt);
      return providerPayment();
    },
    validatePayment: (payment) => payment,
    savePayment: async () => {}
  });
  await makeAttempt();
  await makeAttempt();
  assert.equal(calls[0].idempotencyKey, calls[1].idempotencyKey);
  assert.deepEqual(calls[0].body, calls[1].body);
});

test("scheduled recovery finds unlinked provider payments and saves their IDs", async () => {
  const saved = [];
  const applied = [];
  const result = await recoverMercadoPagoOrders({
    orders: [order],
    searchByReference: async () => ({ results: [providerPayment()] }),
    fetchPayment: async () => providerPayment(),
    savePayment: async (...args) => saved.push(args),
    applyPayment: async (...args) => { applied.push(args); return { paymentStatus: "pending" }; },
    expireUnlinked: async () => false,
    scheduleRetry: async () => assert.fail("successful recovery should not reschedule")
  });
  assert.deepEqual(result, { recovered: 1, expired: 0 });
  assert.equal(saved[0][0], order.id);
  assert.equal(saved[0][1].id, providerPayment().id);
  assert.equal(applied[0][0], providerPayment().id);
});

test("scheduled recovery does not expire an order while provider lookup is unavailable", async () => {
  let expired = 0;
  let retries = 0;
  const errors = [];
  const oldOrder = {
    ...order,
    paymentExpiresAt: "2026-12-01T00:00:00.000Z",
    paymentReconcileAttempts: 4
  };
  const result = await recoverMercadoPagoOrders({
    orders: [oldOrder],
    searchByReference: async () => { throw new Error("temporarily unavailable"); },
    fetchPayment: async () => null,
    savePayment: async () => {},
    applyPayment: async () => null,
    expireUnlinked: async () => { expired += 1; return true; },
    scheduleRetry: async () => { retries += 1; },
    now: () => Date.parse("2026-12-05T00:00:00.000Z"),
    logger: { error: (...args) => errors.push(args) }
  });
  assert.deepEqual(result, { recovered: 0, expired: 0 });
  assert.equal(expired, 0);
  assert.equal(retries, 1);
  assert.equal(errors.length, 1);
});

test("confirmed expiry releases stock once after provider lookup returns no payment", async () => {
  let releases = 0;
  let alreadyReleased = false;
  const oldOrder = {
    ...order,
    paymentExpiresAt: "2026-12-01T00:00:00.000Z",
    paymentReconcileAttempts: 4
  };
  const run = () => recoverMercadoPagoOrders({
    orders: [oldOrder],
    searchByReference: async () => ({ results: [] }),
    fetchPayment: async () => null,
    savePayment: async () => {},
    applyPayment: async () => null,
    expireUnlinked: async () => {
      if (alreadyReleased) return false;
      alreadyReleased = true;
      releases += 1;
      return true;
    },
    scheduleRetry: async () => assert.fail("expired order should not be rescheduled"),
    now: () => Date.parse("2026-12-05T00:00:00.000Z")
  });
  await run();
  await run();
  assert.equal(releases, 1);
});

test("multiple payments with one external reference are not selected automatically", async () => {
  let created = 0;
  await assert.rejects(runMercadoPagoPaymentAttempt({
    order,
    request: { body: { external_reference: order.id } },
    searchByReference: async () => ({ results: [providerPayment(), providerPayment({ id: "987654322" })] }),
    fetchPayment: async () => providerPayment(),
    createPayment: async () => { created += 1; },
    validatePayment: (payment) => payment,
    savePayment: async () => {}
  }), /Multiple Mercado Pago payments/);
  assert.equal(created, 0);
});
