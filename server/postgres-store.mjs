import { applyPagBankOrder as applyPagBankOrderState } from "./pagbank-state.mjs";
import { applyProviderPayment } from "./payment-state.mjs";

export const REQUIRED_RUNTIME_MIGRATION = "005_serverless_admin_auth";

const orderColumns = `
  id, created_at, status, customer_json, address_json, items_json,
  subtotal, shipping, total, payment, payment_pending, tracking_code,
  privacy_acknowledged, discount, coupon_code, payment_status,
  payment_preference_id, provider_payment_id, payment_qr_code,
  payment_qr_code_base64, payment_expires_at, stock_released, payment_provider
`;

function mapProduct(row) {
  const imageList = Array.isArray(row.images_json) ? row.images_json : [];
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    description: row.description,
    price: Number(row.price),
    compareAt: row.compare_at == null ? null : Number(row.compare_at),
    stock: row.stock,
    image: row.image,
    images: imageList.length ? imageList : [row.image],
    active: row.active,
    badge: row.badge
  };
}

function mapOrder(row) {
  return {
    id: row.id,
    createdAt: new Date(row.created_at).toISOString(),
    status: row.status,
    customer: row.customer_json,
    address: row.address_json,
    items: row.items_json,
    subtotal: Number(row.subtotal),
    shipping: Number(row.shipping),
    total: Number(row.total),
    payment: row.payment,
    paymentPendingConfiguration: row.payment_pending,
    trackingCode: row.tracking_code,
    privacyAcknowledged: row.privacy_acknowledged,
    discount: Number(row.discount),
    couponCode: row.coupon_code,
    paymentStatus: row.payment_status,
    paymentPreferenceId: row.payment_preference_id,
    providerPaymentId: row.provider_payment_id,
    paymentQrCode: row.payment_qr_code,
    paymentQrCodeBase64: row.payment_qr_code_base64,
    paymentExpiresAt: row.payment_expires_at == null ? null : new Date(row.payment_expires_at).toISOString(),
    stockReleased: row.stock_released,
    paymentProvider: row.payment_provider
  };
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

class CheckoutConflictError extends Error {
  constructor(result) {
    super("Checkout idempotency key was reused with different content.");
    this.result = result;
  }
}

async function transaction(pool, operation) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function findOrder(executor, orderId, forUpdate = false, includePagBankRequest = false) {
  const result = await executor.query(
    `SELECT ${orderColumns}${includePagBankRequest ? ", pagbank_request_payload" : ""}
     FROM orders WHERE id = $1${forUpdate ? " FOR UPDATE" : ""}`,
    [orderId]
  );
  if (!result.rows[0]) return null;
  return {
    ...mapOrder(result.rows[0]),
    ...(includePagBankRequest ? { encryptedCheckoutPayload: result.rows[0].pagbank_request_payload } : {})
  };
}

async function loadOrderItems(executor, orderId) {
  const result = await executor.query(
    `SELECT line_number, product_id, name, quantity, unit_price
     FROM order_items WHERE order_id = $1 ORDER BY line_number`,
    [orderId]
  );
  return result.rows;
}

async function adjustOrderStock(client, orderId, direction) {
  const items = await loadOrderItems(client, orderId);
  const quantities = new Map();
  for (const item of items) {
    if (item.product_id == null) continue;
    quantities.set(item.product_id, (quantities.get(item.product_id) || 0) + item.quantity);
  }
  const ids = [...quantities.keys()].sort();
  if (!ids.length) return { ok: true };

  const products = await client.query(
    "SELECT id, stock FROM products WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE",
    [ids]
  );
  const byId = new Map(products.rows.map((product) => [product.id, product]));
  for (const id of ids) {
    const product = byId.get(id);
    if (!product) {
      return { ok: false, error: "Um produto vinculado ao pedido não existe mais no catálogo." };
    }
    if (direction < 0 && product.stock < quantities.get(id)) {
      const item = items.find((candidate) => candidate.product_id === id);
      return { ok: false, error: `Estoque insuficiente para reabrir o pedido (${item?.name || id}).` };
    }
  }

  for (const id of ids) {
    const quantity = quantities.get(id);
    const result = direction > 0
      ? await client.query("UPDATE products SET stock = stock + $2 WHERE id = $1 RETURNING id", [id, quantity])
      : await client.query(
        "UPDATE products SET stock = stock - $2 WHERE id = $1 AND stock >= $2 RETURNING id",
        [id, quantity]
      );
    if (!result.rowCount) {
      throw new Error("The locked product stock changed during an order stock update.");
    }
  }
  return { ok: true };
}

function matchesCheckout(existing, proposed) {
  if (
    existing.customer?.name !== proposed.customer.name ||
    existing.customer?.email !== proposed.customer.email ||
    existing.customer?.phone !== proposed.customer.phone ||
    canonicalJson(existing.address) !== canonicalJson(proposed.address) ||
    Math.round(existing.total * 100) !== Math.round(proposed.total * 100) ||
    Math.round(existing.subtotal * 100) !== Math.round(proposed.subtotal * 100) ||
    Math.round(existing.shipping * 100) !== Math.round(proposed.shipping * 100) ||
    Math.round(existing.discount * 100) !== Math.round(proposed.discount * 100) ||
    existing.couponCode !== proposed.couponCode ||
    existing.paymentProvider !== "pagbank"
  ) return false;
  const savedItems = Array.isArray(existing.items) ? existing.items : [];
  return savedItems.length === proposed.items.length &&
    proposed.items.every((item) => savedItems.some((saved) =>
      saved.id === item.id &&
      saved.quantity === item.quantity &&
      Math.round(Number(saved.unitPrice) * 100) === Math.round(item.unitPrice * 100)
    ));
}

async function useExistingCheckout(client, existing, proposed) {
  if (!matchesCheckout(existing, proposed)) return { kind: "conflict" };
  return {
    kind: "existing",
    order: existing,
    encryptedPayload: existing.encryptedCheckoutPayload,
    needsPayment: existing.paymentStatus === "pending" &&
      (!existing.providerPaymentId || !existing.paymentQrCode || !existing.paymentQrCodeBase64)
  };
}

async function applyMercadoPagoPaymentOnClient(client, paymentId, providerPayment) {
  const orderId = String(providerPayment.external_reference || "");
  const current = await findOrder(client, orderId, true);
  if (!current) return null;
  if (current.paymentProvider === "pagbank" || String(providerPayment.id) !== paymentId) return null;
  const duplicate = await client.query(
    `SELECT id FROM orders
     WHERE payment_provider = 'mercadopago' AND provider_payment_id = $1 AND id <> $2`,
    [paymentId, current.id]
  );
  if (duplicate.rowCount) return null;

  const store = { products: [], orders: [{ ...current }] };
  const result = applyProviderPayment(store, paymentId, providerPayment, () => {});
  if (!result) return null;
  const updated = store.orders[0];
  if (
    current.providerPaymentId === updated.providerPaymentId &&
    current.paymentStatus === updated.paymentStatus &&
    current.payment === updated.payment &&
    current.status === updated.status &&
    current.stockReleased === updated.stockReleased
  ) return result;

  if (!current.stockReleased && updated.stockReleased) {
    const stock = await adjustOrderStock(client, current.id, 1);
    if (!stock.ok) throw new Error(stock.error);
  }
  await client.query(
    `UPDATE orders
     SET provider_payment_id = $2, payment_status = $3, payment = $4,
         status = $5, stock_released = $6
     WHERE id = $1`,
    [current.id, updated.providerPaymentId, updated.paymentStatus, updated.payment, updated.status, updated.stockReleased]
  );
  return result;
}

async function applyPagBankOrderOnClient(client, providerOrder) {
  const orderId = String(providerOrder.reference_id || "");
  const current = await findOrder(client, orderId, true);
  if (!current) return null;
  const duplicate = await client.query(
    `SELECT id FROM orders
     WHERE payment_provider = 'pagbank' AND provider_payment_id = $1 AND id <> $2`,
    [String(providerOrder.id || ""), current.id]
  );
  if (duplicate.rowCount) return null;
  const charge = Array.isArray(providerOrder.charges)
    ? providerOrder.charges.find((item) => item?.payment_method?.type === "PIX")
    : null;
  if (current.paymentProvider === "pagbank" &&
      current.providerPaymentId === String(providerOrder.id || "") &&
      charge?.amount?.currency === "BRL" &&
      Number(charge.amount.value) === Math.round(current.total * 100)) {
    await client.query(
      `UPDATE orders
       SET pagbank_provider_status = $2
       WHERE id = $1 AND payment_provider = 'pagbank' AND provider_payment_id = $3`,
      [current.id, String(charge.status || "").trim().toUpperCase(), String(providerOrder.id)]
    );
  }

  const store = { products: [], orders: [{ ...current }] };
  const result = applyPagBankOrderState(store, providerOrder, () => {});
  if (!result) return null;
  const updated = store.orders[0];
  if (
    current.paymentStatus === updated.paymentStatus &&
    current.status === updated.status &&
    current.stockReleased === updated.stockReleased
  ) {
    await client.query(
      `UPDATE orders
       SET pagbank_reconcile_next_at = CASE
         WHEN payment_status IN ('approved', 'rejected', 'cancelled', 'canceled', 'expired', 'refunded', 'charged_back')
         THEN NULL ELSE NOW() + INTERVAL '5 minutes' END
       WHERE id = $1 AND payment_provider = 'pagbank'`,
      [current.id]
    );
    return result;
  }

  if (!current.stockReleased && updated.stockReleased) {
    const stock = await adjustOrderStock(client, current.id, 1);
    if (!stock.ok) throw new Error(stock.error);
  }
  await client.query(
    `UPDATE orders
     SET payment_status = $2, status = $3, stock_released = $4,
         pagbank_reconcile_next_at = CASE
           WHEN $2 IN ('approved', 'rejected', 'cancelled', 'canceled', 'expired', 'refunded', 'charged_back')
           THEN NULL ELSE NOW() + INTERVAL '5 minutes' END
     WHERE id = $1`,
    [current.id, updated.paymentStatus, updated.status, updated.stockReleased]
  );
  return result;
}

export async function assertRuntimeDatabase(pool) {
  const migrations = await pool.query(
    "SELECT version FROM schema_migrations WHERE version = $1",
    [REQUIRED_RUNTIME_MIGRATION]
  );
  if (!migrations.rowCount) {
    throw new Error(`PostgreSQL schema is not ready. Run npm run db:migrate -- --apply (missing ${REQUIRED_RUNTIME_MIGRATION}).`);
  }
  const products = await pool.query("SELECT COUNT(*)::int AS count FROM products");
  if (products.rows[0]?.count === 0) {
    throw new Error("PostgreSQL contains no catalog products; refusing to seed or fall back to SQLite.");
  }
}

export async function getProducts(pool, { activeOnly = false } = {}) {
  const result = await pool.query(
    `SELECT id, name, category, description, price, compare_at, stock,
            image, badge, images_json, active
     FROM products${activeOnly ? " WHERE active = TRUE" : ""}
     ORDER BY name, id`
  );
  return result.rows.map(mapProduct);
}

export async function getOrder(pool, orderId) {
  const row = await findOrder(pool, orderId);
  return row;
}

export async function getAdmin(pool) {
  const result = await pool.query("SELECT email, salt, hash FROM admins WHERE id = 1");
  return result.rows[0] || null;
}

export async function getAdminData(pool) {
  const [products, orderRows, customerRows] = await Promise.all([
    getProducts(pool, { activeOnly: true }),
    pool.query(`SELECT ${orderColumns} FROM orders ORDER BY created_at DESC`),
    pool.query("SELECT email, name, phone FROM customers ORDER BY email")
  ]);
  return {
    products,
    orders: orderRows.rows.map(mapOrder),
    customers: customerRows.rows
  };
}

export async function createAdmin(pool, admin) {
  const result = await pool.query(
    `INSERT INTO admins (id, email, salt, hash)
     VALUES (1, $1, $2, $3)
     ON CONFLICT (id) DO NOTHING
     RETURNING id`,
    [admin.email, admin.salt, admin.hash]
  );
  return result.rowCount === 1;
}

export async function createAdminSession(pool, tokenHash, expiresAt) {
  await pool.query(
    `INSERT INTO admin_sessions (token_hash, expires_at)
     VALUES ($1, $2)
     ON CONFLICT (token_hash) DO UPDATE SET
       expires_at = EXCLUDED.expires_at,
       last_seen_at = NOW()`,
    [tokenHash, expiresAt]
  );
}

export async function refreshAdminSession(pool, tokenHash, now, expiresAt) {
  const result = await pool.query(
    `UPDATE admin_sessions
     SET expires_at = $3, last_seen_at = $2
     WHERE token_hash = $1 AND expires_at > $2
     RETURNING token_hash`,
    [tokenHash, now, expiresAt]
  );
  return result.rowCount === 1;
}

export async function deleteAdminSession(pool, tokenHash) {
  await pool.query("DELETE FROM admin_sessions WHERE token_hash = $1", [tokenHash]);
}

export async function getAdminLoginAttempt(pool, ipHash, now) {
  const result = await pool.query(
    `SELECT attempts, window_started_at, blocked_until
     FROM admin_login_attempts
     WHERE ip_hash = $1`,
    [ipHash]
  );
  const row = result.rows[0];
  if (!row) return null;
  const windowStartedAt = new Date(row.window_started_at).getTime();
  if (!Number.isFinite(windowStartedAt) || now - windowStartedAt >= 15 * 60 * 1000) return null;
  return {
    attempts: Number(row.attempts),
    blockedUntil: row.blocked_until == null ? null : new Date(row.blocked_until).getTime()
  };
}

export async function reserveAdminLoginAttempt(pool, ipHash, now) {
  return transaction(pool, async (client) => {
    await client.query(
      `INSERT INTO admin_login_attempts (ip_hash, window_started_at, attempts)
       VALUES ($1, $2, 0)
       ON CONFLICT (ip_hash) DO NOTHING`,
      [ipHash, now]
    );
    const result = await client.query(
      `SELECT attempts, window_started_at
       FROM admin_login_attempts
       WHERE ip_hash = $1
       FOR UPDATE`,
      [ipHash]
    );
    const current = result.rows[0];
    const windowStartedAt = new Date(current.window_started_at).getTime();
    const windowExpired = !Number.isFinite(windowStartedAt) || now - windowStartedAt >= 15 * 60 * 1000;
    if (!windowExpired && Number(current.attempts) >= 8) {
      const blockedUntil = current.blocked_until == null
        ? new Date(windowStartedAt + 15 * 60 * 1000)
        : new Date(current.blocked_until);
      return {
        attempts: Number(current.attempts),
        blockedUntil: blockedUntil.getTime(),
        blocked: true
      };
    }
    const next = {
      windowStartedAt: windowExpired ? now : windowStartedAt,
      attempts: windowExpired ? 1 : Number(current.attempts) + 1
    };
    const blockedUntil = next.attempts >= 8
      ? new Date(next.windowStartedAt + 15 * 60 * 1000)
      : null;
    await client.query(
      `UPDATE admin_login_attempts
       SET window_started_at = $2, attempts = $3, blocked_until = $4, updated_at = NOW()
       WHERE ip_hash = $1`,
      [ipHash, new Date(next.windowStartedAt), next.attempts, blockedUntil]
    );
    return { attempts: next.attempts, blockedUntil: blockedUntil?.getTime() ?? null, blocked: false };
  });
}

export async function clearAdminLoginAttempts(pool, ipHash) {
  await pool.query("DELETE FROM admin_login_attempts WHERE ip_hash = $1", [ipHash]);
}

export async function cleanupExpiredAdminData(pool, now = new Date(), batchSize = 100) {
  const limit = Math.min(Math.max(Math.trunc(Number(batchSize) || 100), 1), 100);
  const sessions = await pool.query(`
    WITH expired AS (
      SELECT ctid
      FROM admin_sessions
      WHERE expires_at <= $1
      ORDER BY expires_at
      LIMIT $2
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM admin_sessions AS session
    USING expired
    WHERE session.ctid = expired.ctid
  `, [now, limit]);
  const attempts = await pool.query(`
    WITH expired AS (
      SELECT ctid
      FROM admin_login_attempts
      WHERE window_started_at <= $1::timestamptz - INTERVAL '15 minutes'
        AND (blocked_until IS NULL OR blocked_until <= $1)
      ORDER BY updated_at
      LIMIT $2
      FOR UPDATE SKIP LOCKED
    )
    DELETE FROM admin_login_attempts AS attempt
    USING expired
    WHERE attempt.ctid = expired.ctid
  `, [now, limit]);
  return { sessions: sessions.rowCount || 0, attempts: attempts.rowCount || 0 };
}

export async function upsertProduct(pool, product) {
  const result = await pool.query(
    `INSERT INTO products
       (id, name, category, description, price, compare_at, stock, image, badge, images_json, active)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)
     ON CONFLICT (id) DO UPDATE SET
       name = EXCLUDED.name, category = EXCLUDED.category, description = EXCLUDED.description,
       price = EXCLUDED.price, compare_at = EXCLUDED.compare_at, stock = EXCLUDED.stock,
       image = EXCLUDED.image, badge = EXCLUDED.badge, images_json = EXCLUDED.images_json,
       active = EXCLUDED.active
     RETURNING id, name, category, description, price, compare_at, stock,
               image, badge, images_json, active`,
    [
      product.id, product.name, product.category, product.description, product.price,
      product.compareAt, product.stock, product.image, product.badge,
      JSON.stringify(product.images), product.active
    ]
  );
  return mapProduct(result.rows[0]);
}

export async function reserveCheckout(pool, order, pagBankRequest = null) {
  try {
    return await transaction(pool, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [order.id]);
      const existing = await findOrder(client, order.id, true, true);
      if (existing) {
        const result = await useExistingCheckout(client, existing, order);
        if (result.kind === "conflict") throw new CheckoutConflictError(result);
        return result;
      }

      const ids = order.items.map((item) => item.id).sort();
      const products = await client.query(
        `SELECT id, price, stock, active
         FROM products WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE`,
        [ids]
      );
      const byId = new Map(products.rows.map((product) => [product.id, product]));
      for (const item of order.items) {
        const product = byId.get(item.id);
        if (!product || !product.active || product.stock < item.quantity) return { kind: "stock_changed" };
        if (Math.round(Number(product.price) * 100) !== Math.round(item.unitPrice * 100)) {
          return { kind: "price_changed" };
        }
      }

      for (const item of order.items) {
        const update = await client.query(
          `UPDATE products SET stock = stock - $2
           WHERE id = $1 AND active = TRUE AND stock >= $2
           RETURNING id`,
          [item.id, item.quantity]
        );
        if (!update.rowCount) throw new Error("The locked product stock changed during checkout reservation.");
      }

      await client.query(
        `INSERT INTO orders
          (id, created_at, status, customer_json, address_json, items_json,
           subtotal, shipping, total, payment, payment_pending, tracking_code,
           privacy_acknowledged, discount, coupon_code, payment_status,
           payment_preference_id, provider_payment_id, payment_qr_code,
           payment_qr_code_base64, payment_expires_at, stock_released, payment_provider,
           payment_idempotency_key, pagbank_request_payload, pagbank_creation_status,
           stock_reservation_expires_at, pagbank_reconcile_next_at)
         VALUES
          ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7, $8, $9, $10,
           $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, 'pagbank',
           $23, $24::jsonb, $25, $26, $27)`,
        [
          order.id, order.createdAt, order.status, JSON.stringify(order.customer),
          JSON.stringify(order.address), JSON.stringify(order.items), order.subtotal,
          order.shipping, order.total, order.payment, order.paymentPendingConfiguration,
          order.trackingCode, order.privacyAcknowledged, order.discount, order.couponCode,
          order.paymentStatus, order.paymentPreferenceId, order.providerPaymentId,
          order.paymentQrCode, order.paymentQrCodeBase64, order.paymentExpiresAt,
          order.stockReleased,
          pagBankRequest?.idempotencyKey ?? null,
          pagBankRequest ? JSON.stringify(pagBankRequest.encryptedPayload) : null,
          pagBankRequest ? "prepared" : null,
          pagBankRequest?.reservationExpiresAt ?? null,
          pagBankRequest?.nextAttemptAt ?? null
        ]
      );
      for (const [lineNumber, item] of order.items.entries()) {
        await client.query(
          `INSERT INTO order_items (order_id, line_number, product_id, name, quantity, unit_price)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [order.id, lineNumber, item.id, item.name, item.quantity, item.unitPrice]
        );
      }
      return { kind: "created", needsPayment: true, order: mapOrder({
        ...order,
        created_at: order.createdAt,
        payment_provider: "pagbank",
        payment_pending: order.paymentPendingConfiguration,
        customer_json: order.customer,
        address_json: order.address,
        items_json: order.items,
        tracking_code: order.trackingCode,
        privacy_acknowledged: order.privacyAcknowledged,
        coupon_code: order.couponCode,
        payment_status: order.paymentStatus,
        payment_preference_id: order.paymentPreferenceId,
        provider_payment_id: order.providerPaymentId,
        payment_qr_code: order.paymentQrCode,
        payment_qr_code_base64: order.paymentQrCodeBase64,
        payment_expires_at: order.paymentExpiresAt,
        stock_released: order.stockReleased
      }) };
    });
  } catch (error) {
    if (error instanceof CheckoutConflictError) return error.result;
    throw error;
  }
}

export async function persistPagBankRequest(pool, orderId, {
  idempotencyKey,
  encryptedPayload,
  expirationDate
}) {
  return transaction(pool, async (client) => {
    const result = await client.query(
      `SELECT payment_provider, payment_status, stock_released,
              payment_idempotency_key, pagbank_request_payload, provider_payment_id,
              payment_expires_at, stock_reservation_expires_at
       FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId]
    );
    const row = result.rows[0];
    if (!row || row.payment_provider !== "pagbank" || row.payment_status !== "pending" || row.stock_released) {
      return { kind: "conflict" };
    }
    if (row.pagbank_request_payload) {
      if (row.payment_idempotency_key !== idempotencyKey) return { kind: "conflict" };
      return {
        kind: "existing",
        idempotencyKey: row.payment_idempotency_key,
        encryptedPayload: row.pagbank_request_payload,
        providerPaymentId: row.provider_payment_id,
        expirationDate: row.payment_expires_at?.toISOString?.() || row.payment_expires_at,
        reservationExpiresAt: row.stock_reservation_expires_at?.toISOString?.() || row.stock_reservation_expires_at
      };
    }
    await client.query(
      `UPDATE orders
       SET payment_idempotency_key = $2,
           pagbank_request_payload = $3::jsonb,
           payment_expires_at = $4,
           stock_reservation_expires_at = $4,
           pagbank_creation_status = 'prepared',
           pagbank_reconcile_next_at = NOW() + INTERVAL '1 minute'
       WHERE id = $1`,
      [orderId, idempotencyKey, JSON.stringify(encryptedPayload), expirationDate]
    );
    return {
      kind: "created",
      idempotencyKey,
      encryptedPayload,
      providerPaymentId: null,
      expirationDate,
      reservationExpiresAt: expirationDate
    };
  });
}

