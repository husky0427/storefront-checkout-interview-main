// Pinecone storefront. Vanilla JS, hash routing. The card number goes straight to the
// payment service; the backend only ever sees order and subscription data.
const { BACKEND_URL, PAYMENT_URL } = window.CONFIG;
const app = document.getElementById('app');
const TEST_CARDS = [
  ['4242 4242 4242 4242', 'succeeds'],
  ['4000 0000 0000 0002', 'declined'],
  ['4000 0000 0000 9995', 'insufficient funds'],
  ['4000 0000 0000 0077', 'succeeds, webhook sent twice'],
];

// ---------- helpers ----------

const money = (cents) => `$${(cents / 100).toFixed(2)}`;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(base, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json?.error?.message ?? `${method} ${path} failed (${res.status})`);
  return json;
}
const backend = (m, p, b) => api(BACKEND_URL, m, p, b);
const confirmCard = (payment, card_number) =>
  api(PAYMENT_URL, 'POST', `/payments/${payment.id}/confirm`, { client_secret: payment.client_secret, card_number });

async function poll(fn, done, { timeoutMs = 15000, intervalMs = 500 } = {}) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (done(last)) return last;
    await sleep(intervalMs);
  }
  return last;
}

const cardField = () => `
  <label for="card">Card number</label>
  <input id="card" name="card" value="4242 4242 4242 4242" autocomplete="off" required />
  <div class="hint">Test cards: ${TEST_CARDS.map(([n, d]) => `<code>${n}</code> ${d}`).join(' · ')}</div>`;

// ---------- cart (localStorage, best-effort) ----------

let cart = {};
try { cart = JSON.parse(localStorage.getItem('cart') || '{}'); } catch { cart = {}; }
function saveCart() {
  try { localStorage.setItem('cart', JSON.stringify(cart)); } catch {}
  document.getElementById('cart-count').textContent = Object.values(cart).reduce((a, b) => a + b, 0);
}

// ---------- pages ----------

async function shop() {
  app.innerHTML = '<h2>Shop</h2><p class="muted">Loading…</p>';
  const products = await backend('GET', '/products');
  app.innerHTML = `<h2>Shop</h2><div class="grid">${products.map((p) => `
    <div class="card">
      <h3>${esc(p.name)}</h3>
      <div class="muted">${esc(p.sku)} · ${esc(p.category)}</div>
      <p class="muted">${esc(p.description)}</p>
      <div class="price">${money(p.price_cents)}</div>
      <div class="muted">${p.inventory > 0 ? `${p.inventory} in stock` : 'Out of stock'}</div>
      <p><button data-add="${esc(p.sku)}" ${p.inventory > 0 ? '' : 'disabled'}>Add to cart</button></p>
    </div>`).join('')}</div>`;
  app.querySelectorAll('[data-add]').forEach((b) => b.addEventListener('click', () => {
    cart[b.dataset.add] = (cart[b.dataset.add] ?? 0) + 1;
    saveCart();
    b.textContent = 'Added ✓';
    setTimeout(() => (b.textContent = 'Add to cart'), 800);
  }));
}

