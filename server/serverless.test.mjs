import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import test from "node:test";
import { createApplication } from "./server.mjs";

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

test("PagBank HTTP handler authenticates the exact raw body and enforces the one MiB limit", async (t) => {
  const originalEnvironment = Object.fromEntries(
    ["PAGBANK_ENVIRONMENT", "PAGBANK_ACCESS_TOKEN", "PUBLIC_BASE_URL"]
      .map((key) => [key, process.env[key]])
  );
  t.after(() => {
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.PAGBANK_ENVIRONMENT = "sandbox";
  process.env.PAGBANK_ACCESS_TOKEN = "sandbox-test-token";
  process.env.PUBLIC_BASE_URL = "https://store.example.test";

  const application = await createApplication({ pool: new SharedAuthPool(), assertDatabase: false });
  t.after(() => application.close());
  const rawBody = Buffer.from('{\n  "id":');
  const authenticityToken = createHash("sha256")
    .update(process.env.PAGBANK_ACCESS_TOKEN)
    .update("-")
    .update(rawBody)
    .digest("hex");
  const signedMalformedJson = await call(application, "POST", "/api/webhooks/pagbank", {
    body: rawBody,
    headers: { "x-authenticity-token": authenticityToken }
  });
  assert.equal(signedMalformedJson.status, 400);
  assert.equal(signedMalformedJson.body.error, "A notificação PagBank não contém um JSON válido.");

  const tooLarge = await call(application, "POST", "/api/webhooks/pagbank", {
    body: Buffer.alloc(1024 * 1024 + 1),
    headers: { "x-authenticity-token": authenticityToken }
  });
  assert.equal(tooLarge.status, 413);
});

test("API adapter returns the existing JSON 404 shape for unknown API routes", async (t) => {
  const application = await createApplication({ pool: new SharedAuthPool(), assertDatabase: false });
  t.after(() => application.close());
  const result = await call(application, "GET", "/api/not-a-route");
  assert.equal(result.status, 404);
  assert.deepEqual(result.body, { error: "Rota não encontrada." });
});

test("Cron handler rejects missing secrets and accepts an authenticated empty batch", async (t) => {
  const previousSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = "cron-test-secret";
  t.after(() => {
    if (previousSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previousSecret;
  });
  const pool = {
    async query(sql) {
      const statement = String(sql);
      if (statement.includes("WITH candidate AS")) return { rowCount: 0, rows: [] };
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
  assert.deepEqual(authorized.body, { processed: 0, cleanup: { sessions: 0, attempts: 0 } });
});