export async function claimPagBankCheckout(pool, orderId, now, leaseUntil) {
  const result = await pool.query(
    `UPDATE orders
     SET pagbank_reconcile_lease_until = $3,
         pagbank_reconcile_attempts = pagbank_reconcile_attempts + 1
     WHERE id = $1 AND payment_provider = 'pagbank'
       AND payment_status = 'pending' AND stock_released = FALSE
       AND payment_idempotency_key IS NOT NULL AND pagbank_request_payload IS NOT NULL
       AND (provider_payment_id IS NOT NULL OR pagbank_creation_status = 'prepared'
            OR pagbank_reconcile_next_at <= $2)
       AND (pagbank_reconcile_lease_until IS NULL OR pagbank_reconcile_lease_until <= $2)
     RETURNING pagbank_reconcile_attempts`,
    [orderId, now, leaseUntil]
  );
  return result.rows[0]?.pagbank_reconcile_attempts ?? null;
}

export async function renewPagBankReconciliation(pool, orderId, leaseAttempt, now, leaseUntil) {
  const result = await pool.query(
    `UPDATE orders
     SET pagbank_reconcile_lease_until = $4
     WHERE id = $1 AND pagbank_reconcile_attempts = $2
       AND pagbank_reconcile_lease_until > $3
       AND payment_provider = 'pagbank' AND payment_status IN ('pending', 'authorized', 'in_process', 'in_mediation')
     RETURNING id`,
    [orderId, leaseAttempt, now, leaseUntil]
  );
  return result.rowCount === 1;
}

