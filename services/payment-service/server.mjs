// Fake payment processor: creates payments, confirms test cards, sends signed webhooks.
import { createServer } from 'node:http';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const config = {
  port: Number(process.env.PORT ?? 4242),
  apiKey: process.env.PAYMENT_API_KEY ?? 'sk_test_pinecone_local',
  webhookSecret: process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_test_pinecone_local',
  webhookUrl: process.env.WEBHOOK_URL ?? 'http://localhost:4000/webhooks/payments',
};

const payments = new Map(); // id -> payment (internal, includes secret)
const idempotency = new Map(); // key -> payment id

const rid = (prefix, bytes = 12) => `${prefix}_${randomBytes(bytes).toString('hex')}`;

// ---------- http helpers ----------

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        const v = JSON.parse(raw);
        if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
        resolve(v);
      } catch {
        reject(new HttpError(400, 'invalid_json', 'Body must be a JSON object'));
      }
    });
    req.on('error', reject);
  });
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

function requireApiKey(req) {
  const m = /^Bearer\s+(.+)$/.exec(req.headers.authorization ?? '');
  if (!m || !safeEqual(m[1].trim(), config.apiKey)) throw new HttpError(401, 'unauthorized', 'Missing or invalid API key');
}

// Public view: never includes the card number or (for GET) the client secret.
function view(p, { withSecret = false } = {}) {
  const v = {
    id: p.id,
    status: p.status,
    amount_cents: p.amount_cents,
    currency: p.currency,
    description: p.description,
    metadata: p.metadata,
    failure_reason: p.failure_reason,
    card_last4: p.card_last4,
    created: p.created,
  };
  if (withSecret) v.client_secret = p.client_secret;
  return v;
}

// ---------- test cards ----------

const CARDS = {
  '4242424242424242': { status: 'succeeded', failure_reason: null, deliveries: 1 },
  '4000000000000002': { status: 'failed', failure_reason: 'card_declined', deliveries: 1 },
  '4000000000009995': { status: 'failed', failure_reason: 'insufficient_funds', deliveries: 1 },
  '4000000000000077': { status: 'succeeded', failure_reason: null, deliveries: 2 },
};
const outcomeFor = (card) => CARDS[card] ?? { status: 'failed', failure_reason: 'card_declined', deliveries: 1 };

// ---------- webhooks ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sign(raw) {
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', config.webhookSecret).update(`${t}.${raw}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

/** Deliver one event with retries (1 try + 4 retries, exponential backoff). Re-signs each attempt. */
async function deliver(event, label) {
  const raw = JSON.stringify(event);
  const delays = [0, 500, 1000, 2000, 4000];
  for (let i = 0; i < delays.length; i++) {
    if (delays[i]) await sleep(delays[i]);
    try {
      const res = await fetch(config.webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-payment-signature': sign(raw) },
        body: raw,
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        console.log(`[payment-service] webhook ${event.id} (${label}) delivered, attempt ${i + 1}`);
        return;
      }
      console.warn(`[payment-service] webhook ${event.id} got ${res.status}, attempt ${i + 1}`);
    } catch (err) {
      console.warn(`[payment-service] webhook ${event.id} failed: ${err.cause?.code ?? err.message}, attempt ${i + 1}`);
    }
  }
  console.error(`[payment-service] webhook ${event.id} gave up after ${delays.length} attempts`);
}

function sendWebhooks(p, deliveries) {
  const event = {
    id: rid('evt'),
    type: p.status === 'succeeded' ? 'payment.succeeded' : 'payment.failed',
    created: Math.floor(Date.now() / 1000),
    data: {
      payment_id: p.id,
      status: p.status,
      amount_cents: p.amount_cents,
      currency: p.currency,
      failure_reason: p.failure_reason,
      metadata: p.metadata,
    },
  };
  // Fire and forget: the confirm response must not wait on the backend.
  deliver(event, 'delivery 1');
  if (deliveries > 1) setTimeout(() => deliver(event, 'duplicate delivery'), 300);
}