async function cartPage() {
  const skus = Object.keys(cart);
  if (!skus.length) {
    app.innerHTML = '<h2>Cart</h2><p>Your cart is empty. <a href="#shop">Go shopping</a>.</p>';
    return;
  }
  const products = await backend('GET', '/products');
  const bySku = Object.fromEntries(products.map((p) => [p.sku, p]));
  const lines = skus.map((sku) => ({ sku, qty: cart[sku], p: bySku[sku] }));
  const total = lines.reduce((s, l) => s + (l.p ? l.p.price_cents * l.qty : 0), 0);
  app.innerHTML = `
    <h2>Cart</h2>
    <table><tr><th>Product</th><th>Price</th><th>Qty</th><th>Subtotal</th><th></th></tr>
    ${lines.map((l) => `<tr>
      <td>${l.p ? esc(l.p.name) : `<span class="error">${esc(l.sku)} is no longer for sale</span>`}</td>
      <td>${l.p ? money(l.p.price_cents) : '—'}</td>
      <td><input type="number" min="1" value="${l.qty}" data-qty="${esc(l.sku)}" style="width:70px" /></td>
      <td>${l.p ? money(l.p.price_cents * l.qty) : '—'}</td>
      <td><button class="secondary" data-remove="${esc(l.sku)}">Remove</button></td></tr>`).join('')}
    <tr><th colspan="3">Total (final price is set by the store)</th><th>${money(total)}</th><th></th></tr></table>
    <h3>Checkout</h3>
    <form id="checkout" class="narrow">
      <label for="email">Email</label><input id="email" type="email" required placeholder="you@example.com" />
      ${cardField()}
      <p><button type="submit">Pay</button></p>
      <div id="result"></div>
    </form>`;
  app.querySelectorAll('[data-qty]').forEach((i) => i.addEventListener('change', () => {
    const n = parseInt(i.value, 10);
    if (n > 0) cart[i.dataset.qty] = n;
    saveCart();
    cartPage();
  }));
  app.querySelectorAll('[data-remove]').forEach((b) => b.addEventListener('click', () => {
    delete cart[b.dataset.remove];
    saveCart();
    cartPage();
  }));
  document.getElementById('checkout').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = ev.target.querySelector('button[type=submit]');
    const out = document.getElementById('result');
    btn.disabled = true;
    try {
      out.innerHTML = 'Creating order…';
      const order = await backend('POST', '/orders', {
        customer_email: document.getElementById('email').value,
        items: Object.entries(cart).map(([sku, quantity]) => ({ sku, quantity })),
      });
      out.innerHTML = `Order <code>${order.order_id}</code> for ${money(order.amount_cents)}. Paying…`;
      const pay = await confirmCard(order.payment, document.getElementById('card').value);
      out.innerHTML = `Card result: <span class="status ${pay.status}">${pay.status}</span>
        ${pay.failure_reason ? `(${esc(pay.failure_reason)})` : ''}. Waiting for the store to confirm…`;
      const final = await poll(() => backend('GET', `/orders/${order.order_id}`), (o) => o.status !== 'pending_payment');
      out.innerHTML = `Order <code>${order.order_id}</code>: <span class="status ${final.status}">${final.status}</span>`;
      if (final.status === 'paid') { cart = {}; saveCart(); }
      else btn.disabled = false;
    } catch (err) {
      out.innerHTML = `<span class="error">${esc(err.message)}</span>`;
      btn.disabled = false;
    }
  });
}

async function subscribe() {
  const plans = await backend('GET', '/plans');
  app.innerHTML = `
    <h2>Membership</h2>
    <form id="sub" class="narrow">
      <label for="plan">Plan</label>
      <select id="plan">${plans.map((p) => `<option value="${esc(p.plan_id)}">${esc(p.name)}: ${money(p.price_cents)} / ${p.interval}</option>`).join('')}</select>
      <label for="email">Email</label><input id="email" type="email" required placeholder="you@example.com" />
      ${cardField()}
      <p><button type="submit">Subscribe</button></p>
      <div id="result"></div>
    </form>
    <h3>Check a membership</h3>
    <form id="lookup" class="narrow row">
      <input id="lookup-email" type="email" required placeholder="you@example.com" />
      <button type="submit" style="flex:0">Check</button>
    </form>
    <div id="lookup-result"></div>`;

  document.getElementById('sub').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const out = document.getElementById('result');
    const btn = ev.target.querySelector('button[type=submit]');
    const email = document.getElementById('email').value;
    btn.disabled = true;
    try {
      const sub = await backend('POST', '/subscriptions', { customer_email: email, plan_id: document.getElementById('plan').value });
      out.innerHTML = `Status: <span class="status ${sub.status}">${sub.status}</span>. Paying…`;
      const pay = await confirmCard(sub.payment, document.getElementById('card').value);
      out.innerHTML = `Card result: <span class="status ${pay.status}">${pay.status}</span>. Status: <span class="status pending">pending</span>…`;
      const final = await poll(() => backend('GET', `/customers/${encodeURIComponent(email)}/subscription`), (s) => s.status !== 'pending');
      out.innerHTML = `Status: <span class="status ${final.status}">${final.status}</span> (${esc(final.plan_id)})`;
    } catch (err) {
      out.innerHTML = `<span class="error">${esc(err.message)}</span>`;
    }
    btn.disabled = false;
  });

  document.getElementById('lookup').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const email = document.getElementById('lookup-email').value;
    const s = await backend('GET', `/customers/${encodeURIComponent(email)}/subscription`);
    document.getElementById('lookup-result').innerHTML =
      `<p>${esc(s.customer_email)}: <span class="status ${s.status}">${s.status}</span> ${s.plan_id ? esc(s.plan_id) : ''}</p>`;
  });
}

function reportTable(rows, cols) {
  if (!rows.length) return '<p class="muted">None.</p>';
  return `<table><tr>${cols.map((c) => `<th>${c}</th>`).join('')}</tr>${rows
    .map((r) => `<tr>${cols.map((c) => `<td>${esc(r[c])}</td>`).join('')}</tr>`).join('')}</table>`;
}

