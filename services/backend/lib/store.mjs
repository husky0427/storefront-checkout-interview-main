// In-memory state and the business rules for orders and subscriptions.
import { randomBytes } from 'node:crypto';
import { normalizeEmail } from './http.mjs';

export const newId = (prefix) => `${prefix}_${randomBytes(8).toString('hex')}`;

export function createStore({ products, plans }) {
  return {
    products, // sku -> product
    plans, // plan_id -> plan
    orders: new Map(), // order_id -> order
    subscriptions: new Map(), // subscription_id -> subscription
    subsByEmail: new Map(), // email -> [subscription]
    paymentIndex: new Map(), // payment_id -> { kind: 'order' | 'subscription', id }
    processedEvents: new Set(), // event ids already applied (live webhooks)
    customers: new Map(), // email -> customer (legacy migration)
    seq: 0, // monotonic counter for "most recent"
  };
}

// ---------- events: apply each once, in `created` order ----------

const byCreated = (a, b) => a.created - b.created || a.seq - b.seq;

/** Order status is derived by replaying its payment events in `created` order. */
export function recomputeOrder(store, order) {
  let status = 'pending_payment';
  for (const e of [...order.events].sort(byCreated)) {
    if (e.type === 'payment.succeeded') {
      if (e.amount_cents === order.amount_cents && e.currency === order.currency) status = 'paid';
    } else if (e.type === 'payment.failed') {
      if (status !== 'paid') status = 'payment_failed';
    }
    // payment.refunded on an order: the spec defines no order status for it, so we record the
    // event but leave the status alone (see SOLUTION.md, known gaps).
  }
  order.status = status;

  // Inventory goes down exactly once, the first time the order becomes paid.
  if (status === 'paid' && !order.inventory_applied) {
    order.inventory_applied = true;
    for (const item of order.items) {
      const p = store.products.get(item.sku);
      if (!p) continue;
      if (p.inventory < item.quantity) {
        // Paid but we no longer have the stock (another order paid first). Keep inventory >= 0
        // and flag the order for a person to resolve (refund or backorder).
        order.needs_attention = `oversold ${item.sku}: wanted ${item.quantity}, had ${p.inventory}`;
        p.inventory = 0;
      } else {
        p.inventory -= item.quantity;
      }
      p.updated_at = new Date().toISOString();
    }
  }
}

/** Subscription status per SPEC section 3, replayed in `created` order. */
export function recomputeSubscription(store, sub) {
  let status = 'pending';
  for (const e of [...sub.events].sort(byCreated)) {
    if (e.type === 'payment.succeeded') {
      if (e.amount_cents === sub.amount_cents && e.currency === sub.currency) status = 'active';
    } else if (e.type === 'payment.failed') {
      if (status !== 'active') status = 'payment_failed';
    } else if (e.type === 'payment.refunded') {
      status = 'canceled';
    }
  }
  sub.status = status;
}

/**
 * Apply one verified live webhook event. Idempotent by event id.
 * Returns a short string describing what happened (for logs / the response).
 */
export function applyPaymentEvent(store, event) {
  if (!event || typeof event !== 'object' || typeof event.id !== 'string') return 'ignored: no event id';
  if (store.processedEvents.has(event.id)) return 'duplicate: already applied';
  const data = event.data ?? {};
  const known = ['payment.succeeded', 'payment.failed', 'payment.refunded'];
  if (!known.includes(event.type)) {
    store.processedEvents.add(event.id);
    return `ignored: unknown event type ${event.type}`;
  }

  // Trust our own payment_id -> target mapping over metadata.
  const target = store.paymentIndex.get(data.payment_id);
  if (!target) {
    store.processedEvents.add(event.id);
    return 'ignored: unknown payment';
  }

  const e = {
    id: event.id,
    type: event.type,
    created: Number(event.created) || 0,
    seq: ++store.seq,
    amount_cents: data.amount_cents,
    currency: data.currency,
  };

  if (target.kind === 'order') {
    const order = store.orders.get(target.id);
    if (e.type === 'payment.succeeded' && (e.amount_cents !== order.amount_cents || e.currency !== order.currency)) {
      console.warn(`[webhook] ${event.id}: amount ${e.amount_cents} ${e.currency} does not match order ${order.order_id}`);
    }
    order.events.push(e);
    recomputeOrder(store, order);
  } else {
    const sub = store.subscriptions.get(target.id);
    sub.events.push(e);
    recomputeSubscription(store, sub);
  }
  store.processedEvents.add(event.id);
  return 'applied';
}

// ---------- subscriptions ----------

export function addSubscription(store, sub) {
  store.subscriptions.set(sub.subscription_id, sub);
  const list = store.subsByEmail.get(sub.customer_email) ?? [];
  list.push(sub);
  store.subsByEmail.set(sub.customer_email, list);
}

export function removeSubscription(store, sub) {
  store.subscriptions.delete(sub.subscription_id);
  const list = (store.subsByEmail.get(sub.customer_email) ?? []).filter((s) => s !== sub);
  if (list.length) store.subsByEmail.set(sub.customer_email, list);
  else store.subsByEmail.delete(sub.customer_email);
  if (sub.payment_id) store.paymentIndex.delete(sub.payment_id);
}

export function latestSubscription(store, email) {
  const list = store.subsByEmail.get(normalizeEmail(email)) ?? [];
  let latest = null;
  for (const s of list) if (!latest || s.order_key > latest.order_key) latest = s;
  return latest;
}

export function hasActiveSubscription(store, email) {
  return (store.subsByEmail.get(normalizeEmail(email)) ?? []).some((s) => s.status === 'active');
}