// ---------- handlers ----------

async function createPayment(req) {
  requireApiKey(req);
  const body = await readJson(req);
  const key = req.headers['idempotency-key'];
  if (key && idempotency.has(key)) {
    return [200, view(payments.get(idempotency.get(key)), { withSecret: true })];
  }
  if (!Number.isInteger(body.amount_cents) || body.amount_cents <= 0) {
    throw new HttpError(400, 'invalid_amount', 'amount_cents must be a positive integer');
  }
  const currency = body.currency ?? 'USD';
  if (currency !== 'USD') throw new HttpError(400, 'invalid_currency', 'currency must be USD');
  if (body.metadata !== undefined && (typeof body.metadata !== 'object' || body.metadata === null || Array.isArray(body.metadata))) {
    throw new HttpError(400, 'invalid_metadata', 'metadata must be an object');
  }
  const id = rid('pay');
  const p = {
    id,
    status: 'requires_confirmation',
    amount_cents: body.amount_cents,
    currency,
    description: typeof body.description === 'string' ? body.description : null,
    metadata: body.metadata ?? {},
    client_secret: `${id}_secret_${randomBytes(12).toString('hex')}`,
    failure_reason: null,
    card_last4: null,
    created: Math.floor(Date.now() / 1000),
  };
  payments.set(id, p);
  if (key) idempotency.set(key, id);
  return [201, view(p, { withSecret: true })];
}

async function confirmPayment(req, id) {
  const body = await readJson(req);
  const p = payments.get(id);
  if (!p) throw new HttpError(404, 'not_found', `Unknown payment ${id}`);
  if (typeof body.client_secret !== 'string' || !safeEqual(body.client_secret, p.client_secret)) {
    throw new HttpError(401, 'invalid_client_secret', 'Wrong client secret');
  }
  const card = typeof body.card_number === 'string' ? body.card_number.replace(/ /g, '') : '';
  if (!/^\d{16}$/.test(card)) throw new HttpError(400, 'invalid_card', 'card_number must be 16 digits');
  if (p.status !== 'requires_confirmation') throw new HttpError(409, 'already_confirmed', 'Payment was already confirmed');

  const outcome = outcomeFor(card);
  p.status = outcome.status;
  p.failure_reason = outcome.failure_reason;
  p.card_last4 = card.slice(-4); // the full number is never stored
  sendWebhooks(p, outcome.deliveries);
  return [200, {
    id: p.id, status: p.status, failure_reason: p.failure_reason, card_last4: p.card_last4,
    amount_cents: p.amount_cents, currency: p.currency,
  }];
}

const server = createServer(async (req, res) => {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type,authorization,idempotency-key');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }
  const { pathname } = new URL(req.url, 'http://localhost');
  try {
    let m;
    let result;
    if (req.method === 'GET' && pathname === '/health') result = [200, { status: 'ok' }];
    else if (req.method === 'POST' && pathname === '/payments') result = await createPayment(req);
    else if (req.method === 'POST' && (m = /^\/payments\/([^/]+)\/confirm\/?$/.exec(pathname))) {
      result = await confirmPayment(req, decodeURIComponent(m[1]));
    } else if (req.method === 'GET' && (m = /^\/payments\/([^/]+)\/?$/.exec(pathname))) {
      requireApiKey(req);
      const p = payments.get(decodeURIComponent(m[1]));
      if (!p) throw new HttpError(404, 'not_found', 'Unknown payment');
      result = [200, view(p)];
    } else throw new HttpError(404, 'not_found', `No route for ${req.method} ${pathname}`);
    send(res, ...result);
  } catch (err) {
    if (err instanceof HttpError) return send(res, err.status, { error: { code: err.code, message: err.message } });
    console.error(err);
    send(res, 500, { error: { code: 'internal_error', message: 'Something went wrong' } });
  }
});

server.listen(config.port, () => console.log(`[payment-service] listening on http://localhost:${config.port}`));
