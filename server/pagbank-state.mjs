import { getOrderPaymentProvider } from "./payment-state.mjs";

export function applyPagBankOrder(store, providerOrder, persistStore) {
  const orderId = String(providerOrder.reference_id || "");
  const order = store.orders.find((candidate) => candidate.id === orderId);
  if (!order || getOrderPaymentProvider(order) !== "pagbank") return null;
  if (String(providerOrder.id || "") !== order.providerPaymentId) return null;
  if (store.orders.some((candidate) => candidate.id !== order.id && candidate.providerPaymentId === providerOrder.id)) return null;

  const charges = Array.isArray(providerOrder.charges) ? providerOrder.charges : [];
  const charge = charges.find((item) => item?.payment_method?.type === "PIX");
  if (!charge ||
      charge.amount?.currency !== "BRL" ||
      Number(charge.amount.value) !== Math.round(Number(order.total) * 100)) return null;

  const statuses = {
    PAID: "approved",
    WAITING: "pending",
    DECLINED: "rejected",
    CANCELED: "cancelled",
    CANCELLED: "cancelled",
    EXPIRED: "expired",
    AUTHORIZED: "authorized",
    IN_ANALYSIS: "in_process",
    IN_DISPUTE: "in_mediation",
    REFUNDED: "refunded",
    CHARGEBACK: "charged_back",
    CHARGED_BACK: "charged_back"
  };
  const providerStatus = String(charge.status || "").trim().toUpperCase();
  const paymentStatus = statuses[providerStatus];
  if (!paymentStatus) {
    return {
      orderId: order.id,
      paymentStatus: order.paymentStatus,
      providerStatus,
      total: order.total,
      provider: "pagbank"
    };
  }

  if (order.paymentStatus === "approved" &&
      !["approved", "refunded", "charged_back"].includes(paymentStatus)) {
    return {
      orderId: order.id,
      paymentStatus: order.paymentStatus,
      providerStatus,
      total: order.total,
      provider: "pagbank"
    };
  }
  if (["refunded", "charged_back"].includes(order.paymentStatus) && order.paymentStatus !== paymentStatus) {
    return {
      orderId: order.id,
      paymentStatus: order.paymentStatus,
      providerStatus,
      total: order.total,
      provider: "pagbank"
    };
  }
  if (["rejected", "cancelled", "expired"].includes(order.paymentStatus) && order.paymentStatus !== paymentStatus) {
    return {
      orderId: order.id,
      paymentStatus: order.paymentStatus,
      providerStatus,
      total: order.total,
      provider: "pagbank"
    };
  }
  if (["authorized", "in_process", "in_mediation"].includes(order.paymentStatus) && paymentStatus === "pending") {
    return {
      orderId: order.id,
      paymentStatus: order.paymentStatus,
      providerStatus,
      total: order.total,
      provider: "pagbank"
    };
  }
  if (order.paymentStatus === paymentStatus) {
    return {
      orderId: order.id,
      paymentStatus: order.paymentStatus,
      providerStatus,
      total: order.total,
      provider: "pagbank"
    };
  }

  order.paymentStatus = paymentStatus;
  if (paymentStatus === "approved" && order.status === "Aguardando pagamento") {
    order.status = "Em separação";
  }
  if (["rejected", "cancelled", "expired"].includes(paymentStatus) && !order.stockReleased) {
    for (const item of order.items) {
      const product = store.products.find((candidate) => candidate.id === item.id);
      if (product) product.stock += item.quantity;
    }
    order.stockReleased = true;
    order.status = "Cancelado";
  }
  persistStore(store);
  return {
    orderId: order.id,
    paymentStatus: order.paymentStatus,
    providerStatus,
    total: order.total,
    provider: "pagbank"
  };
}
