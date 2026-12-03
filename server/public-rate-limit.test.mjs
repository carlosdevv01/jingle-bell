import assert from "node:assert/strict";
import test from "node:test";
import { consumePublicApiRateLimit } from "./postgres-store.mjs";

class RateLimitPool {
  buckets = new Map();

  async query(sql, values) {
    assert.match(String(sql), /INSERT INTO public_api_rate_limits/);
    const [key, now, windowMs] = values;
    const nowTime = new Date(now).getTime();
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.windowStartedAt <= nowTime - windowMs) {
      this.buckets.set(key, { windowStartedAt: nowTime, count: 1 });
    } else {
      bucket.count += 1;
    }
    const current = this.buckets.get(key);
    return {
      rowCount: 1,
      rows: [{
        request_count: current.count,
        window_started_at: new Date(current.windowStartedAt)
      }]
    };
  }
}

test("public rate limits are atomic per bucket and reset after their window", async () => {
  const pool = new RateLimitPool();
  const first = await consumePublicApiRateLimit(pool, "checkout-ip-a", 1000, 60_000, 2);
  const second = await consumePublicApiRateLimit(pool, "checkout-ip-a", 2000, 60_000, 2);
  const blocked = await consumePublicApiRateLimit(pool, "checkout-ip-a", 3000, 60_000, 2);
  const otherRoute = await consumePublicApiRateLimit(pool, "payment-ip-a", 3000, 60_000, 2);
  const reset = await consumePublicApiRateLimit(pool, "checkout-ip-a", 61_001, 60_000, 2);

  assert.equal(first.allowed, true);
  assert.equal(second.allowed, true);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSeconds > 0);
  assert.equal(otherRoute.allowed, true);
  assert.equal(reset.allowed, true);
});
