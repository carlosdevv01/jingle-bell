import { isPixPayment, isSupportedPayment } from "./mercadopago.mjs";

export function getOrderPaymentProvider(order) {
  if (["mercadopago", "pagbank", "legacy"].includes(order?.paymentProvider)) return order.paymentProvider;
  const payment = String(order?.payment || "");
  if (/pagbank/i.test(payment)) return "pagbank";
  if (/mercado\s*pago/i.test(payment) || order?.paymentPreferenceId || order?.providerPaymentId) return "mercadopago";
  return "legacy";
}

export function applyProviderPayment(store, paymentId, providerPayment, persistStore) {
  const orderId = String(providerPayment.external_reference || "");
  const order = store.orders.find((candidate) => candidate.id === orderId);
  if (!order || getOrderPaymentProvider(order) === "pagbank" || String(providerPayment.id) !== paymentId) return null;
  if (order.providerPaymentId && order.providerPaymentId !== paymentId) return null;
  if (store.orders.some((candidate) => candidate.id !== order.id && candidate.providerPaymentId === paymentId)) return null;
  if (order.paymentPreferenceId) {
    if (!isSupportedPayment(providerPayment) ||
      String(providerPayment.preference_id || "") !== String(order.paymentPreferenceId)) return null;
  } else if (!isPixPayment(providerPayment)) {
    return null;
  }
  if (providerPayment.currency_id !== "BRL" || Math.round(Number(providerPayment.transaction_amount) * 100) !== Math.round(order.total * 100)) return null;

  const providerStatus = String(providerPayment.status || "");
  const paymentStatus = providerStatus === "cancelled" && String(providerPayment.status_detail || "").toLowerCase().includes("expired")
    ? "expired"
    : providerStatus;
  if (!["pending", "approved", "authorized", "in_process", "in_mediation", "rejected", "cancelled", "expired", "refunded", "charged_back"].includes(paymentStatus)) return null;
  if (order.paymentStatus === "approved" && !["refunded", "charged_back"].includes(paymentStatus)) {
    return { orderId: order.id, paymentStatus: order.paymentStatus, total: order.total, provider: "mercadopago" };
  }
  if (["refunded", "charged_back"].includes(order.paymentStatus) && paymentStatus !== order.paymentStatus) {
    return { orderId: order.id, paymentStatus: order.paymentStatus, total: order.total, provider: "mercadopago" };
  }
  if (["rejected", "cancelled", "expired"].includes(order.paymentStatus) && order.paymentStatus !== paymentStatus) {
    return { orderId: order.id, paymentStatus: order.paymentStatus, total: order.total, provider: "mercadopago" };
  }
  if (order.providerPaymentId === paymentId && order.paymentStatus === paymentStatus) {
    return { orderId: order.id, paymentStatus: order.paymentStatus, total: order.total, provider: "mercadopago" };
  }
  order.providerPaymentId = paymentId;
  order.paymentStatus = paymentStatus;
  order.payment = isPixPayment(providerPayment) ? "Pix via Mercado Pago" : "Dinheiro em conta via Mercado Pago";
  if (["rejected", "cancelled", "expired"].includes(paymentStatus) && !order.stockReleased) {
    for (const item of order.items) {
      const product = store.products.find((candidate) => candidate.id === item.id);
      if (product) product.stock += item.quantity;
    }
    order.stockReleased = true;
    order.status = "Cancelado";
  }
  persistStore(store);
  return { orderId: order.id, paymentStatus: order.paymentStatus, total: order.total, provider: "mercadopago" };
}
