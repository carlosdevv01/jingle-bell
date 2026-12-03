import { isPixPayment } from "./mercadopago.mjs";

const expirationGraceMs = 15 * 60 * 1000;
const retryBaseMs = 60 * 1000;
const retryMaxMs = 60 * 60 * 1000;

function matchingPayments(result, orderId) {
  const results = Array.isArray(result?.results) ? result.results : [];
  return results.filter((payment) => String(payment?.external_reference || "") === orderId);
}

export async function runMercadoPagoPaymentAttempt({
  order,
  request,
  searchByReference,
  fetchPayment,
  createPayment,
  validatePayment,
  savePayment
}) {
  const candidates = matchingPayments(
    await searchByReference(order.id),
    order.id
  );
  if (candidates.length > 1) {
    throw new Error("Multiple Mercado Pago payments use the same order reference.");
  }
  const recovered = candidates.length === 1;
  const candidateId = String(candidates[0]?.id || "");
  if (recovered && !/^\d+$/.test(candidateId)) {
    throw new Error("Mercado Pago returned an invalid payment ID for the order reference.");
  }
  const providerPayment = recovered
    ? await fetchPayment(candidateId)
    : await createPayment(request);
  const details = validatePayment(providerPayment, order);
  if (await savePayment(details) === false) {
    throw new Error("Mercado Pago payment could not be linked to the order.");
  }
  return { providerPayment, details, recovered };
}

function matchesOrder(payment, order) {
  return String(payment?.id || "").match(/^\d+$/) &&
    String(payment?.external_reference || "") === order.id &&
    payment?.currency_id === "BRL" &&
    Math.round(Number(payment?.transaction_amount) * 100) === Math.round(Number(order.total) * 100) &&
    isPixPayment(payment);
}

export async function recoverMercadoPagoOrders({
  orders,
  searchByReference,
  fetchPayment,
  savePayment,
  applyPayment,
  expireUnlinked,
  scheduleRetry,
  now = Date.now,
  logger = console
}) {
  let recovered = 0;
  let expired = 0;
  for (const order of orders) {
    try {
      let payment = null;
      if (order.providerPaymentId) {
        payment = await fetchPayment(order.providerPaymentId);
      } else {
        const candidates = matchingPayments(await searchByReference(order.id), order.id);
        if (candidates.length > 1) {
          throw new Error("Multiple Mercado Pago payments use the same order reference.");
        }
        if (candidates.length === 1) {
          const paymentId = String(candidates[0]?.id || "");
          if (!/^\d+$/.test(paymentId)) {
            throw new Error("Mercado Pago returned an invalid payment ID for the order reference.");
          }
          payment = await fetchPayment(paymentId);
        }
      }

      if (payment) {
        if (!matchesOrder(payment, order)) {
          throw new Error("Mercado Pago payment does not match the pending order.");
        }
        const transaction = payment?.point_of_interaction?.transaction_data;
        const saved = await savePayment(order.id, {
          id: String(payment.id),
          qrCode: String(transaction?.qr_code || ""),
          qrCodeBase64: String(transaction?.qr_code_base64 || ""),
          expiresAt: payment.date_of_expiration || order.paymentExpiresAt || null
        });
        if (saved === false) throw new Error("Mercado Pago payment could not be linked to the pending order.");
        const result = await applyPayment(String(payment.id), payment);
        if (!result) throw new Error("Mercado Pago payment could not be applied to the pending order.");
        recovered += 1;
        continue;
      }

      const expiry = Date.parse(order.paymentExpiresAt || "");
      if (!order.providerPaymentId &&
          Number(order.paymentReconcileAttempts) >= 2 &&
          Number.isFinite(expiry) &&
          expiry <= now() - expirationGraceMs) {
        if (await expireUnlinked(order.id, new Date(now()), expirationGraceMs)) expired += 1;
        continue;
      }

      const attempt = Number(order.paymentReconcileAttempts) || 0;
      const delay = Math.min(retryBaseMs * (2 ** Math.min(attempt, 6)), retryMaxMs);
      await scheduleRetry(order.id, new Date(now() + delay));
    } catch (error) {
      const attempt = Number(order.paymentReconcileAttempts) || 0;
      const delay = Math.min(retryBaseMs * (2 ** Math.min(attempt, 6)), retryMaxMs);
      await scheduleRetry(order.id, new Date(now() + delay));
      logger.error(
        "Mercado Pago order recovery failed:",
        order.id,
        error instanceof Error ? error.name : "UnknownError"
      );
    }
  }
  return { recovered, expired };
}
