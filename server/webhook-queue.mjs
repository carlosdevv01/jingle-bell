import { verifyMercadoPagoWebhook } from "./mercadopago.mjs";
import { createLeaseHeartbeat } from "./lease-heartbeat.mjs";

const leaseDurationMs = 30000;
const retryBaseMs = 1000;
const retryMaxMs = 60000;
const maxAttempts = 6;

export async function enqueueMercadoPagoWebhook(pool, paymentId, now = Date.now()) {
  await pool.query(`
    INSERT INTO mercadopago_webhooks
      (payment_id, status, attempts, received_at, next_attempt_at)
    VALUES ($1, 'pending', 0, $2, $2)
    ON CONFLICT (payment_id) DO UPDATE SET
      status = 'pending',
      next_attempt_at = EXCLUDED.next_attempt_at,
      lease_until = NULL,
      last_error = NULL
    WHERE mercadopago_webhooks.status = 'ignored'
  `, [paymentId, now]);
}

export async function receiveMercadoPagoWebhook({ signature, requestId, dataId, type, secret, enqueue }) {
  if (!verifyMercadoPagoWebhook({ signature, requestId, dataId, secret })) {
    return { status: 401, body: { error: "Assinatura do webhook inválida." }, queued: false };
  }
  if (type !== "payment" || !/^\d+$/.test(dataId)) {
    return { status: 200, body: { received: true, ignored: true }, queued: false };
  }
  await enqueue(dataId);
  return { status: 200, body: { received: true }, queued: true };
}

function providerStatus(error) {
  const status = Number(error?.status ?? error?.statusCode ?? error?.response?.status);
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}

