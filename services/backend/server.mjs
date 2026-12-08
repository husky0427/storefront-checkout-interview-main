// Pinecone backend: products, inventory, plans, orders, subscriptions, webhook receiver.
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  badRequest, conflict, cors, HttpError, isValidEmail, makeRouter, normalizeEmail, notFound,
  readJson, readRaw, sendError, sendJson,
} from './lib/http.mjs';
import { canonicalSku, loadCatalog, productFromApi } from './lib/catalog.mjs';
import {
  addSubscription, applyPaymentEvent, createStore, hasActiveSubscription, latestSubscription, newId,
} from './lib/store.mjs';
import { verifySignature } from './lib/webhook.mjs';
import { runLegacyMigration } from './lib/migration.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const config = {
  port: Number(process.env.PORT ?? 4000),
  dataDir: resolve(process.env.DATA_DIR ?? join(here, '../../data')),
  paymentUrl: process.env.PAYMENT_URL ?? 'http://localhost:4242',
  paymentApiKey: process.env.PAYMENT_API_KEY ?? 'sk_test_pinecone_local',
  webhookSecret: process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_test_pinecone_local',
  legacySecret: process.env.LEGACY_WEBHOOK_SECRET ?? 'whsec_legacy_pinecone_2025',
};

const catalog = loadCatalog(config.dataDir);
const store = createStore(catalog);
const importReport = catalog.report;
console.log(
  `[backend] imported ${importReport.products.imported}/${importReport.products.rows_read} products, ` +
    `${importReport.plans.imported}/${importReport.plans.rows_read} plans from ${config.dataDir}`,
);

// ---------- payment service client ----------

