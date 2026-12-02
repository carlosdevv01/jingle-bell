CREATE TABLE products (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  description TEXT NOT NULL,
  price NUMERIC(14, 2) NOT NULL CHECK (price >= 0),
  compare_at NUMERIC(14, 2) CHECK (compare_at IS NULL OR compare_at >= 0),
  stock INTEGER NOT NULL CHECK (stock >= 0),
  image TEXT NOT NULL,
  badge TEXT NOT NULL DEFAULT '',
  images_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL,
  customer_json JSONB NOT NULL,
  address_json JSONB NOT NULL,
  items_json JSONB NOT NULL,
  subtotal NUMERIC(14, 2) NOT NULL CHECK (subtotal >= 0),
  shipping NUMERIC(14, 2) NOT NULL CHECK (shipping >= 0),
  total NUMERIC(14, 2) NOT NULL CHECK (total >= 0),
  payment TEXT NOT NULL,
  payment_pending BOOLEAN NOT NULL DEFAULT FALSE,
  tracking_code TEXT,
  privacy_acknowledged BOOLEAN NOT NULL DEFAULT FALSE,
  discount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (discount >= 0),
  coupon_code TEXT,
  payment_status TEXT NOT NULL DEFAULT 'pending',
  payment_preference_id TEXT,
  provider_payment_id TEXT,
  payment_qr_code TEXT,
  payment_qr_code_base64 TEXT,
  payment_expires_at TIMESTAMPTZ,
  stock_released BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE order_items (
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  line_number INTEGER NOT NULL CHECK (line_number >= 0),
  product_id TEXT,
  name TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(14, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (order_id, line_number)
);

CREATE TABLE admins (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  email TEXT NOT NULL UNIQUE,
  salt TEXT NOT NULL,
  hash TEXT NOT NULL
);

CREATE TABLE app_migrations (
  name TEXT PRIMARY KEY,
  completed_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE mercadopago_webhooks (
  payment_id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'completed', 'ignored')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  received_at BIGINT NOT NULL,
  next_attempt_at BIGINT NOT NULL,
  lease_until BIGINT,
  last_error TEXT
);

CREATE INDEX orders_created_at_idx ON orders (created_at DESC);
CREATE INDEX orders_status_created_at_idx ON orders (status, created_at DESC);
CREATE INDEX orders_payment_status_idx ON orders (payment_status);
CREATE INDEX orders_coupon_code_idx ON orders (coupon_code) WHERE coupon_code IS NOT NULL;
CREATE INDEX order_items_product_id_idx ON order_items (product_id) WHERE product_id IS NOT NULL;
CREATE INDEX mercadopago_webhooks_due_idx
  ON mercadopago_webhooks (next_attempt_at, received_at)
  WHERE status = 'pending';
CREATE INDEX mercadopago_webhooks_lease_idx
  ON mercadopago_webhooks (lease_until)
  WHERE status = 'processing';

CREATE VIEW customers AS
SELECT DISTINCT ON (customer_json ->> 'email')
  customer_json ->> 'email' AS email,
  customer_json ->> 'name' AS name,
  customer_json ->> 'phone' AS phone
FROM orders
WHERE customer_json ->> 'email' IS NOT NULL
ORDER BY customer_json ->> 'email', created_at DESC, id;
