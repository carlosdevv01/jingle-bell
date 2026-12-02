function parseJson(value, sourceKey, table, column) {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`Invalid JSON in ${sourceKey}.${table}.${column}; import stopped.`);
  }
}

function timestamp(value, sourceKey, table, column, nullable = false) {
  if ((value == null || value === "") && nullable) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) {
    throw new Error(`Invalid timestamp in ${sourceKey}.${table}.${column}; import stopped.`);
  }
  return date.toISOString();
}

function money(value, sourceKey, table, column, nullable = false) {
  if ((value == null || value === "") && nullable) return null;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0 || Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-6) {
    throw new Error(`Invalid currency amount in ${sourceKey}.${table}.${column}; import stopped.`);
  }
  return amount.toFixed(2);
}

function boolean(value) {
  return value === true || value === 1;
}

function normalizeProduct(row, sourceKey) {
  const images = parseJson(row.images_json ?? "[]", sourceKey, "products", "images_json");
  if (!Array.isArray(images)) {
    throw new Error(`Invalid image list in ${sourceKey}.products; import stopped.`);
  }
  return {
    id: String(row.id),
    name: String(row.name),
    category: String(row.category),
    description: String(row.description),
    price: money(row.price, sourceKey, "products", "price"),
    compareAt: money(row.compare_at, sourceKey, "products", "compare_at", true),
    stock: Number(row.stock),
    image: String(row.image),
    badge: String(row.badge ?? ""),
    images,
    active: row.active === undefined ? true : boolean(row.active)
  };
}

function normalizeOrder(row, sourceKey) {
  const customer = parseJson(row.customer_json, sourceKey, "orders", "customer_json");
  const address = parseJson(row.address_json, sourceKey, "orders", "address_json");
  const items = parseJson(row.items_json, sourceKey, "orders", "items_json");
  if (!Array.isArray(items)) {
    throw new Error(`Invalid item list in ${sourceKey}.orders; import stopped.`);
  }
  const normalizedItems = items.map((item) => {
    const quantity = Number(item.quantity);
    if (!Number.isInteger(quantity) || quantity <= 0) {
      throw new Error(`Invalid order item quantity in ${sourceKey}.orders; import stopped.`);
    }
    return {
      productId: item.id == null ? null : String(item.id),
      name: String(item.name ?? ""),
      quantity,
      unitPrice: money(item.unitPrice, sourceKey, "orders.items_json", "unitPrice")
    };
  });
  const payment = String(row.payment ?? "");
  const paymentProvider = /pagbank/i.test(payment)
    ? "pagbank"
    : row.provider_payment_id || row.payment_preference_id || /mercado\s*pago/i.test(payment)
      ? "mercadopago"
      : "legacy";

  return {
    id: String(row.id),
    createdAt: timestamp(row.created_at, sourceKey, "orders", "created_at"),
    status: String(row.status),
    customer,
    address,
    items,
    normalizedItems,
    subtotal: money(row.subtotal, sourceKey, "orders", "subtotal"),
    shipping: money(row.shipping, sourceKey, "orders", "shipping"),
    total: money(row.total, sourceKey, "orders", "total"),
    payment,
    paymentPending: boolean(row.payment_pending),
    trackingCode: row.tracking_code ?? null,
    privacyAcknowledged: boolean(row.privacy_acknowledged),
    discount: money(row.discount ?? 0, sourceKey, "orders", "discount"),
    couponCode: row.coupon_code ?? null,
    paymentStatus: String(row.payment_status ?? "pending"),
    paymentPreferenceId: row.payment_preference_id ?? null,
    providerPaymentId: row.provider_payment_id ?? null,
    paymentQrCode: row.payment_qr_code ?? null,
    paymentQrCodeBase64: row.payment_qr_code_base64 ?? null,
    paymentExpiresAt: timestamp(row.payment_expires_at, sourceKey, "orders", "payment_expires_at", true),
    stockReleased: row.stock_released === undefined
      ? String(row.status) === "Cancelado"
      : boolean(row.stock_released),
    paymentProvider
  };
}

function normalizeAdmin(row) {
  return {
    id: Number(row.id),
    email: String(row.email),
    salt: String(row.salt),
    hash: String(row.hash)
  };
}

function normalizeAppMigration(row, sourceKey) {
  return {
    name: String(row.name),
    completedAt: timestamp(row.completed_at, sourceKey, "app_migrations", "completed_at")
  };
}

function normalizeWebhook(row) {
  return {
    paymentId: String(row.payment_id),
    status: String(row.status),
    attempts: Number(row.attempts),
    receivedAt: Number(row.received_at),
    nextAttemptAt: Number(row.next_attempt_at),
    leaseUntil: row.lease_until == null ? null : Number(row.lease_until),
    lastError: row.last_error ?? null
  };
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  }
  return value;
}

