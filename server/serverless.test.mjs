import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { Readable } from "node:stream";
import test from "node:test";
import { createApplication } from "./server.mjs";
import { sendInitializationError } from "./vercel-runtime.mjs";

test("Vercel initialization errors log safe diagnostics without exposing raw messages", () => {
  const originalError = console.error;
  const logged = [];
  console.error = (...values) => logged.push(values);
  const responses = [];
  const makeResponse = () => ({
    headersSent: false,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
    },
    end(body) {
      this.body = body;
      responses.push(this);
    }
  });

  try {
    const databaseError = new Error("Could not connect to postgresql://admin:secret@db.example/test");
    databaseError.code = "ECONNREFUSED";
    sendInitializationError(makeResponse(), databaseError);
    sendInitializationError(
      makeResponse(),
      new Error("PostgreSQL schema is not ready. Run npm run db:migrate -- --apply (missing 006_payment_recovery_and_rate_limits).")
    );
  } finally {
    console.error = originalError;
  }

  assert.equal(responses.length, 2);
  assert.ok(responses.every((response) => response.status === 503));
  assert.deepEqual(JSON.parse(logged[0][1]), { name: "Error", code: "ECONNREFUSED" });
  assert.deepEqual(JSON.parse(logged[1][1]), {
    name: "Error",
    missingMigrations: ["006_payment_recovery_and_rate_limits"]
  });
  assert.doesNotMatch(JSON.stringify(logged), /secret|db\.example/);
});

class SharedAuthPool {
  admin = null;
  sessions = new Map();
  attempts = new Map();
  attemptLockTails = new Map();

  async lockAttempt(ipHash) {
    const previous = this.attemptLockTails.get(ipHash) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    this.attemptLockTails.set(ipHash, current);
    await previous;
    return () => {
      release();
      if (this.attemptLockTails.get(ipHash) === current) this.attemptLockTails.delete(ipHash);
    };
  }

  async query(sql, values = []) {
    const statement = String(sql).replace(/\s+/g, " ").trim();
    if (statement.startsWith("SELECT email, salt, hash FROM admins")) {
      return { rowCount: this.admin ? 1 : 0, rows: this.admin ? [{ ...this.admin }] : [] };
    }
    if (statement.startsWith("INSERT INTO admins")) {
      if (this.admin) return { rowCount: 0, rows: [] };
      this.admin = { email: values[0], salt: values[1], hash: values[2] };
      return { rowCount: 1, rows: [{ id: 1 }] };
    }
    if (statement.startsWith("INSERT INTO admin_sessions")) {
      this.sessions.set(values[0], new Date(values[1]));
      return { rowCount: 1, rows: [] };
    }
    if (statement.startsWith("UPDATE admin_sessions")) {
      const expiry = this.sessions.get(values[0]);
      if (!expiry || expiry <= new Date(values[1])) return { rowCount: 0, rows: [] };
      this.sessions.set(values[0], new Date(values[2]));
      return { rowCount: 1, rows: [{ token_hash: values[0] }] };
    }
    if (statement.startsWith("DELETE FROM admin_sessions")) {
      return { rowCount: this.sessions.delete(values[0]) ? 1 : 0, rows: [] };
    }
    if (statement.startsWith("DELETE FROM admin_login_attempts")) {
      return { rowCount: this.attempts.delete(values[0]) ? 1 : 0, rows: [] };
    }
    if (statement.startsWith("SELECT attempts, window_started_at, blocked_until")) {
      const attempt = this.attempts.get(values[0]);
      return { rowCount: attempt ? 1 : 0, rows: attempt ? [{ ...attempt }] : [] };
    }
    throw new Error(`Unexpected SQL in serverless test: ${statement}`);
  }

  async connect() {
    const releaseLocks = [];
    return {
      query: async (sql, values = []) => {
        const statement = String(sql).replace(/\s+/g, " ").trim();
        if (statement === "COMMIT" || statement === "ROLLBACK") {
          while (releaseLocks.length) releaseLocks.pop()();
          return { rowCount: 0, rows: [] };
        }
        if (statement === "BEGIN") return { rowCount: 0, rows: [] };
        if (statement.startsWith("INSERT INTO admin_login_attempts")) {
          if (!this.attempts.has(values[0])) {
            this.attempts.set(values[0], {
              attempts: 0,
              window_started_at: new Date(values[1]),
              blocked_until: null
            });
          }
          return { rowCount: 1, rows: [] };
        }
        if (statement.startsWith("SELECT attempts, window_started_at")) {
          if (statement.includes("FOR UPDATE")) releaseLocks.push(await this.lockAttempt(values[0]));
          const attempt = this.attempts.get(values[0]);
          return { rowCount: 1, rows: [{ ...attempt }] };
        }
        if (statement.startsWith("UPDATE admin_login_attempts")) {
          this.attempts.set(values[0], {
            attempts: values[2],
            window_started_at: new Date(values[1]),
            blocked_until: values[3]
          });
          return { rowCount: 1, rows: [] };
        }
        throw new Error(`Unexpected transactional SQL in serverless test: ${statement}`);
      },
      release() {}
    };
  }
}

class ProductAdminPool extends SharedAuthPool {
  products = new Map();
  productUpsertCalls = 0;
  failProductUpsert = false;