export function createMercadoPagoWebhookWorker({
  pool,
  fetchPayment,
  applyPayment,
  logger = console,
  now = Date.now,
  heartbeatInterval = 10000,
  autoSchedule = true
}) {
  let running = false;
  let stopped = false;
  let timer = null;

  async function nextAttempt() {
    const result = await pool.query(`
      SELECT MIN(CASE
        WHEN status = 'pending' THEN next_attempt_at
        ELSE COALESCE(lease_until, $1::bigint + $2::bigint)
      END) AS next_at
      FROM mercadopago_webhooks
      WHERE status IN ('pending', 'processing')
    `, [now(), leaseDurationMs]);
    return result.rows[0]?.next_at == null ? null : Number(result.rows[0].next_at);
  }

  async function scheduleNext() {
    if (stopped || !autoSchedule) return;
    const nextAt = await nextAttempt();
    if (nextAt == null || stopped) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void drain().catch((error) => {
        logger.error("Mercado Pago webhook worker failed:", error instanceof Error ? error.name : "UnknownError");
        void scheduleNext();
      });
    }, Math.max(0, nextAt - now()));
  }

  async function updateJob(paymentId, leaseAttempt, status, extra = {}) {
    const result = await pool.query(
      `UPDATE mercadopago_webhooks
       SET status = $2, lease_until = NULL,
           next_attempt_at = COALESCE($3, next_attempt_at),
           last_error = $4
       WHERE payment_id = $1 AND status = 'processing'
         AND attempts = $5 AND lease_until > $6`,
      [paymentId, status, extra.nextAttemptAt ?? null, extra.lastError ?? null, leaseAttempt, now()]
    );
    return result.rowCount === 1;
  }

  async function retryJob(paymentId, attempt, errorCode) {
    const deadLetter = attempt >= maxAttempts;
    const delay = Math.min(retryBaseMs * (2 ** Math.min(Math.max(attempt - 1, 0), 6)), retryMaxMs);
    const updated = await updateJob(paymentId, attempt, deadLetter ? "dead_letter" : "pending", {
      nextAttemptAt: deadLetter ? null : now() + delay,
      lastError: errorCode
    });
    if (!updated) return;
    if (deadLetter) {
      logger.error("Mercado Pago webhook moved to dead letter after retry limit:", paymentId, errorCode);
    } else if (errorCode.startsWith("HTTP_") || errorCode === "PROVIDER_ERROR") {
      logger.error("Mercado Pago webhook retry scheduled after provider failure:", paymentId, errorCode);
    } else {
      logger.warn("Mercado Pago webhook retry scheduled:", paymentId, errorCode);
    }
  }

  async function processJob(job) {
    const lease = createLeaseHeartbeat({
      interval: heartbeatInterval,
      renew: async () => {
        const renewedAt = now();
        const result = await pool.query(
          `UPDATE mercadopago_webhooks
           SET lease_until = $4
           WHERE payment_id = $1 AND status = 'processing'
             AND attempts = $2 AND lease_until > $3
           RETURNING payment_id`,
          [job.payment_id, Number(job.attempts), renewedAt, renewedAt + leaseDurationMs]
        );
        return result.rowCount === 1;
      },
      onError: (error) => logger.error(
        "Mercado Pago webhook lease renewal failed:",
        error instanceof Error ? error.name : "UnknownError"
      )
    });
    try {
      const payment = await fetchPayment(job.payment_id);
      if (!await lease.assertOwned()) {
        logger.warn("Mercado Pago webhook stopped after losing its lease:", job.payment_id);
        return;
      }
      const result = await applyPayment(job.payment_id, payment, job);
      if (result?.kind === "lease_lost" || result?.kind === "completed" || result?.kind === "ignored") {
        if (result.kind === "lease_lost") {
          logger.warn("Mercado Pago webhook stopped after losing its lease:", job.payment_id);
        } else if (result.kind === "ignored") {
          logger.warn("Mercado Pago webhook payment does not match an order:", job.payment_id);
        }
        return;
      }
      if (result?.kind === "order_not_found") {
        await retryJob(job.payment_id, Number(job.attempts), "order_not_found");
        return;
      }
      if (!result) {
        const updated = await updateJob(job.payment_id, Number(job.attempts), "ignored", {
          lastError: "payment_mismatch"
        });
        if (updated) logger.warn("Mercado Pago webhook payment does not match an order:", job.payment_id);
        return;
      }
      await updateJob(job.payment_id, Number(job.attempts), "completed");
    } catch (error) {
      if (!await lease.assertOwned()) {
        logger.warn("Mercado Pago webhook stopped after losing its lease:", job.payment_id);
        return;
      }
      const status = providerStatus(error);
      if (status === 404) {
        await retryJob(job.payment_id, Number(job.attempts), "payment_not_found");
        return;
      }

      const errorCode = status ? `HTTP_${status}` : "PROVIDER_ERROR";
      await retryJob(job.payment_id, Number(job.attempts), errorCode);
    } finally {
      await lease.stop();
    }
  }

  async function claimNextJob() {
    const claimedAt = now();
    const leaseUntil = claimedAt + leaseDurationMs;
    const result = await pool.query(`
      WITH candidate AS (
        SELECT payment_id
        FROM mercadopago_webhooks
        WHERE (status = 'pending' AND next_attempt_at <= $1)
           OR (status = 'processing' AND (lease_until IS NULL OR lease_until <= $1))
        ORDER BY received_at
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      UPDATE mercadopago_webhooks AS webhook
      SET status = 'processing', attempts = webhook.attempts + 1, lease_until = $2
      FROM candidate
      WHERE webhook.payment_id = candidate.payment_id
      RETURNING webhook.payment_id, webhook.attempts
    `, [claimedAt, leaseUntil]);
    return result.rows[0] || null;
  }

  async function drain(limit = Infinity) {
    if (running || stopped) return 0;
    running = true;
    let processed = 0;
    try {
      while (!stopped && processed < limit) {
        const job = await claimNextJob();
        if (!job) break;
        await processJob(job);
        processed += 1;
      }
    } finally {
      running = false;
      await scheduleNext();
    }
    return processed;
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