async function createPayment({ amount_cents, description, metadata, idempotencyKey }) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(`${config.paymentUrl}/payments`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${config.paymentApiKey}`,
          'idempotency-key': idempotencyKey, // makes our retries safe
        },
        body: JSON.stringify({ amount_cents, currency: 'USD', description, metadata }),
        signal: AbortSignal.timeout(5000),
      });
      const body = await res.json().catch(() => ({}));
      if (res.ok) return body;
      if (res.status < 500) throw new HttpError(502, 'payment_error', `Payment service refused: ${res.status}`);
      lastErr = new Error(`payment service ${res.status}`);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 200 * 2 ** attempt));
  }
  console.error('[backend] payment service unavailable:', lastErr?.message);
  throw new HttpError(502, 'payment_unavailable', 'Payment service is unavailable, please try again');
}

// ---------- views ----------

const publicProduct = (p) => ({
  sku: p.sku,
  name: p.name,
  description: p.description,
  category: p.category,
  price_cents: p.price_cents,
  currency: p.currency,
  inventory: p.inventory,
});

const adminProduct = (p) => ({ ...publicProduct(p), status: p.status, updated_at: p.updated_at });

const publicPlan = (p) => ({
  plan_id: p.plan_id, name: p.name, price_cents: p.price_cents, currency: p.currency, interval: p.interval,
});

function orderView(o, { withSecret = false } = {}) {
  const view = {
    order_id: o.order_id,
    status: o.status,
    customer_email: o.customer_email,
    items: o.items,
    amount_cents: o.amount_cents,
    currency: o.currency,
    payment: { id: o.payment.id },
    created_at: o.created_at,
  };
  if (withSecret) view.payment.client_secret = o.payment.client_secret;
  return view;
}

function subscriptionView(s, { withSecret = false } = {}) {
  const view = {
    subscription_id: s.subscription_id,
    status: s.status,
    customer_email: s.customer_email,
    plan_id: s.plan_id,
    amount_cents: s.amount_cents,
    currency: s.currency,
    payment: { id: s.payment_id },
  };
  if (withSecret) view.payment.client_secret = s.client_secret;
  return view;
}

const sellable = (sku) => {
  const p = store.products.get(canonicalSku(sku));
  return p && p.status === 'active' ? p : null;
};

const isPosInt = (n) => Number.isInteger(n) && n > 0;

// ---------- routes ----------

const routes = [
  ['GET', '/health', async () => [200, { status: 'ok' }]],

  ['GET', '/products', async () => [200, [...store.products.values()].filter((p) => p.status === 'active').map(publicProduct)]],

  ['GET', '/products/:sku', async ({ params }) => {
    const p = sellable(params.sku);
    if (!p) throw notFound(`No product for sale under SKU ${params.sku}`);
    return [200, publicProduct(p)];
  }],

  ['POST', '/products', async ({ req }) => {
    const body = await readJson(req);
    const { product, error } = productFromApi(body);
    if (error) throw badRequest(error, 'invalid_product');
    if (store.products.has(product.sku)) throw conflict(`SKU ${product.sku} already exists`, 'sku_exists');
    store.products.set(product.sku, product);
    return [201, adminProduct(product)];
  }],

  ['POST', '/products/:sku/restock', async ({ req, params }) => {
    const body = await readJson(req);
    if (!isPosInt(body.quantity)) throw badRequest('quantity must be a positive integer', 'invalid_quantity');
    const p = store.products.get(canonicalSku(params.sku));
    if (!p) throw notFound(`Unknown SKU ${params.sku}`);
    p.inventory += body.quantity;
    p.updated_at = new Date().toISOString();
    return [200, adminProduct(p)];
  }],

  ['GET', '/plans', async () => [200, [...store.plans.values()].filter((p) => p.active).map(publicPlan)]],

  ['POST', '/orders', async ({ req }) => {
    const body = await readJson(req);
    if (!isValidEmail(body.customer_email)) throw badRequest('customer_email must be a valid email address', 'invalid_email');
    if (!Array.isArray(body.items) || body.items.length === 0) throw badRequest('items must be a non-empty list', 'invalid_items');

    // Merge repeated SKUs, validate, and price on the server (client prices are ignored).
    const wanted = new Map();
    for (const item of body.items) {
      if (!item || typeof item.sku !== 'string' || !item.sku.trim()) throw badRequest('each item needs a sku', 'invalid_items');
      if (!isPosInt(item.quantity)) throw badRequest('quantity must be a positive integer', 'invalid_quantity');
      const sku = canonicalSku(item.sku);
      wanted.set(sku, (wanted.get(sku) ?? 0) + item.quantity);
    }
    const items = [];
    for (const [sku, quantity] of wanted) {
      const p = sellable(sku);
      if (!p) throw notFound(`No product for sale under SKU ${sku}`, 'unknown_sku');
      if (quantity > p.inventory) throw conflict(`Only ${p.inventory} left of ${p.sku}`, 'insufficient_inventory');
      items.push({ sku: p.sku, name: p.name, quantity, unit_price_cents: p.price_cents });
    }
    const amount_cents = items.reduce((sum, i) => sum + i.quantity * i.unit_price_cents, 0);

    const order_id = newId('ord');
    const payment = await createPayment({
      amount_cents,
      description: `Order ${order_id}`,
      metadata: { order_id },
      idempotencyKey: order_id,
    });
    const order = {
      order_id,
      status: 'pending_payment',
      customer_email: normalizeEmail(body.customer_email),
      items,
      amount_cents,
      currency: 'USD',
      payment: { id: payment.id, client_secret: payment.client_secret },
      events: [],
      inventory_applied: false,
      created_at: new Date().toISOString(),
    };
    store.orders.set(order_id, order);
    store.paymentIndex.set(payment.id, { kind: 'order', id: order_id });
    return [201, orderView(order, { withSecret: true })];
  }],

  ['GET', '/orders/:id', async ({ params }) => {
    const o = store.orders.get(params.id);
    if (!o) throw notFound(`Unknown order ${params.id}`);
    return [200, orderView(o)];
  }],

  ['POST', '/subscriptions', async ({ req }) => {
    const body = await readJson(req);
    if (!isValidEmail(body.customer_email)) throw badRequest('customer_email must be a valid email address', 'invalid_email');
    if (typeof body.plan_id !== 'string' || !body.plan_id.trim()) throw badRequest('plan_id is required', 'invalid_plan');
    const plan = store.plans.get(body.plan_id.trim());
    if (!plan || !plan.active) throw notFound(`No plan for sale with id ${body.plan_id}`, 'unknown_plan');
    const email = normalizeEmail(body.customer_email);
    if (hasActiveSubscription(store, email)) throw conflict(`${email} already has an active subscription`, 'already_subscribed');

    const subscription_id = newId('sub');
    const payment = await createPayment({
      amount_cents: plan.price_cents,
      description: `Subscription ${subscription_id} (${plan.plan_id})`,
      metadata: { subscription_id },
      idempotencyKey: subscription_id,
    });
    const sub = {
      subscription_id,
      source: 'live',
      status: 'pending',
      customer_email: email,
      plan_id: plan.plan_id,
      amount_cents: plan.price_cents,
      currency: plan.currency,
      payment_id: payment.id,
      client_secret: payment.client_secret,
      events: [],
      order_key: ++store.seq,
    };
    addSubscription(store, sub);
    store.paymentIndex.set(payment.id, { kind: 'subscription', id: subscription_id });
    return [201, subscriptionView(sub, { withSecret: true })];
  }],

  ['GET', '/customers/:email/subscription', async ({ params }) => {
    const email = normalizeEmail(params.email);
    const s = latestSubscription(store, email);
    if (!s) return [200, { customer_email: email, status: 'none', plan_id: null }];
    return [200, { customer_email: email, status: s.status, plan_id: s.plan_id, subscription_id: s.subscription_id }];
  }],

  ['GET', '/admin/import-report', async () => [200, importReport]],

  ['GET', '/admin/products', async () => [200, [...store.products.values()].map(adminProduct)]],

  ['POST', '/admin/migrations/legacy', async () => [
    200,
    runLegacyMigration(store, { dataDir: config.dataDir, legacySecret: config.legacySecret }),
  ]],

  ['POST', '/webhooks/payments', async ({ req }) => {
    const raw = await readRaw(req); // exact bytes; never re-serialize before verifying
    const check = verifySignature(raw, req.headers['x-payment-signature'], config.webhookSecret);
    if (!check.ok) throw new HttpError(401, 'invalid_signature', check.reason);
    let event;
    try {
      event = JSON.parse(raw.toString('utf8'));
    } catch {
      throw badRequest('Body is not valid JSON', 'invalid_json');
    }
    const result = applyPaymentEvent(store, event);
    console.log(`[webhook] ${event?.id} ${event?.type} -> ${result}`);
    return [200, { received: true, result }];
  }],
];

const route = makeRouter(routes);

const server = createServer(async (req, res) => {
  cors(res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }
  const { pathname } = new URL(req.url, 'http://localhost');
  const match = route(req.method, pathname);
  try {
    if (!match.handler) {
      throw match.pathMatched
        ? new HttpError(405, 'method_not_allowed', `${req.method} not allowed on ${pathname}`)
        : notFound(`No route for ${req.method} ${pathname}`);
    }
    const [status, body] = await match.handler({ req, params: match.params });
    sendJson(res, status, body);
  } catch (err) {
    sendError(res, err);
  }
});

server.listen(config.port, () => console.log(`[backend] listening on http://localhost:${config.port}`));