  async query(sql, values = []) {
    const statement = String(sql).replace(/\s+/g, " ").trim();
    if (statement.startsWith("UPDATE products SET active = FALSE WHERE id = $1 AND active = TRUE")) {
      const product = this.products.get(values[0]);
      if (!product || !product.active) return { rowCount: 0, rows: [] };
      product.active = false;
      return { rowCount: 1, rows: [product] };
    }
    if (statement.startsWith("DELETE FROM products WHERE id = $1 AND active = FALSE")) {
      const product = this.products.get(values[0]);
      if (!product || product.active) return { rowCount: 0, rows: [] };
      this.products.delete(values[0]);
      return { rowCount: 1, rows: [product] };
    }
    if (statement.startsWith("INSERT INTO products")) {
      this.productUpsertCalls += 1;
      if (this.failProductUpsert) throw new Error("Synthetic product persistence failure.");
      const row = {
        id: values[0],
        name: values[1],
        category: values[2],
        description: values[3],
        price: String(values[4]),
        compare_at: values[5] == null ? null : String(values[5]),
        stock: values[6],
        image: values[7],
        badge: values[8],
        images_json: JSON.parse(values[9]),
        active: values[10]
      };
      this.products.set(row.id, row);
      return { rowCount: 1, rows: [row] };
    }
    if (statement.includes("FROM products")) {
      const rows = [...this.products.values()]
        .filter((product) => !statement.includes("WHERE active = TRUE") || product.active)
        .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
      return { rowCount: rows.length, rows };
    }
    if (statement.includes("FROM orders") || statement.includes("FROM customers")) {
      return { rowCount: 0, rows: [] };
    }
    return super.query(statement, values);
  }
}

function request(method, url, { body, cookie, ip = "127.0.0.1", headers = {} } = {}) {
  const bytes = Buffer.isBuffer(body) ? body : body == null ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
  const stream = Readable.from(bytes.length ? [bytes] : []);
  stream.method = method;
  stream.url = url;
  stream.headers = {
    host: "localhost",
    ...(body == null ? {} : { "content-type": "application/json" }),
    ...(cookie ? { cookie } : {}),
    ...headers
  };
  stream.socket = { remoteAddress: ip };
  return stream;
}

async function call(application, method, url, options) {
  const req = request(method, url, options);
  const response = {
    headers: {},
    statusCode: 0,
    headersSent: false,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    writeHead(status, headers = {}) {
      this.statusCode = status;
      this.headersSent = true;
      for (const [name, value] of Object.entries(headers)) this.headers[name.toLowerCase()] = value;
    },
    end(value = "") { this.body = String(value); }
  };
  await application.handleRequest(req, response);
  return {
    status: response.statusCode,
    headers: response.headers,
    body: response.body ? JSON.parse(response.body) : null
  };
}

