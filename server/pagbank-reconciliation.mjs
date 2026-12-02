import { decryptPagBankRequest } from "./pagbank-request-crypto.mjs";
import {
  fetchPagBankOrder,
  fetchPagBankQrImage,
  getPagBankPixDetails,
  submitPagBankPixRequest
} from "./pagbank.mjs";
import {
  applyPagBankOrder,
  claimPagBankReconciliation,
  finishPagBankReconciliation,
  getOrder,
  markPagBankAttemptIndeterminate,
  savePagBankPayment,
  savePagBankQrImage
} from "./postgres-store.mjs";

const leaseDurationMs = 30000;
const retryBaseMs = 5000;
const retryMaxMs = 15 * 60 * 1000;
const pollIntervalMs = 15000;
const reconcileIntervalMs = 5 * 60 * 1000;
const terminalStatuses = new Set(["approved", "rejected", "cancelled", "expired", "refunded", "charged_back"]);

function retryDelay(attempt) {
  return Math.min(retryBaseMs * (2 ** Math.min(Math.max(attempt - 1, 0), 8)), retryMaxMs);
}

export async function reconcilePagBankOrder(candidate, {
  pool,
  config,
  encryptionKey,
  fetchImpl = fetch,
  now = Date.now
}) {
  if (!config || !encryptionKey) throw new Error("PagBank reconciliation configuration is incomplete.");
  const body = decryptPagBankRequest(candidate.encryptedPayload, encryptionKey);
  const request = {
    idempotencyKey: candidate.idempotencyKey,
    body,
    expirationDate: new Date(candidate.expirationDate).toISOString()
  };
  const order = { id: candidate.orderId, total: candidate.total };
  let providerOrderId = candidate.providerPaymentId;
  if (!providerOrderId) {
    const creationResponse = await submitPagBankPixRequest(request, order, config, { fetchImpl });
    const createdDetails = getPagBankPixDetails(creationResponse, order, config, request.expirationDate);
    const savedCreation = await savePagBankPayment(pool, candidate.orderId, {
      ...createdDetails,
      qrCodeBase64: null
    });
    if (!savedCreation) throw new Error("PagBank reconciliation could not persist the created order.");
    providerOrderId = createdDetails.id;
  }
  const providerOrder = await fetchPagBankOrder(providerOrderId, config, { fetchImpl });
  const details = getPagBankPixDetails(providerOrder, order, config, request.expirationDate);
  const saved = await savePagBankPayment(pool, candidate.orderId, {
    ...details,
    qrCodeBase64: null
  });
  if (!saved) throw new Error("PagBank reconciliation could not persist the provider order.");

  await applyPagBankOrder(pool, providerOrder);
  const current = await getOrder(pool, candidate.orderId);
  if (!current) throw new Error("PagBank reconciliation order disappeared.");

  if (current.paymentStatus === "pending" && details.qrCode && details.qrImageUrl) {
    const qrCodeBase64 = await fetchPagBankQrImage(details.qrImageUrl, config, { fetchImpl });
    await savePagBankQrImage(pool, candidate.orderId, qrCodeBase64);
  }
  const nextAttemptAt = terminalStatuses.has(current.paymentStatus)
    ? null
    : new Date(now() + reconcileIntervalMs);
  await finishPagBankReconciliation(pool, candidate.orderId, nextAttemptAt);
  return { orderId: candidate.orderId, paymentStatus: current.paymentStatus };
}

export function createPagBankReconciliationWorker({
  pool,
  getConfig,
  getEncryptionKey,
  logger = console,
  now = Date.now,
  fetchImpl = fetch,
  pollInterval = pollIntervalMs,
  autoSchedule = true
}) {
  let running = false;
  let stopped = false;
  let timer = null;

  async function drain(limit = Infinity) {
    if (running || stopped) return 0;
    running = true;
    let processed = 0;
    try {
      while (!stopped && processed < limit) {
        const claimedAt = now();
        const candidate = await claimPagBankReconciliation(
          pool,
          new Date(claimedAt),
          new Date(claimedAt + leaseDurationMs)
        );
        if (!candidate) break;
        try {
          await reconcilePagBankOrder(candidate, {
            pool,
            config: getConfig(),
            encryptionKey: getEncryptionKey(),
            fetchImpl,
            now
          });
        } catch (error) {
          const nextAttemptAt = new Date(now() + retryDelay(candidate.attempts));
          if (candidate.providerPaymentId) {
            await finishPagBankReconciliation(pool, candidate.orderId, nextAttemptAt);
          } else {
            await markPagBankAttemptIndeterminate(pool, candidate.orderId, nextAttemptAt, { countAttempt: false });
          }
          logger.error(
            "PagBank reconciliation failed; retry scheduled:",
            error instanceof Error ? error.name : "UnknownError"
          );
        }
        processed += 1;
      }
    } finally {
      running = false;
      if (autoSchedule) schedule();
    }
    return processed;
  }

  function schedule() {
    if (stopped || !autoSchedule || timer) return;
    timer = setTimeout(() => {
      timer = null;
      void drain().catch((error) => {
        logger.error("PagBank reconciliation worker failed:", error instanceof Error ? error.name : "UnknownError");
        schedule();
      });
    }, pollInterval);
  }

  return {
    async wake() {
      if (timer) clearTimeout(timer);
      timer = null;
      return drain();
    },
    async runBatch(limit = 3) {
      const boundedLimit = Math.min(Math.max(Math.trunc(Number(limit) || 3), 1), 10);
      return drain(boundedLimit);
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    }
  };
}