export async function markPagBankAttemptIndeterminate(pool, orderId, retryAt, {
  countAttempt = true,
  leaseAttempt = null
} = {}) {
  const leaseCondition = leaseAttempt == null
    ? ""
    : "AND pagbank_reconcile_attempts = $4 AND pagbank_reconcile_lease_until > NOW()";
  const values = [orderId, retryAt, countAttempt ? 1 : 0];
  if (leaseAttempt != null) values.push(leaseAttempt);
  const result = await pool.query(
    `UPDATE orders
     SET pagbank_creation_status = 'indeterminate',
         pagbank_reconcile_next_at = $2,
         pagbank_reconcile_lease_until = NULL,
         pagbank_reconcile_attempts = pagbank_reconcile_attempts + $3
     WHERE id = $1 AND payment_provider = 'pagbank' AND payment_status = 'pending'
       ${leaseCondition}
     RETURNING id`,
    values
  );
  return result.rowCount === 1;
}

export async function claimPagBankReconciliation(pool, now, leaseUntil) {
  const result = await pool.query(`
    WITH candidate AS (
      SELECT id
      FROM orders
      WHERE payment_provider = 'pagbank'
        AND payment_status IN ('pending', 'authorized', 'in_process', 'in_mediation')
        AND stock_released = FALSE
        AND payment_idempotency_key IS NOT NULL
        AND pagbank_request_payload IS NOT NULL
        AND pagbank_reconcile_next_at <= $1
        AND (pagbank_reconcile_lease_until IS NULL OR pagbank_reconcile_lease_until <= $1)
      ORDER BY pagbank_reconcile_next_at, created_at
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    UPDATE orders AS order_row
    SET pagbank_reconcile_lease_until = $2,
        pagbank_reconcile_attempts = order_row.pagbank_reconcile_attempts + 1
    FROM candidate
    WHERE order_row.id = candidate.id
    RETURNING order_row.id, order_row.provider_payment_id,
              order_row.payment_idempotency_key, order_row.pagbank_request_payload,
              order_row.payment_expires_at, order_row.pagbank_reconcile_attempts,
              order_row.total, order_row.payment_status
  `, [now, leaseUntil]);
  const row = result.rows[0];
  if (!row) return null;
  return {
    orderId: row.id,
    providerPaymentId: row.provider_payment_id,
    idempotencyKey: row.payment_idempotency_key,
    encryptedPayload: row.pagbank_request_payload,
    expirationDate: row.payment_expires_at?.toISOString?.() || row.payment_expires_at,
    attempts: row.pagbank_reconcile_attempts,
    total: Number(row.total),
    paymentStatus: row.payment_status
  };
}

