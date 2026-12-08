// Level 3: migrate the old store's customers and replay the old provider's webhook log.
//
// Design: the migration is a pure function of the two export files plus the plan catalog.
// Each run throws away the previous run's legacy subscriptions and rebuilds them, so running
// it twice leaves the same state (and returns the same report) as running it once.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCsv } from './csv.mjs';
import { verifySignature } from './webhook.mjs';
import { addSubscription, removeSubscription } from './store.mjs';
import { isValidEmail, normalizeEmail } from './http.mjs';

const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/;

function importCustomers(dataDir, plans) {
  const report = { rows_read: 0, imported: 0, rejected: [], warnings: [] };
  const customers = new Map();
  const csv = parseCsv(readFileSync(join(dataDir, 'customers.csv'), 'utf8'));
  for (const rec of csv.records) {
    report.rows_read++;
    const f = rec.fields;
    const rawEmail = f.email ?? '';
    const email = normalizeEmail(rawEmail);
    if (!isValidEmail(email)) {
      report.rejected.push({ line: rec.line, customer_id: f.customer_id, reason: `invalid email "${rawEmail}"` });
      continue;
    }
    if (customers.has(email)) {
      const first = customers.get(email);
      report.rejected.push({
        line: rec.line,
        customer_id: f.customer_id,
        reason: `duplicate of ${first.customer_id} (line ${first.line}); emails are not case-sensitive`,
      });
      continue;
    }
    const warn = (message) => report.warnings.push({ line: rec.line, customer_id: f.customer_id, message });
    if (rawEmail !== email) warn(`email "${rawEmail}" normalized to "${email}"`);
    const created = (f.created_at ?? '').trim();
    if (!ISO_UTC_RE.test(created)) warn(`created_at "${created}" is not ISO 8601 UTC`);
    const legacyPlan = (f.legacy_plan_id ?? '').trim();
    if (legacyPlan && !plans.has(legacyPlan)) warn(`legacy_plan_id "${legacyPlan}" is not a known plan`);
    customers.set(email, {
      line: rec.line,
      customer_id: (f.customer_id ?? '').trim(),
      email,
      full_name: (f.full_name ?? '').trim(),
      legacy_subscription_status: (f.legacy_subscription_status ?? '').trim(),
      legacy_plan_id: legacyPlan || null,
      created_at: ISO_UTC_RE.test(created) ? created : null,
    });
    report.imported++;
  }
  return { customers, report };
}

function readDeliveries(dataDir, secret) {
  const lines = readFileSync(join(dataDir, 'legacy_payment_events.jsonl'), 'utf8').split('\n');
  const deliveries = [];
  lines.forEach((line, idx) => {
    if (!line.trim()) return;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      deliveries.push({ delivery_id: `line_${idx + 1}`, invalid: 'delivery line is not valid JSON' });
      return;
    }
    const delivery_id = d.delivery_id ?? `line_${idx + 1}`;
    if (typeof d.body !== 'string') {
      deliveries.push({ delivery_id, invalid: 'delivery has no raw body' });
      return;
    }
    const sig = verifySignature(d.body, d.headers?.['x-legacy-signature'], secret, { toleranceSec: null });
    if (!sig.ok) {
      deliveries.push({ delivery_id, invalid: `bad signature: ${sig.reason}` });
      return;
    }
    let event;
    try {
      event = JSON.parse(d.body);
    } catch {
      deliveries.push({ delivery_id, invalid: 'body is not valid JSON' });
      return;
    }
    deliveries.push({ delivery_id, event, order: idx });
  });
  return deliveries;
}