function equal(left, right) {
  return JSON.stringify(stable(left)) === JSON.stringify(stable(right));
}

function differingFields(left, right) {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].filter((key) => !equal(left[key], right[key])).sort();
}

function mergeRows(sources, table, keyOf, normalize, { failOnConflict = false } = {}) {
  const byKey = new Map();
  const conflicts = [];
  for (const source of sources) {
    for (const row of source.rows[table]) {
      const normalized = normalize(row, source.sourceKey);
      const key = String(keyOf(normalized));
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, { value: normalized, sourceKey: source.sourceKey });
        continue;
      }
      if (equal(existing.value, normalized)) continue;
      const fields = differingFields(existing.value, normalized);
      if (failOnConflict) {
        throw new Error(`Conflicting ${table} rows share an identifier; no data was imported.`);
      }
      conflicts.push({
        sourceKey: source.sourceKey,
        tableName: table,
        rowKey: key,
        conflictFields: fields,
        rowData: row
      });
    }
  }
  return {
    rows: [...byKey.values()].map(({ value }) => value),
    conflicts
  };
}

export function buildSqliteImportPlan(snapshots, { catalogSource } = {}) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) {
    throw new Error("At least one SQLite source is required.");
  }
  const sourceKeys = new Set(snapshots.map((source) => source.sourceKey));
  if (sourceKeys.size !== snapshots.length) throw new Error("Duplicate SQLite source selected.");

  const productRowsById = new Map();
  const productConflicts = [];
  for (const source of snapshots) {
    for (const row of source.rows.products) {
      const product = normalizeProduct(row, source.sourceKey);
      const prior = productRowsById.get(product.id);
      if (!prior) {
        productRowsById.set(product.id, { product, sourceKey: source.sourceKey, row });
        continue;
      }
      if (!equal(prior.product, product)) {
        productConflicts.push({
          productId: product.id,
          firstSource: prior.sourceKey,
          secondSource: source.sourceKey,
          fields: differingFields(prior.product, product)
        });
      }
    }
  }

  if (productConflicts.length && !catalogSource) {
    return {
      ready: false,
      blockers: ["Choose --catalog-source to resolve conflicting product values without changing either SQLite file."],
      productConflicts,
      sourceSummaries: snapshots.map(({ sourceKey, rowCounts, contentSha256 }) => ({
        sourceKey,
        rowCounts,
        contentSha256
      }))
    };
  }
  if (catalogSource && !sourceKeys.has(catalogSource)) {
    throw new Error("The catalog source must be one of the selected SQLite sources.");
  }

  const canonicalSource = catalogSource || snapshots[0].sourceKey;
  const orderedSources = [
    ...snapshots.filter((source) => source.sourceKey === canonicalSource),
    ...snapshots.filter((source) => source.sourceKey !== canonicalSource)
  ];

  const products = new Map();
  const conflicts = [];
  for (const source of orderedSources) {
    for (const row of source.rows.products) {
      const product = normalizeProduct(row, source.sourceKey);
      const existing = products.get(product.id);
      if (!existing) {
        products.set(product.id, product);
      } else if (!equal(existing, product)) {
        conflicts.push({
          sourceKey: source.sourceKey,
          tableName: "products",
          rowKey: product.id,
          conflictFields: differingFields(existing, product),
          rowData: row
        });
      }
    }
  }

  const orders = mergeRows(orderedSources, "orders", (order) => order.id, normalizeOrder, { failOnConflict: true });
  const paymentOwners = new Map();
  for (const order of orders.rows) {
    if (!order.providerPaymentId) continue;
    const key = `${order.paymentProvider}\u0000${order.providerPaymentId}`;
    const priorOrderId = paymentOwners.get(key);
    if (priorOrderId && priorOrderId !== order.id) {
      throw new Error("Multiple orders reference the same provider payment; no data was imported.");
    }
    paymentOwners.set(key, order.id);
  }
  const admins = mergeRows(orderedSources, "admins", (admin) => admin.id, normalizeAdmin);
  const appMigrations = mergeRows(
    orderedSources,
    "app_migrations",
    (migration) => migration.name,
    normalizeAppMigration
  );
  const webhooks = mergeRows(
    orderedSources,
    "mercadopago_webhooks",
    (webhook) => webhook.paymentId,
    normalizeWebhook
  );

  conflicts.push(...admins.conflicts, ...appMigrations.conflicts, ...webhooks.conflicts);
  return {
    ready: true,
    canonicalSource,
    sources: snapshots,
    products: [...products.values()],
    orders: orders.rows,
    admins: admins.rows,
    appMigrations: appMigrations.rows,
    webhooks: webhooks.rows,
    conflicts,
    productConflicts,
    sourceSummaries: snapshots.map(({ sourceKey, rowCounts, contentSha256 }) => ({
      sourceKey,
      rowCounts,
      contentSha256
    }))
  };
}