export async function finishPagBankReconciliation(pool, orderId, nextAttemptAt, { leaseAttempt = null } = {}) {
  const leaseCondition = leaseAttempt == null
    ? ""
    : "AND pagbank_reconcile_attempts = $3 AND pagbank_reconcile_lease_until > NOW()";
  const values = leaseAttempt == null
    ? [orderId, nextAttemptAt]
    : [orderId, nextAttemptAt, leaseAttempt];
  const result = await pool.query(
    `UPDATE orders
     SET pagbank_reconcile_lease_until = NULL,
         pagbank_reconcile_next_at = $2
     WHERE id = $1 AND payment_provider = 'pagbank'
       ${leaseCondition}
     RETURNING id`,
    values
  );
  return result.rowCount === 1;
}

async function lockPagBankLease(client, orderId, leaseAttempt) {
  const lease = await client.query(
    `SELECT id
     FROM orders
     WHERE id = $1 AND payment_provider = 'pagbank'
       AND pagbank_reconcile_attempts = $2 AND pagbank_reconcile_lease_until > NOW()
     FOR UPDATE`,
    [orderId, leaseAttempt]
  );
  return lease.rowCount === 1;
}

export async function savePagBankPayment(pool, orderId, pix, { leaseAttempt = null } = {}) {
  return transaction(pool, async (client) => {
    if (leaseAttempt != null && !await lockPagBankLease(client, orderId, leaseAttempt)) return false;
    const order = await findOrder(client, orderId, true);
    if (!order || order.paymentProvider !== "pagbank" ||
        (order.providerPaymentId && order.providerPaymentId !== pix.id)) return false;
    const leaseCondition = leaseAttempt == null
      ? ""
      : "AND pagbank_reconcile_attempts = $6 AND pagbank_reconcile_lease_until > NOW()";
    const values = [orderId, pix.id, pix.providerStatus, pix.qrCode, pix.qrCodeBase64];
    if (leaseAttempt != null) values.push(leaseAttempt);
    const result = await client.query(
      `UPDATE orders
       SET provider_payment_id = $2,
           payment_qr_code = COALESCE($4, payment_qr_code),
           payment_qr_code_base64 = COALESCE($5, payment_qr_code_base64),
           pagbank_provider_status = $3,
           pagbank_creation_status = 'created',
           pagbank_reconcile_next_at = NOW() + INTERVAL '5 minutes'
       WHERE id = $1 AND payment_provider = 'pagbank'
           AND (provider_payment_id IS NULL OR provider_payment_id = $2)
           ${leaseCondition}`,
      values
    );
    return result.rowCount === 1;
  });
}