test("public store configuration route reports missing Mercado Pago settings", async (t) => {
  const keys = [
    "MERCADOPAGO_ENVIRONMENT",
    "MERCADOPAGO_ACCESS_TOKEN",
    "MERCADOPAGO_WEBHOOK_SECRET",
    "PUBLIC_BASE_URL",
    "VERCEL_ENV"
  ];
  const originalEnvironment = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  t.after(() => {
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const pool = {
    async query(sql) {
      assert.match(String(sql), /FROM products/);
      return { rowCount: 0, rows: [] };
    }
  };
  const application = await createApplication({ pool, assertDatabase: false });
  t.after(() => application.close());

  const result = await call(application, "GET", "/api/store");
  assert.equal(result.status, 200);
  assert.match(result.headers["content-security-policy"], /script-src 'self'/);
  assert.equal(result.body.paymentConfigured, false);
  assert.match(result.body.paymentConfigurationMessage, /MERCADOPAGO_ACCESS_TOKEN/);
});

test("public catalog hides seasonal and out-of-stock products without changing saved records", async (t) => {
  const rows = [
    {
      id: "electronics-available",
      name: "Fone sem fio",
      category: "Eletrônicos",
      description: "Áudio para o dia a dia.",
      price: "99.9",
      compare_at: null,
      stock: 5,
      image: "https://images.example.com/fone.jpg",
      badge: "",
      images_json: ["https://images.example.com/fone.jpg"],
      active: true
    },
    ...[
      "Guirlanda de Natal Enfeite Natalino Mandala Feliz Natal.",
      "Guirlanda de Natal Feliz Natal.",
      "Kit 36 Bolas Natalinas 5 cm para Decoração de Árvore de Natal.",
      "Pisca-pisca Natalino 500 LEDs Brancos 50 m."
    ].map((name, index) => ({
      id: `seasonal-${index}`,
      name,
      category: ["Guirlandas", "Guirlandas", "Bolas e enfeites", "Pisca-piscas"][index],
      description: "Produto sazonal cadastrado.",
      price: "49.9",
      compare_at: null,
      stock: 8,
      image: `https://images.example.com/seasonal-${index}.jpg`,
      badge: "",
      images_json: [`https://images.example.com/seasonal-${index}.jpg`],
      active: true
    })),
    {
      id: "out-of-stock",
      name: "Carregador",
      category: "Eletrônicos",
      description: "Carregador para celular.",
      price: "29.9",
      compare_at: null,
      stock: 0,
      image: "https://images.example.com/charger.jpg",
      badge: "",
      images_json: ["https://images.example.com/charger.jpg"],
      active: true
    },
    {
      id: "demonstration-zero-stock",
      name: "Relógio de demonstração",
      category: "Relógios",
      description: "Produto fictício.",
      price: "129.9",
      compare_at: null,
      stock: 0,
      image: "/images/demo/relogio-premium-black-gold.svg",
      badge: "DEMONSTRAÇÃO",
      images_json: ["/images/demo/relogio-premium-black-gold.svg"],
      active: true
    }
  ];
  const pool = {
    async query(sql) {
      assert.match(String(sql), /FROM products WHERE active = TRUE/);
      return { rowCount: rows.length, rows: rows.filter((product) => product.active) };
    }
  };
  const application = await createApplication({ pool, assertDatabase: false });
  t.after(() => application.close());

  const result = await call(application, "GET", "/api/store");

  assert.equal(result.status, 200);
  assert.deepEqual(result.body.products.map((product) => product.id), ["electronics-available", "demonstration-zero-stock"]);
  assert.equal(rows.length, 7);
  assert.equal(result.body.products[1].stock, 0);
  assert.ok(rows.filter((product) => product.id.startsWith("seasonal-")).every((product) => product.active));
});

test("demo-only products cannot be used to create an order", async (t) => {
  const previousSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = "demo-checkout-test-secret";
  t.after(() => {
    if (previousSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previousSecret;
  });
  const pool = {
    async query(sql) {
      const statement = String(sql);
      if (statement.includes("INSERT INTO public_api_rate_limits")) {
        return { rowCount: 1, rows: [{ request_count: 1, window_started_at: new Date() }] };
      }
      if (statement.includes("FROM products WHERE active = TRUE")) {
        return {
          rowCount: 1,
          rows: [{
            id: "demo-watch",
            name: "Relógio de demonstração",
            category: "Relógios",
            description: "Produto fictício.",
            price: "129.9",
            compare_at: null,
            stock: 0,
            image: "/images/demo/relogio-premium-black-gold.svg",
            badge: "DEMONSTRAÇÃO",
            images_json: ["/images/demo/relogio-premium-black-gold.svg"],
            active: true
          }]
        };
      }
      assert.fail(`Unexpected SQL in demo checkout test: ${statement}`);
      return { rowCount: 0, rows: [] };
    }
  };
  const application = await createApplication({ pool, assertDatabase: false });
  t.after(() => application.close());

  const result = await call(application, "POST", "/api/orders", {
    body: {
      customer: { name: "Pessoa Teste", email: "teste@example.com", taxId: "52998224725" },
      address: {
        cep: "01001000",
        street: "Praça da Sé",
        number: "1",
        district: "Sé",
        city: "São Paulo",
        state: "SP"
      },
      items: [{ id: "demo-watch", quantity: 1 }],
      checkoutKey: "550e8400-e29b-41d4-a716-446655440000",
      shipping: { id: "standard" },
      privacyAcknowledged: true
    }
  });

  assert.equal(result.status, 400);
  assert.match(result.body.error, /demonstração/i);
});

test("public payment-status lookups are rate-limited per client IP", async (t) => {
  const previousSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = "rate-limit-test-secret";
  t.after(() => {
    if (previousSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previousSecret;
  });
  const buckets = new Map();
  const pool = {
    async query(sql, values = []) {
      assert.match(String(sql), /INSERT INTO public_api_rate_limits/);
      const [key, now, windowMs] = values;
      const current = buckets.get(key);
      const nowMs = new Date(now).getTime();
      if (!current || current.startedAt <= nowMs - windowMs) {
        buckets.set(key, { startedAt: nowMs, count: 1 });
      } else {
        current.count += 1;
      }
      const bucket = buckets.get(key);
      return {
        rowCount: 1,
        rows: [{
          request_count: bucket.count,
          window_started_at: new Date(bucket.startedAt)
        }]
      };
    }
  };
  const application = await createApplication({ pool, assertDatabase: false });
  t.after(() => application.close());

  const responses = [];
  for (let attempt = 0; attempt < 31; attempt += 1) {
    responses.push(await call(application, "GET", "/api/orders/not-a-valid-id/payment"));
  }
  assert.ok(responses.slice(0, 30).every((response) => response.status === 400));
  assert.equal(responses[30].status, 429);
  assert.ok(Number(responses[30].headers["retry-after"]) > 0);
});

test("legacy PagBank order status remains locally readable without provider access", async (t) => {
  const previousSecret = process.env.CRON_SECRET;
  const paymentKeys = ["MERCADOPAGO_ENVIRONMENT", "MERCADOPAGO_ACCESS_TOKEN", "MERCADOPAGO_WEBHOOK_SECRET", "PUBLIC_BASE_URL"];
  const previousPaymentValues = Object.fromEntries(paymentKeys.map((key) => [key, process.env[key]]));
  process.env.CRON_SECRET = "pagbank-history-test-secret";
  for (const key of paymentKeys) delete process.env[key];
  t.after(() => {
    if (previousSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previousSecret;
    for (const [key, value] of Object.entries(previousPaymentValues)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const rateLimits = new Map();
  let orderReads = 0;
  const pool = {
    async query(sql, values = []) {
      const statement = String(sql);
      if (statement.includes("INSERT INTO public_api_rate_limits")) {
        const [key, now, windowMs] = values;
        const current = rateLimits.get(key);
        const nowMs = new Date(now).getTime();
        if (!current || current.startedAt <= nowMs - windowMs) {
          rateLimits.set(key, { startedAt: nowMs, count: 1 });
        } else {
          current.count += 1;
        }
        const bucket = rateLimits.get(key);
        return { rowCount: 1, rows: [{ request_count: bucket.count, window_started_at: new Date(bucket.startedAt) }] };
      }
      if (statement.includes("FROM orders WHERE id = $1")) {
        orderReads += 1;
        assert.equal(values[0], "CN-LEGACY-00000001");
        return {
          rowCount: 1,
          rows: [{
            id: values[0],
            created_at: new Date("2025-12-01T10:00:00Z"),
            status: "Entregue",
            customer_json: { name: "Cliente antigo", email: "legacy@example.com", phone: "" },
            address_json: {},
            items_json: [],
            subtotal: "50.00",
            shipping: "0.00",
            total: "50.00",
            payment: "Pix via PagBank",
            payment_pending: false,
            tracking_code: null,
            privacy_acknowledged: true,
            discount: "0.00",
            coupon_code: null,
            payment_status: "approved",
            payment_preference_id: null,
            provider_payment_id: "ORDE_LEGACY",
            payment_qr_code: null,
            payment_qr_code_base64: null,
            payment_expires_at: null,
            stock_released: false,
            payment_provider: "pagbank",
            payment_creation_status: "not_started",
            payment_creation_attempts: 0,
            payment_reconcile_attempts: 0,
            payment_reconcile_next_at: null
          }]
        };
      }
      assert.fail(`Unexpected SQL in PagBank history test: ${statement}`);
    }
  };
  const application = await createApplication({ pool, assertDatabase: false });
  t.after(() => application.close());

  const result = await call(application, "GET", "/api/orders/CN-LEGACY-00000001/payment");
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, {
    orderId: "CN-LEGACY-00000001",
    paymentStatus: "approved",
    total: 50,
    provider: "pagbank"
  });
  assert.equal(orderReads, 1);
});

test("admin setup is single-winner and sessions persist across application instances and logout", async (t) => {
  const pool = new SharedAuthPool();
  const first = await createApplication({ pool, assertDatabase: false });
  const second = await createApplication({ pool, assertDatabase: false });
  t.after(async () => Promise.all([first.close(), second.close()]));
  const previousVercel = process.env.VERCEL;
  process.env.VERCEL = "1";
  t.after(() => {
    if (previousVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = previousVercel;
  });

  const setupBody = { email: "admin@example.com", password: "a-secure-test-password" };
  const [created, conflict] = await Promise.all([
    call(first, "POST", "/api/admin/setup", { body: setupBody }),
    call(second, "POST", "/api/admin/setup", { body: setupBody })
  ]);
  assert.deepEqual([created.status, conflict.status].sort(), [201, 409]);
  const successful = created.status === 201 ? created : conflict;
  const token = successful.headers["set-cookie"].match(/casa_admin=([a-f\d]{64})/i)[1];
  assert.match(successful.headers["set-cookie"], /HttpOnly; SameSite=Strict; Path=\/; Max-Age=28800; Secure/);
  const tokenHash = createHash("sha256").update(token).digest("hex");
  const originalExpiry = pool.sessions.get(tokenHash);

  const sharedSession = await call(second, "GET", "/api/admin/session", { cookie: `casa_admin=${token}` });
  assert.deepEqual(sharedSession.body, { authenticated: true, setupRequired: false });
  assert.match(sharedSession.headers["set-cookie"], /Max-Age=28800/);
  assert.ok(pool.sessions.get(tokenHash) > originalExpiry);

  pool.sessions.set(tokenHash, new Date(Date.now() - 1));
  const expiredAccess = await call(second, "GET", "/api/admin/data", { cookie: `casa_admin=${token}` });
  assert.equal(expiredAccess.status, 401);

  const loggedOut = await call(first, "POST", "/api/admin/logout", { cookie: `casa_admin=${token}` });
  assert.equal(loggedOut.status, 200);
  const afterLogout = await call(second, "GET", "/api/admin/session", { cookie: `casa_admin=${token}` });
  assert.equal(afterLogout.body.authenticated, false);
});

test("admin login validates same-origin requests and rejects cross-origin requests", async (t) => {
  const pool = new SharedAuthPool();
  const application = await createApplication({ pool, assertDatabase: false });
  t.after(() => application.close());

  const setup = await call(application, "POST", "/api/admin/setup", {
    body: { email: "admin@example.com", password: "a-secure-test-password" },
    headers: { host: "localhost:8080", origin: "http://localhost:8080" }
  });
  assert.equal(setup.status, 201);

  const validOrigin = await call(application, "POST", "/api/admin/logout", {
    headers: { host: "localhost:8080", origin: "http://localhost:8080" },
    cookie: setup.headers["set-cookie"].match(/casa_admin=[a-f\d]{64}/i)[0]
  });
  assert.equal(validOrigin.status, 200);

  const login = await call(application, "POST", "/api/admin/login", {
    body: { email: "admin@example.com", password: "a-secure-test-password" },
    headers: { host: "localhost:8080", origin: "http://localhost:8080" }
  });
  assert.equal(login.status, 200);
  assert.equal(login.body.authenticated, true);

  const crossOrigin = await call(application, "POST", "/api/admin/login", {
    body: { email: "admin@example.com", password: "a-secure-test-password" },
    headers: { host: "localhost:8080", origin: "https://attacker.example" }
  });
  assert.equal(crossOrigin.status, 403);
});

test("admin login lockout is shared and blocks after eight failures in the 15-minute window", async (t) => {
  const pool = new SharedAuthPool();
  const application = await createApplication({ pool, assertDatabase: false });
  t.after(() => application.close());

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const result = await call(application, "POST", "/api/admin/login", {
      body: { email: "unknown@example.com", password: "wrong-password" },
      ip: "203.0.113.42"
    });
    assert.equal(result.status, 401);
  }
  const blocked = await call(application, "POST", "/api/admin/login", {
    body: { email: "unknown@example.com", password: "wrong-password" },
    ip: "203.0.113.42"
  });
  assert.equal(blocked.status, 429);
});

test("simultaneous admin login attempts are serialized and protected routes reject anonymous access", async (t) => {
  const pool = new SharedAuthPool();
  const application = await createApplication({ pool, assertDatabase: false });
  t.after(() => application.close());

  const unauthenticated = await call(application, "GET", "/api/admin/data");
  assert.equal(unauthenticated.status, 401);

  const setup = await call(application, "POST", "/api/admin/setup", {
    body: { email: "admin@example.com", password: "a-secure-test-password" }
  });
  assert.equal(setup.status, 201);

  const attempts = await Promise.all(Array.from({ length: 12 }, () =>
    call(application, "POST", "/api/admin/login", {
      body: { email: "admin@example.com", password: "incorrect-password" },
      ip: "203.0.113.99"
    })
  ));
  assert.equal(attempts.filter(({ status }) => status === 401).length, 8);
  assert.equal(attempts.filter(({ status }) => status === 429).length, 4);
  assert.deepEqual([...pool.attempts.values()].map(({ attempts: count }) => count), [8]);
});

test("Mercado Pago webhook authenticates notifications before queueing payment IDs", async (t) => {
  const originalEnvironment = Object.fromEntries(
    ["MERCADOPAGO_ENVIRONMENT", "MERCADOPAGO_ACCESS_TOKEN", "MERCADOPAGO_WEBHOOK_SECRET", "PUBLIC_BASE_URL", "VERCEL_ENV"]
      .map((key) => [key, process.env[key]])
  );
  t.after(() => {
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.MERCADOPAGO_ENVIRONMENT = "test";
  process.env.MERCADOPAGO_ACCESS_TOKEN = "TEST-webhook-token";
  process.env.MERCADOPAGO_WEBHOOK_SECRET = "webhook-test-secret";
  process.env.PUBLIC_BASE_URL = "https://store.example.test";
  delete process.env.VERCEL_ENV;

  const queuedPayments = [];
  const pool = {
    async query(sql, values) {
      assert.match(String(sql), /INSERT INTO mercadopago_webhooks/);
      queuedPayments.push(values[0]);
      return { rowCount: 1, rows: [] };
    }
  };
  const application = await createApplication({ pool, assertDatabase: false });
  t.after(() => application.close());
  const paymentId = "987654321";
  const requestId = "request-mercadopago";
  const timestamp = "1704908010";
  const manifest = `id:${paymentId};request-id:${requestId};ts:${timestamp};`;
  const signature = createHmac("sha256", process.env.MERCADOPAGO_WEBHOOK_SECRET)
    .update(manifest)
    .digest("hex");
  const url = `/api/webhooks/mercadopago?type=payment&data.id=${paymentId}`;
  const invalid = await call(application, "POST", url, {
    body: {},
    headers: { "x-signature": `ts=${timestamp},v1=${"0".repeat(64)}`, "x-request-id": requestId }
  });
  assert.equal(invalid.status, 401);
  assert.equal(queuedPayments.length, 0);
  const tooLarge = await call(application, "POST", url, {
    body: Buffer.alloc(1024 * 1024 + 1)
  });
  assert.equal(tooLarge.status, 413);
  const verified = await call(application, "POST", url, {
    body: {},
    headers: { "x-signature": `ts=${timestamp},v1=${signature}`, "x-request-id": requestId }
  });
  assert.equal(verified.status, 200);
  assert.deepEqual(verified.body, { received: true });
  assert.deepEqual(queuedPayments, [paymentId]);
});

test("API adapter returns the existing JSON 404 shape for unknown API routes", async (t) => {
  const application = await createApplication({ pool: new SharedAuthPool(), assertDatabase: false });
  t.after(() => application.close());
  const result = await call(application, "GET", "/api/not-a-route");
  assert.equal(result.status, 404);
  assert.deepEqual(result.body, { error: "Rota não encontrada." });
});

test("admin product API creates products and persists edits without losing unchanged fields", async (t) => {
  const previousVercel = process.env.VERCEL;
  const blobEnvironmentKeys = [
    "VERCEL_OIDC_TOKEN",
    "CASA_PRODUCT_BLOB_STORE_ID",
    "CASA_PRODUCT_BLOB_READ_WRITE_TOKEN",
    "BLOB_READ_WRITE_TOKEN",
    "BLOB_STORE_ID"
  ];
  const previousBlobEnvironment = Object.fromEntries(blobEnvironmentKeys.map((key) => [key, process.env[key]]));
  process.env.VERCEL = "1";
  process.env.VERCEL_OIDC_TOKEN = "test-oidc-token";
  process.env.CASA_PRODUCT_BLOB_STORE_ID = "test-public-blob-store";
  for (const key of ["CASA_PRODUCT_BLOB_READ_WRITE_TOKEN", "BLOB_READ_WRITE_TOKEN", "BLOB_STORE_ID"]) {
    delete process.env[key];
  }
  t.after(() => {
    if (previousVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = previousVercel;
    for (const [key, value] of Object.entries(previousBlobEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const pool = new ProductAdminPool();
  const storedBlobs = new Map();
  const uploadProductImage = async (pathname, body, options) => {
    assert.equal(options.access, "public");
    assert.equal(options.storeId, "test-public-blob-store");
    const url = `https://blob.example.com/${pathname}`;
    storedBlobs.set(url, Buffer.from(await body.arrayBuffer()));
    return { url };
  };
  const application = await createApplication({ pool, assertDatabase: false, uploadProductImage });
  t.after(() => application.close());

  const unauthorized = await call(application, "POST", "/api/admin/products", { body: {} });
  assert.equal(unauthorized.status, 401);
  const unauthorizedArchive = await call(application, "DELETE", "/api/admin/products/sem-acesso");
  assert.equal(unauthorizedArchive.status, 401);
  const unauthorizedImage = await call(application, "POST", "/api/admin/product-images", {
    body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    headers: { "content-type": "image/png" }
  });
  assert.equal(unauthorizedImage.status, 401);

  const setup = await call(application, "POST", "/api/admin/setup", {
    body: { email: "admin@example.com", password: "a-secure-test-password" }
  });
  assert.equal(setup.status, 201);
  const cookie = setup.headers["set-cookie"].match(/casa_admin=([a-f\d]{64})/i)[0];
  const uploadedImages = [];
  for (const [type, bytes] of [
    ["image/png", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]],
    ["image/jpeg", [0xff, 0xd8, 0xff, 1]],
    ["image/webp", [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]]
  ]) {
    const imageUpload = await call(application, "POST", "/api/admin/product-images", {
      cookie,
      body: Buffer.from(bytes),
      headers: { "content-type": type, "content-length": String(bytes.length), origin: "http://localhost" }
    });
    assert.equal(imageUpload.status, 201);
    assert.match(imageUpload.body.url, /^https:\/\/blob\.example\.com\/product-images\/[a-f\d]{32}\.(png|jpg|webp)$/);
    uploadedImages.push(imageUpload.body.url);
  }
  assert.equal(storedBlobs.size, 3);

  const invalidImage = await call(application, "POST", "/api/admin/product-images", {
    cookie,
    body: Buffer.from("not an image"),
    headers: { "content-type": "image/png", origin: "http://localhost" }
  });
  assert.equal(invalidImage.status, 415);
  const mismatchedImage = await call(application, "POST", "/api/admin/product-images", {
    cookie,
    body: Buffer.from([0xff, 0xd8, 0xff]),
    headers: { "content-type": "image/svg+xml", origin: "http://localhost" }
  });
  assert.equal(mismatchedImage.status, 415);
  const crossOriginImage = await call(application, "POST", "/api/admin/product-images", {
    cookie,
    body: Buffer.from([0xff, 0xd8, 0xff]),
    headers: { "content-type": "image/jpeg", origin: "https://attacker.example" }
  });
  assert.equal(crossOriginImage.status, 403);
  const oversizedImage = await call(application, "POST", "/api/admin/product-images", {
    cookie,
    body: Buffer.alloc(4 * 1024 * 1024 + 1),
    headers: { "content-type": "image/png", "content-length": String(4 * 1024 * 1024 + 1), origin: "http://localhost" }
  });
  assert.equal(oversizedImage.status, 413);
  assert.equal(storedBlobs.size, 3);

  const newProduct = {
    id: "",
    name: "Produto de teste",
    category: "Eletrônicos",
    description: "Descrição do produto de teste.",
    price: 99.99,
    compareAt: null,
    stock: 7,
    image: uploadedImages[0],
    images: uploadedImages,
    active: true,
    badge: ""
  };

  const created = await call(application, "POST", "/api/admin/products", { cookie, body: newProduct });
  assert.equal(created.status, 200);
  assert.match(created.body.product.id, /^produto-[a-f\d]{12}$/);
  assert.equal(created.body.product.price, 99.99);

  const edited = await call(application, "POST", "/api/admin/products", {
    cookie,
    body: {
      ...newProduct,
      id: created.body.product.id,
      image: uploadedImages[1],
      images: uploadedImages.slice(1),
      price: 129.5
    }
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.product.id, created.body.product.id);
  assert.equal(edited.body.product.price, 129.5);
  assert.equal(edited.body.product.name, newProduct.name);
  assert.equal(edited.body.product.description, newProduct.description);
  assert.equal(edited.body.product.stock, newProduct.stock);
  assert.deepEqual(edited.body.product.images, uploadedImages.slice(1));

  const adminData = await call(application, "GET", "/api/admin/data", { cookie });
  assert.equal(adminData.status, 200);
  assert.equal(adminData.body.products.find((product) => product.id === created.body.product.id).price, 129.5);
  assert.equal(adminData.body.products.find((product) => product.id === created.body.product.id).images.length, 2);
  const store = await call(application, "GET", "/api/store");
  assert.equal(store.status, 200);
  assert.deepEqual(store.body.categories, ["Relógios", "Eletrônicos", "Acessórios", "Perfumes e Beleza", "Moda", "Casa e Utilidades"]);
  assert.equal(store.body.products.find((product) => product.id === created.body.product.id).price, 129.5);
  assert.equal(store.body.products.find((product) => product.id === created.body.product.id).images.length, 2);
  assert.equal(store.body.products.find((product) => product.id === created.body.product.id).category, "Eletrônicos");
  const legacyCategoryEdit = await call(application, "POST", "/api/admin/products", {
    cookie,
    body: {
      ...newProduct,
      id: created.body.product.id,
      category: "Bolas e enfeites",
      image: uploadedImages[1],
      images: uploadedImages.slice(1),
      price: 129.5
    }
  });
  assert.equal(legacyCategoryEdit.status, 400);
  const productAfterLegacyEdit = await call(application, "GET", "/api/admin/data", { cookie });
  assert.equal(productAfterLegacyEdit.body.products.find((product) => product.id === created.body.product.id).category, "Eletrônicos");
  for (const category of [
    "Árvores de Natal", "Bolas e enfeites", "Pisca-piscas", "Guirlandas",
    "Papai Noel", "Presépios", "Decoração de mesa", "Presentes e lembrancinhas"
  ]) {
    const rejectedCategory = await call(application, "POST", "/api/admin/products", {
      cookie,
      body: { ...newProduct, category }
    });
    assert.equal(rejectedCategory.status, 400, `legacy category ${category} must be rejected`);
  }
  const deactivated = await call(application, "POST", "/api/admin/products", {
    cookie,
    body: {
      ...newProduct,
      id: created.body.product.id,
      image: uploadedImages[1],
      images: uploadedImages.slice(1),
      price: 129.5,
      active: false
    }
  });
  assert.equal(deactivated.body.product.active, false);
  const hiddenProduct = await call(application, "GET", "/api/store");
  assert.equal(hiddenProduct.body.products.some((product) => product.id === created.body.product.id), false);
  const inactiveAdminProduct = await call(application, "GET", "/api/admin/data", { cookie });
  assert.equal(inactiveAdminProduct.body.products.find((product) => product.id === created.body.product.id).active, false);
  const reactivated = await call(application, "POST", "/api/admin/products", {
    cookie,
    body: { ...deactivated.body.product, active: true }
  });
  assert.equal(reactivated.body.product.active, true);
  const restartedApplication = await createApplication({ pool, assertDatabase: false, uploadProductImage });
  t.after(() => restartedApplication.close());
  const afterRestart = await call(restartedApplication, "GET", "/api/store");
  const restartedProduct = afterRestart.body.products.find((product) => product.id === created.body.product.id);
  assert.deepEqual(restartedProduct.images, uploadedImages.slice(1));
  assert.ok(restartedProduct.images.every((url) => storedBlobs.has(url)));

  const invalid = await call(application, "POST", "/api/admin/products", {
    cookie,
    body: { ...newProduct, price: -1 }
  });
  assert.equal(invalid.status, 400);
  assert.equal(pool.products.size, 1);
  const tooManyImages = await call(application, "POST", "/api/admin/products", {
    cookie,
    body: {
      ...newProduct,
      images: Array.from({ length: 13 }, (_, index) => `https://blob.example.com/images/${index}.png`)
    }
  });
  assert.equal(tooManyImages.status, 400);
  assert.equal(pool.products.size, 1);

  const malformedJson = await call(application, "POST", "/api/admin/products", {
    cookie,
    body: Buffer.from("{")
  });
  assert.equal(malformedJson.status, 400);
  assert.equal(pool.products.size, 1);

  const invalidJsonShape = await call(application, "POST", "/api/admin/products", {
    cookie,
    body: Buffer.from("null")
  });
  assert.equal(invalidJsonShape.status, 400);
  assert.equal(pool.products.size, 1);

  pool.failProductUpsert = true;
  const persistenceFailure = await call(application, "POST", "/api/admin/products", {
    cookie,
    body: { ...newProduct, id: created.body.product.id, price: 149.99 }
  });
  assert.equal(persistenceFailure.status, 500);
  assert.deepEqual(persistenceFailure.body, { error: "Não foi possível concluir a solicitação." });
  assert.equal(pool.products.get(created.body.product.id).price, "129.5");
  assert.equal(pool.productUpsertCalls, 5);

  const archived = await call(application, "DELETE", `/api/admin/products/${created.body.product.id}`, {
    cookie,
    headers: { origin: "http://localhost" }
  });
  assert.equal(archived.status, 200);
  assert.equal(archived.body.action, "archived");
  assert.equal(archived.body.product.active, false);
  assert.equal(pool.products.size, 1);
  const publicAfterArchive = await call(application, "GET", "/api/store");
  assert.equal(publicAfterArchive.body.products.some((product) => product.id === created.body.product.id), false);
  const publicAfterArchiveRestart = await call(restartedApplication, "GET", "/api/store");
  assert.equal(publicAfterArchiveRestart.body.products.some((product) => product.id === created.body.product.id), false);
  const adminAfterArchive = await call(application, "GET", "/api/admin/data", { cookie });
  assert.equal(adminAfterArchive.body.products.find((product) => product.id === created.body.product.id).active, false);

  const deleted = await call(application, "DELETE", `/api/admin/products/${created.body.product.id}`, {
    cookie,
    headers: { origin: "http://localhost" }
  });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.action, "deleted");
  assert.equal(deleted.body.product.active, false);
  assert.equal(pool.products.size, 0);
  const adminAfterDelete = await call(application, "GET", "/api/admin/data", { cookie });
  assert.equal(adminAfterDelete.body.products.some((product) => product.id === created.body.product.id), false);
  assert.equal(storedBlobs.size, 3);
});

test("admin image uploads use the prefixed Blob token when OIDC is unavailable", async (t) => {
  const keys = [
    "VERCEL",
    "VERCEL_OIDC_TOKEN",
    "CASA_PRODUCT_BLOB_STORE_ID",
    "CASA_PRODUCT_BLOB_READ_WRITE_TOKEN",
    "BLOB_READ_WRITE_TOKEN",
    "BLOB_STORE_ID"
  ];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.VERCEL = "1";
  delete process.env.VERCEL_OIDC_TOKEN;
  process.env.CASA_PRODUCT_BLOB_STORE_ID = "test-public-blob-store";
  process.env.CASA_PRODUCT_BLOB_READ_WRITE_TOKEN = "test-public-blob-token";
  delete process.env.BLOB_READ_WRITE_TOKEN;
  delete process.env.BLOB_STORE_ID;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const uploadOptions = [];
  const application = await createApplication({
    pool: new ProductAdminPool(),
    assertDatabase: false,
    uploadProductImage: async (pathname, _body, options) => {
      uploadOptions.push(options);
      return { url: `https://blob.example.com/${pathname}` };
    }
  });
  t.after(() => application.close());

  const setup = await call(application, "POST", "/api/admin/setup", {
    body: { email: "admin@example.com", password: "a-secure-test-password" }
  });
  assert.equal(setup.status, 201);
  const cookie = setup.headers["set-cookie"].match(/casa_admin=([a-f\d]{64})/i)[0];
  const image = await call(application, "POST", "/api/admin/product-images", {
    cookie,
    body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]),
    headers: { "content-type": "image/png", origin: "http://localhost" }
  });

  assert.equal(image.status, 201);
  assert.equal(uploadOptions.length, 1);
  assert.equal(uploadOptions[0].token, "test-public-blob-token");
  assert.equal("storeId" in uploadOptions[0], false);
});

test("admin image uploads fail explicitly when Vercel Blob is not configured", async (t) => {
  const keys = [
    "BLOB_READ_WRITE_TOKEN",
    "BLOB_STORE_ID",
    "CASA_PRODUCT_BLOB_STORE_ID",
    "CASA_PRODUCT_BLOB_READ_WRITE_TOKEN",
    "VERCEL_OIDC_TOKEN"
  ];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const application = await createApplication({ pool: new SharedAuthPool(), assertDatabase: false });
  t.after(() => application.close());
  const setup = await call(application, "POST", "/api/admin/setup", {
    body: { email: "admin@example.com", password: "a-secure-test-password" }
  });
  const cookie = setup.headers["set-cookie"].match(/casa_admin=([a-f\d]{64})/i)[0];
  const result = await call(application, "POST", "/api/admin/product-images", {
    cookie,
    body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    headers: { "content-type": "image/png", origin: "http://localhost" }
  });
  assert.equal(result.status, 503);
  assert.match(result.body.error, /armazenamento de fotografias não está configurado/);
});

test("Cron handler rejects missing secrets and accepts an authenticated empty batch", async (t) => {
  const previousSecret = process.env.CRON_SECRET;
  const previousVercelEnvironment = process.env.VERCEL_ENV;
  const paymentKeys = [
    "MERCADOPAGO_ENVIRONMENT",
    "MERCADOPAGO_ACCESS_TOKEN",
    "MERCADOPAGO_WEBHOOK_SECRET",
    "PUBLIC_BASE_URL"
  ];
  const previousPaymentValues = Object.fromEntries(paymentKeys.map((key) => [key, process.env[key]]));
  process.env.CRON_SECRET = "cron-test-secret";
  process.env.MERCADOPAGO_ENVIRONMENT = "test";
  process.env.MERCADOPAGO_ACCESS_TOKEN = "TEST-cron-test";
  process.env.MERCADOPAGO_WEBHOOK_SECRET = "webhook-cron-test";
  process.env.PUBLIC_BASE_URL = "https://loja.example.com";
  delete process.env.VERCEL_ENV;
  t.after(() => {
    if (previousSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previousSecret;
    if (previousVercelEnvironment === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = previousVercelEnvironment;
    for (const [key, value] of Object.entries(previousPaymentValues)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const pool = {
    async query(sql) {
      const statement = String(sql);
      if (statement.includes("WITH candidate AS")) return { rowCount: 0, rows: [] };
      if (statement.includes("FROM orders") && statement.includes("payment_reconcile_next_at")) {
        return { rowCount: 0, rows: [] };
      }
      if (statement.includes("DELETE FROM public_api_rate_limits")) return { rowCount: 0, rows: [] };
      if (statement.includes("FROM admin_sessions") || statement.includes("FROM admin_login_attempts")) {
        return { rowCount: 0, rows: [] };
      }
      assert.fail(`Unexpected SQL in Cron test: ${statement}`);
      return { rowCount: 0, rows: [] };
    }
  };
  const application = await createApplication({ pool, assertDatabase: false });
  t.after(() => application.close());

  const unauthorized = await call(application, "GET", "/api/cron/mercadopago", {
    headers: { authorization: "Bearer wrong-secret" }
  });
  assert.equal(unauthorized.status, 401);

  const authorized = await call(application, "GET", "/api/cron/mercadopago", {
    headers: { authorization: "Bearer cron-test-secret" }
  });
  assert.equal(authorized.status, 200);
  assert.deepEqual(authorized.body, {
    processed: 0,
    recovery: { recovered: 0, expired: 0 },
    cleanup: { sessions: 0, attempts: 0 },
    rateLimitRowsDeleted: 0
  });

  process.env.VERCEL_ENV = "production";
  process.env.MERCADOPAGO_ENVIRONMENT = "production";
  process.env.MERCADOPAGO_ACCESS_TOKEN = "APP_USR-cron-test";
  const productionCron = await call(application, "GET", "/api/cron/mercadopago", {
    headers: { authorization: "Bearer cron-test-secret" }
  });
  assert.equal(productionCron.status, 200);
});