export async function applySqliteImportPlan(client, plan) {
  if (!plan.ready) throw new Error(plan.blockers.join(" "));
  await client.query("BEGIN");
  try {
    const sourceKeys = plan.sources.map((source) => source.sourceKey);
    const existing = await client.query(
      "SELECT source_key, content_sha256 FROM sqlite_migration_sources WHERE source_key = ANY($1::text[])",
      [sourceKeys]
    );
    if (existing.rowCount) {
      const unchanged = existing.rows.length === sourceKeys.length &&
        existing.rows.every((row) =>
          plan.sources.some((source) =>
            source.sourceKey === row.source_key && source.contentSha256 === row.content_sha256
          )
        );
      if (!unchanged) {
        throw new Error("A SQLite source was previously imported or changed; refusing a partial or overwrite import.");
      }
      await client.query("COMMIT");
      return { imported: false, alreadyImported: true };
    }

    for (const product of plan.products) {
      await client.query(
        `INSERT INTO products
          (id, name, category, description, price, compare_at, stock, image, badge, images_json, active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)`,
        [
          product.id, product.name, product.category, product.description, product.price,
          product.compareAt, product.stock, product.image, product.badge,
          JSON.stringify(product.images), product.active
        ]
      );
    }

    for (const order of plan.orders) {
      await client.query(
        `INSERT INTO orders
          (id, created_at, status, customer_json, address_json, items_json, subtotal, shipping, total,
           payment, payment_pending, tracking_code, privacy_acknowledged, discount, coupon_code,
           payment_status, payment_preference_id, provider_payment_id, payment_qr_code,
           payment_qr_code_base64, payment_expires_at, stock_released, payment_provider)
         VALUES
          ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7, $8, $9,
           $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)`,
        [
          order.id, order.createdAt, order.status, JSON.stringify(order.customer),
          JSON.stringify(order.address), JSON.stringify(order.items), order.subtotal,
          order.shipping, order.total, order.payment, order.paymentPending,
          order.trackingCode, order.privacyAcknowledged, order.discount,
          order.couponCode, order.paymentStatus, order.paymentPreferenceId,
          order.providerPaymentId, order.paymentQrCode, order.paymentQrCodeBase64,
          order.paymentExpiresAt, order.stockReleased, order.paymentProvider
        ]
      );
      for (const [lineNumber, item] of order.normalizedItems.entries()) {
        await client.query(
          `INSERT INTO order_items (order_id, line_number, product_id, name, quantity, unit_price)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [order.id, lineNumber, item.productId, item.name, item.quantity, item.unitPrice]
        );
      }
    }

    for (const admin of plan.admins) {
      await client.query(
        "INSERT INTO admins (id, email, salt, hash) VALUES ($1, $2, $3, $4)",
        [admin.id, admin.email, admin.salt, admin.hash]
      );
    }

    for (const migration of plan.appMigrations) {
      await client.query(
        "INSERT INTO app_migrations (name, completed_at) VALUES ($1, $2)",
        [migration.name, migration.completedAt]
      );
    }

    for (const webhook of plan.webhooks) {
      await client.query(
        `INSERT INTO mercadopago_webhooks
          (payment_id, status, attempts, received_at, next_attempt_at, lease_until, last_error)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          webhook.paymentId, webhook.status, webhook.attempts, webhook.receivedAt,
          webhook.nextAttemptAt, webhook.leaseUntil, webhook.lastError
        ]
      );
    }

    for (const conflict of plan.conflicts) {
      await client.query(
        `INSERT INTO sqlite_migration_conflicts
          (source_key, table_name, row_key, conflict_fields, row_data)
         VALUES ($1, $2, $3, $4::jsonb, $5::jsonb)`,
        [
          conflict.sourceKey, conflict.tableName, conflict.rowKey,
          JSON.stringify(conflict.conflictFields), JSON.stringify(conflict.rowData)
        ]
      );
    }

    for (const source of plan.sources) {
      await client.query(
        `INSERT INTO sqlite_migration_sources (source_key, content_sha256, row_counts)
         VALUES ($1, $2, $3::jsonb)`,
        [source.sourceKey, source.contentSha256, JSON.stringify(source.rowCounts)]
      );
    }
    await client.query("COMMIT");
    return { imported: true, alreadyImported: false };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