export async function savePagBankQrImage(pool, orderId, qrCodeBase64, { leaseAttempt = null } = {}) {
  const leaseCondition = leaseAttempt == null
    ? ""
    : "AND pagbank_reconcile_attempts = $3 AND pagbank_reconcile_lease_until > NOW()";
  const values = [orderId, qrCodeBase64];
  if (leaseAttempt != null) values.push(leaseAttempt);
  const result = await pool.query(
    `UPDATE orders
     SET payment_qr_code_base64 = $2
     WHERE id = $1 AND payment_provider = 'pagbank' AND provider_payment_id IS NOT NULL
       ${leaseCondition}`,
    values
  );
  return result.rowCount === 1;
}

export async function applyMercadoPagoPayment(pool, paymentId, providerPayment) {
  return transaction(pool, (client) => applyMercadoPagoPaymentOnClient(client, paymentId, providerPayment));
}

export async function applyMercadoPagoWebhookPayment(pool, paymentId, providerPayment, leaseAttempt, now = Date.now()) {
  return transaction(pool, async (client) => {
    const lease = await client.query(
      `SELECT payment_id
       FROM mercadopago_webhooks
       WHERE payment_id = $1 AND status = 'processing'
         AND attempts = $2 AND lease_until > $3
       FOR UPDATE`,
      [paymentId, leaseAttempt, now]
    );
    if (!lease.rowCount) return { kind: "lease_lost" };

    const result = await applyMercadoPagoPaymentOnClient(client, paymentId, providerPayment);
    if (!result) {
      await client.query(
        `UPDATE mercadopago_webhooks
         SET status = 'ignored', lease_until = NULL, last_error = 'payment_mismatch'
         WHERE payment_id = $1 AND attempts = $2`,
        [paymentId, leaseAttempt]
      );
      return { kind: "ignored" };
    }

    await client.query(
      `UPDATE mercadopago_webhooks
       SET status = 'completed', lease_until = NULL, last_error = NULL
       WHERE payment_id = $1 AND attempts = $2`,
      [paymentId, leaseAttempt]
    );
    return { kind: "completed", result };
  });
}