export function runLegacyMigration(store, { dataDir, legacySecret }) {
  const { customers, report: customerReport } = importCustomers(dataDir, store.plans);
  const deliveries = readDeliveries(dataDir, legacySecret);
  const events = { deliveries_read: deliveries.length, applied: 0, skipped: [] };
  const skip = (d, reason) => events.skipped.push({ delivery_id: d.delivery_id, reason });

  // Drop the previous run's legacy state, so a re-run rebuilds from scratch.
  for (const sub of [...store.subscriptions.values()]) if (sub.source === 'legacy') removeSubscription(store, sub);
  store.customers = customers;

  // 1. Dedupe by event id (at-least-once delivery), keeping the first delivery.
  const firstById = new Map();
  const valid = [];
  for (const d of deliveries) {
    if (d.invalid) {
      skip(d, d.invalid);
      continue;
    }
    if (firstById.has(d.event.id)) {
      skip(d, `duplicate delivery of ${d.event.id} (already seen in ${firstById.get(d.event.id)})`);
      continue;
    }
    firstById.set(d.event.id, d.delivery_id);
    valid.push(d);
  }

  // 2. Apply in `created` order, not delivery order.
  valid.sort((a, b) => (a.event.created ?? 0) - (b.event.created ?? 0) || a.order - b.order);

  const state = new Map(); // email -> { status, plan_id, payment_id, amount_cents, last_created }
  for (const d of valid) {
    const { type, data = {}, created } = d.event;
    const email = normalizeEmail(data.customer_email);
    if (!['payment.succeeded', 'payment.failed', 'payment.refunded'].includes(type)) {
      skip(d, `unknown event type ${type}`);
      continue;
    }
    if (!customers.has(email)) {
      skip(d, `customer ${data.customer_email} is not in the customer export`);
      continue;
    }
    const plan = store.plans.get(data.plan_id);
    const s = state.get(email) ?? { status: 'none', plan_id: null, payment_id: null, amount_cents: null, last_created: 0 };

    if (type === 'payment.succeeded') {
      if (!plan) {
        skip(d, `plan ${data.plan_id} is not in the catalog (or was rejected at import)`);
        continue;
      }
      if (data.amount_cents !== plan.price_cents || data.currency !== plan.currency) {
        skip(d, `paid ${data.amount_cents} ${data.currency} but ${plan.plan_id} costs ${plan.price_cents} ${plan.currency}`);
        continue;
      }
      Object.assign(s, { status: 'active', plan_id: plan.plan_id, payment_id: data.payment_id, amount_cents: plan.price_cents });
    } else if (type === 'payment.failed') {
      if (s.status !== 'active') {
        Object.assign(s, { status: 'payment_failed', plan_id: data.plan_id ?? s.plan_id, payment_id: data.payment_id });
      }
    } else if (type === 'payment.refunded') {
      if (s.payment_id !== data.payment_id) {
        skip(d, `refund of ${data.payment_id}, which is not this customer's current subscription payment`);
        continue;
      }
      s.status = 'canceled';
    }
    s.last_created = created;
    state.set(email, s);
    events.applied++;
  }

  // 3. Materialize one legacy subscription per customer that ended with a status.
  //    Legacy subscriptions sort before any subscription made in the new store.
  for (const [email, s] of state) {
    const sub = {
      subscription_id: `sub_legacy_${customers.get(email).customer_id}`,
      source: 'legacy',
      customer_email: email,
      plan_id: s.plan_id,
      amount_cents: s.amount_cents,
      currency: 'USD',
      status: s.status,
      payment_id: null,
      events: [],
      order_key: -1_000_000_000_000 + s.last_created,
    };
    addSubscription(store, sub);
  }

  // 4. Flag customers whose old-store status disagrees with what the payment log proves.
  for (const c of customers.values()) {
    const derived = state.get(c.email)?.status ?? 'none';
    const legacy = c.legacy_subscription_status || 'none';
    if (derived !== legacy) {
      customerReport.warnings.push({
        line: c.line,
        customer_id: c.customer_id,
        message: `old store said "${legacy}", payment log gives "${derived}"; using "${derived}"`,
      });
    }
  }

  return { customers: customerReport, events };
}
