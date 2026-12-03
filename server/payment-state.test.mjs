import assert from "node:assert/strict";
import test from "node:test";
import { applyProviderPayment, getOrderPaymentProvider } from "./payment-state.mjs";

function payment(status, overrides = {}) {
  return {
    id: "987654321",
    external_reference: "CN-12345678",
    currency_id: "BRL",
    transaction_amount: 20,
    payment_method_id: "pix",
    payment_type_id: "bank_transfer",
    status,
    ...overrides
  };
}

function order(overrides = {}) {
  return {
    id: "CN-12345678",
    payment: "Pix via Mercado Pago",
    paymentProvider: "mercadopago",
    total: 20,
    paymentStatus: "pending",
    providerPaymentId: null,
    status: "Aguardando pagamento",
    stockReleased: false,
    items: [{ id: "produto-1", quantity: 2 }],
    ...overrides
  };
}

function storeWith(orderRecord = order()) {
  return {
    orders: [orderRecord],
    products: [{ id: "produto-1", stock: 3 }]
  };
}

test("Mercado Pago status changes require the matching order and PIX method", () => {
  const store = storeWith();
  const pending = applyProviderPayment(store, "987654321", payment("pending"), () => {});
  assert.equal(pending.paymentStatus, "pending");
  assert.equal(applyProviderPayment(store, "987654321", payment("approved", {
    payment_method_id: "visa",
    payment_type_id: "credit_card"
  }), () => {}), null);
  assert.equal(store.orders[0].paymentStatus, "pending");
  assert.equal(store.orders[0].providerPaymentId, "987654321");
  assert.equal(store.products[0].stock, 3);
});

test("approved PIX confirms payment without changing order status or reserved stock", () => {
  const store = storeWith();
  let persisted = 0;
  const result = applyProviderPayment(store, "987654321", payment("approved"), () => { persisted += 1; });

  assert.equal(result.paymentStatus, "approved");
  assert.equal(store.orders[0].status, "Aguardando pagamento");
  assert.equal(store.orders[0].stockReleased, false);
  assert.equal(store.products[0].stock, 3);
  assert.equal(persisted, 1);
});

test("rejected and expired PIX release reserved stock exactly once", () => {
  for (const [providerPayment, expectedStatus] of [
    [payment("rejected"), "rejected"],
    [payment("cancelled", { status_detail: "expired" }), "expired"]
  ]) {
    const store = storeWith();
    let persisted = 0;
    const first = applyProviderPayment(store, "987654321", providerPayment, () => { persisted += 1; });
    const duplicate = applyProviderPayment(store, "987654321", providerPayment, () => { persisted += 1; });

    assert.equal(first.paymentStatus, expectedStatus);
    assert.equal(duplicate.paymentStatus, expectedStatus);
    assert.equal(store.orders[0].status, "Cancelado");
    assert.equal(store.orders[0].stockReleased, true);
    assert.equal(store.products[0].stock, 5);
    assert.equal(persisted, 1);
  }
});

test("historical PagBank orders retain their provider and cannot be changed by Mercado Pago", () => {
  for (const paymentProvider of ["pagbank", "legacy"]) {
    const historicalOrder = order({
      payment: "Pix via PagBank",
      paymentProvider
    });
    const store = storeWith(historicalOrder);
    assert.equal(getOrderPaymentProvider(historicalOrder), "pagbank");
    assert.equal(applyProviderPayment(store, "987654321", payment("approved"), () => {}), null);
    assert.equal(historicalOrder.paymentProvider, paymentProvider);
    assert.equal(historicalOrder.paymentStatus, "pending");
  }
});