export async function applyPagBankOrder(pool, providerOrder, { leaseAttempt = null } = {}) {
  return transaction(pool, async (client) => {
    const orderId = String(providerOrder.reference_id || "");
    if (leaseAttempt != null && !await lockPagBankLease(client, orderId, leaseAttempt)) return null;
    return applyPagBankOrderOnClient(client, providerOrder);
  });
}

export async function recordPagBankWebhook(pool, {
  notificationHash,
  notifiedOrderId,
  providerOrder
}) {
  return transaction(pool, async (client) => {
    const inserted = await client.query(
      `INSERT INTO pagbank_webhooks (notification_sha256, provider_order_id, status)
       VALUES ($1, $2, 'received')
       ON CONFLICT (notification_sha256) DO NOTHING
       RETURNING notification_sha256`,
      [notificationHash, notifiedOrderId]
    );
    if (!inserted.rowCount) {
      const result = String(providerOrder.id || "") === notifiedOrderId
        ? await applyPagBankOrderOnClient(client, providerOrder)
        : null;
      return { duplicate: true, received: true, result };
    }

    let status = "ignored";
    let result = null;
    if (String(providerOrder.id || "") === notifiedOrderId) {
      result = await applyPagBankOrderOnClient(client, providerOrder);
      if (result) status = "processed";
    }
    await client.query(
      `UPDATE pagbank_webhooks
       SET status = $2, processed_at = NOW()
       WHERE notification_sha256 = $1`,
      [notificationHash, status]
    );
    return { duplicate: false, received: true, result };
  });
}