function reportSection(title, s, idCol) {
  return `<h3>${title}</h3>
    <p>Read <b>${s.rows_read}</b> · imported <b>${s.imported}</b> · rejected <b>${s.rejected.length}</b> · warnings <b>${(s.warnings ?? []).length}</b></p>
    <h4>Rejected</h4>${reportTable(s.rejected, ['line', idCol, 'reason'])}
    <h4>Warnings</h4>${reportTable(s.warnings ?? [], ['line', idCol, 'message'])}`;
}

async function admin() {
  const [products, report] = await Promise.all([backend('GET', '/admin/products'), backend('GET', '/admin/import-report')]);
  app.innerHTML = `
    <h2>Admin</h2>
    <section>
      <h3>Add product</h3>
      <form id="add" class="narrow">
        <div class="row"><div><label>SKU</label><input name="sku" required /></div>
        <div><label>Name</label><input name="name" required /></div></div>
        <label>Description</label><input name="description" />
        <div class="row"><div><label>Category</label><input name="category" /></div>
        <div><label>Price (USD)</label><input name="price" required placeholder="18.00" /></div>
        <div><label>Inventory</label><input name="inventory" type="number" min="0" step="1" value="10" required /></div></div>
        <p><button type="submit">Add product</button></p><div id="add-result"></div>
      </form>
    </section>
    <section>
      <h3>Restock</h3>
      <form id="restock" class="narrow row">
        <div><label>Product</label><select name="sku">${products.map((p) => `<option value="${esc(p.sku)}">${esc(p.sku)} (${p.inventory}${p.status === 'archived' ? ', archived' : ''})</option>`).join('')}</select></div>
        <div><label>Quantity</label><input name="quantity" type="number" min="1" step="1" value="10" required /></div>
        <button type="submit" style="flex:0">Restock</button>
      </form>
      <div id="restock-result"></div>
    </section>
    <section>
      <h3>Legacy migration</h3>
      <p><button id="migrate" class="secondary">Run legacy subscriber migration</button></p>
      <div id="migrate-result"></div>
    </section>
    <section>
      <h2>Import report</h2>
      ${reportSection('Products (data/products.csv)', report.products, 'sku')}
      ${reportSection('Plans (data/plans.csv)', report.plans, 'plan_id')}
    </section>`;

  document.getElementById('add').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    const out = document.getElementById('add-result');
    const price = String(f.get('price')).trim();
    if (!/^\d+(\.\d{1,2})?$/.test(price)) {
      out.innerHTML = '<span class="error">Price must look like 18 or 18.00</span>';
      return;
    }
    const [dollars, cents = ''] = price.split('.');
    try {
      const p = await backend('POST', '/products', {
        sku: f.get('sku'), name: f.get('name'), description: f.get('description'), category: f.get('category'),
        price_cents: Number(dollars) * 100 + Number(cents.padEnd(2, '0')), currency: 'USD',
        inventory: Number(f.get('inventory')),
      });
      out.innerHTML = `Added <b>${esc(p.sku)}</b> at ${money(p.price_cents)}. <a href="#shop">See it in the shop</a>.`;
    } catch (err) {
      out.innerHTML = `<span class="error">${esc(err.message)}</span>`;
    }
  });

  document.getElementById('restock').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    try {
      const p = await backend('POST', `/products/${encodeURIComponent(f.get('sku'))}/restock`, { quantity: Number(f.get('quantity')) });
      document.getElementById('restock-result').innerHTML = `${esc(p.sku)} now has <b>${p.inventory}</b> in stock.`;
      setTimeout(admin, 1200);
    } catch (err) {
      document.getElementById('restock-result').innerHTML = `<span class="error">${esc(err.message)}</span>`;
    }
  });

  document.getElementById('migrate').addEventListener('click', async () => {
    const r = await backend('POST', '/admin/migrations/legacy');
    document.getElementById('migrate-result').innerHTML = `
      ${reportSection('Customers (data/customers.csv)', r.customers, 'customer_id')}
      <h3>Events (legacy_payment_events.jsonl)</h3>
      <p>Read <b>${r.events.deliveries_read}</b> · applied <b>${r.events.applied}</b> · skipped <b>${r.events.skipped.length}</b></p>
      ${reportTable(r.events.skipped, ['delivery_id', 'reason'])}`;
  });
}

// ---------- router ----------

const pages = { shop, cart: cartPage, subscribe, admin };
async function render() {
  const page = pages[location.hash.slice(1)] ?? shop;
  try { await page(); } catch (err) {
    app.innerHTML = `<p class="error">Could not load: ${esc(err.message)}. Is the backend running at ${esc(BACKEND_URL)}?</p>`;
  }
}
window.addEventListener('hashchange', render);
saveCart();
render();