export async function updateOrderStatus(pool, orderId, status, trackingCode) {
  return transaction(pool, async (client) => {
    const order = await findOrder(client, orderId, true);
    if (!order) return { error: { status: 404, message: "Pedido não encontrado." } };

    const providerName = order.paymentProvider === "pagbank" ? "PagBank" : "Mercado Pago";
    if (["Em separação", "Enviado", "Entregue"].includes(status) && order.paymentStatus !== "approved") {
      return { error: { status: 409, message: `O pagamento precisa ser aprovado pelo ${providerName} antes de preparar o pedido.` } };
    }
    if (status === "Cancelado" && order.paymentStatus === "approved") {
      return { error: { status: 409, message: `O pagamento foi aprovado. Faça o estorno no ${providerName} antes de cancelar o pedido.` } };
    }
    if (order.status !== "Cancelado" && status === "Cancelado" &&
        ["pending", "authorized", "in_process", "in_mediation"].includes(order.paymentStatus)) {
      return { error: { status: 409, message: `A cobrança ainda pode ser paga. Aguarde o cancelamento ou vencimento confirmado pelo ${providerName} antes de liberar o estoque.` } };
    }
    if (status === "Cancelado" && ["Enviado", "Entregue"].includes(order.status)) {
      return { error: { status: 409, message: "Pedidos enviados ou entregues não podem ser cancelados pelo painel." } };
    }

    let stockReleased = order.stockReleased;
    if (order.status !== "Cancelado" && status === "Cancelado" &&
        order.status !== "Enviado" && order.status !== "Entregue" && !order.stockReleased) {
      const adjusted = await adjustOrderStock(client, order.id, 1);
      if (!adjusted.ok) return { error: { status: 409, message: adjusted.error } };
      stockReleased = true;
    } else if (order.status === "Cancelado" && status !== "Cancelado") {
      const adjusted = await adjustOrderStock(client, order.id, -1);
      if (!adjusted.ok) return { error: { status: 409, message: adjusted.error } };
      stockReleased = false;
    }

    await client.query(
      `UPDATE orders SET status = $2, tracking_code = $3, stock_released = $4 WHERE id = $1`,
      [order.id, status, trackingCode, stockReleased]
    );
    return { order: { ...order, status, trackingCode, stockReleased } };
  });
}
