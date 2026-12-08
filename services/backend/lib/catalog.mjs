// Product and plan rules (SPEC section 2) and the startup CSV import with its report.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCsv } from './csv.mjs';

export const SKU_RE = /^[A-Z0-9-]+$/;
const INT_RE = /^-?\d+$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/;

export const canonicalSku = (s) => (typeof s === 'string' ? s.trim().toUpperCase() : '');

/** Mojibake like "CafÃ©": UTF-8 bytes that were decoded as Latin-1. Returns the repaired string or null. */
function repairMojibake(s) {
  if (!/[ÃÂ][\u0080-ÿ]/.test(s)) return null;
  try {
    const bytes = Buffer.from(s, 'latin1');
    const fixed = bytes.toString('utf8');
    if (fixed.includes('�')) return null;
    return fixed;
  } catch {
    return null;
  }
}

/**
 * Validate one product CSV row. Returns { product, warnings } or { error }.
 * Policy: reject anything whose meaning we would have to guess (units, stock, currency);
 * normalize harmless formatting (case, whitespace, encoding) and record a warning.
 */
export function productFromCsv(f) {
  const warnings = [];
  const rawSku = f.sku ?? '';
  const sku = canonicalSku(rawSku);
  if (!sku) return { error: 'missing sku' };
  if (!SKU_RE.test(sku)) return { error: `sku "${rawSku}" has characters outside A-Z, 0-9 and -` };
  if (rawSku !== sku) warnings.push(`sku "${rawSku}" normalized to "${sku}"`);

  let name = (f.name ?? '').trim();
  if (!name) return { error: 'missing name (customers would see a blank product)' };
  const fixedName = repairMojibake(name);
  if (fixedName) {
    warnings.push(`name "${name}" looked mis-encoded; repaired to "${fixedName}"`);
    name = fixedName;
  }

  const priceRaw = (f.price_cents ?? '').trim();
  if (!INT_RE.test(priceRaw)) {
    return { error: `price_cents "${priceRaw}" is not a whole number of cents (looks like dollars?); not guessing the unit` };
  }
  const price_cents = Number(priceRaw);
  if (price_cents <= 0) return { error: `price_cents ${price_cents} must be greater than 0` };

  const currencyRaw = (f.currency ?? '').trim();
  const currency = currencyRaw.toUpperCase();
  if (currency !== 'USD') return { error: `currency "${currencyRaw}" is not USD; the store sells in USD only` };
  if (currencyRaw !== currency) warnings.push(`currency "${currencyRaw}" normalized to "USD"`);

  const invRaw = (f.inventory ?? '').trim();
  if (!INT_RE.test(invRaw)) return { error: `inventory "${invRaw}" is not a whole number` };
  const inventory = Number(invRaw);
  if (inventory < 0) return { error: `inventory ${inventory} is negative` };

  const statusRaw = f.status ?? '';
  const status = statusRaw.trim().toLowerCase();
  if (status !== 'active' && status !== 'archived') return { error: `status "${statusRaw}" is not active or archived` };
  if (statusRaw !== status) warnings.push(`status "${statusRaw}" normalized to "${status}"`);

  const updatedRaw = (f.updated_at ?? '').trim();
  let updated_at = null;
  if (ISO_UTC_RE.test(updatedRaw) && !Number.isNaN(Date.parse(updatedRaw))) {
    updated_at = new Date(updatedRaw).toISOString();
  } else {
    warnings.push(`updated_at "${updatedRaw}" is not ISO 8601 UTC; left empty`);
  }

  if (price_cents >= 100_000) {
    warnings.push(`price $${(price_cents / 100).toFixed(2)} is unusually high; please check`);
  }

  return {
    product: {
      sku,
      name,
      description: (f.description ?? '').trim(),
      category: (f.category ?? '').trim(),
      price_cents,
      currency: 'USD',
      inventory,
      status,
      updated_at,
    },
    warnings,
  };
}

/** Validate a product from the admin API. Throws a message string on failure. */
export function productFromApi(body) {
  const sku = canonicalSku(body.sku);
  if (!sku) return { error: 'sku is required' };
  if (!SKU_RE.test(sku)) return { error: 'sku may only contain A-Z, 0-9 and -' };
  if (typeof body.name !== 'string' || !body.name.trim()) return { error: 'name is required' };
  for (const k of ['description', 'category']) {
    if (body[k] !== undefined && body[k] !== null && typeof body[k] !== 'string') return { error: `${k} must be a string` };
  }
  if (!Number.isInteger(body.price_cents) || body.price_cents <= 0) {
    return { error: 'price_cents must be a positive integer' };
  }
  const currency = body.currency === undefined ? 'USD' : body.currency;
  if (currency !== 'USD') return { error: 'currency must be USD' };
  const inventory = body.inventory === undefined ? 0 : body.inventory;
  if (!Number.isInteger(inventory) || inventory < 0) return { error: 'inventory must be an integer of 0 or more' };
  const status = body.status === undefined ? 'active' : body.status;
  if (status !== 'active' && status !== 'archived') return { error: 'status must be active or archived' };
  return {
    product: {
      sku,
      name: body.name.trim(),
      description: (body.description ?? '').trim(),
      category: (body.category ?? '').trim(),
      price_cents: body.price_cents,
      currency: 'USD',
      inventory,
      status,
      updated_at: new Date().toISOString(),
    },
  };
}

function planFromCsv(f) {
  const warnings = [];
  const plan_id = (f.plan_id ?? '').trim();
  if (!plan_id) return { error: 'missing plan_id' };
  const name = (f.name ?? '').trim();
  if (!name) return { error: 'missing name' };
  const priceRaw = (f.price_cents ?? '').trim();
  if (!INT_RE.test(priceRaw)) return { error: `price_cents "${priceRaw}" is not a whole number of cents; not guessing the unit` };
  const price_cents = Number(priceRaw);
  if (price_cents <= 0) return { error: `price_cents ${price_cents} must be greater than 0` };
  const currency = (f.currency ?? '').trim().toUpperCase();
  if (currency !== 'USD') return { error: `currency "${f.currency}" is not USD` };
  const interval = (f.interval ?? '').trim().toLowerCase();
  if (interval !== 'month' && interval !== 'year') return { error: `interval "${f.interval}" is not month or year` };
  const activeRaw = (f.active ?? '').trim().toLowerCase();
  if (activeRaw !== 'true' && activeRaw !== 'false') return { error: `active "${f.active}" is not true or false` };
  return { plan: { plan_id, name, price_cents, currency, interval, active: activeRaw === 'true' }, warnings };
}

/** Tier of a plan id: "pro-monthly" / "pro-annual" -> "pro". */
const tierOf = (planId) => planId.replace(/-(monthly|month|annual|yearly|year)$/, '');

export function loadCatalog(dataDir) {
  const products = new Map();
  const plans = new Map();
  const report = {
    products: { rows_read: 0, imported: 0, rejected: [], warnings: [] },
    plans: { rows_read: 0, imported: 0, rejected: [], warnings: [] },
  };

  // ---- products ----
  const productCsv = parseCsv(readFileSync(join(dataDir, 'products.csv'), 'utf8'));
  const seenAt = new Map(); // sku -> line
  for (const rec of productCsv.records) {
    const r = report.products;
    r.rows_read++;
    const skuLabel = canonicalSku(rec.fields.sku) || (rec.fields.sku ?? '');
    if (rec.columnCount !== productCsv.header.length) {
      r.rejected.push({ line: rec.line, sku: skuLabel, reason: `expected ${productCsv.header.length} columns, got ${rec.columnCount}` });
      continue;
    }
    const { product, warnings, error } = productFromCsv(rec.fields);
    if (error) {
      r.rejected.push({ line: rec.line, sku: skuLabel, reason: error });
      continue;
    }
    const existing = products.get(product.sku);
    if (existing) {
      // Keep whichever row was updated most recently; reject the other one.
      const newer = (product.updated_at ?? '') > (existing.updated_at ?? '');
      const keptLine = newer ? rec.line : seenAt.get(product.sku);
      const droppedLine = newer ? seenAt.get(product.sku) : rec.line;
      const reason = `duplicate sku ${product.sku}; kept the more recently updated row on line ${keptLine}`;
      if (newer) {
        // Replace the earlier import with this row.
        r.rejected.push({ line: droppedLine, sku: product.sku, reason });
        r.warnings = r.warnings.filter((w) => w.line !== droppedLine);
        products.set(product.sku, product);
        seenAt.set(product.sku, rec.line);
        for (const w of warnings) r.warnings.push({ line: rec.line, sku: product.sku, message: w });
      } else {
        r.rejected.push({ line: rec.line, sku: product.sku, reason });
      }
      continue;
    }
    products.set(product.sku, product);
    seenAt.set(product.sku, rec.line);
    r.imported++;
    for (const w of warnings) r.warnings.push({ line: rec.line, sku: product.sku, message: w });
  }

  // ---- plans ----
  const planCsv = parseCsv(readFileSync(join(dataDir, 'plans.csv'), 'utf8'));
  const planLines = new Map();
  for (const rec of planCsv.records) {
    const r = report.plans;
    r.rows_read++;
    const { plan, warnings, error } = planFromCsv(rec.fields);
    const id = (rec.fields.plan_id ?? '').trim();
    if (error) {
      r.rejected.push({ line: rec.line, plan_id: id, reason: error });
      continue;
    }
    if (plans.has(plan.plan_id)) {
      r.rejected.push({ line: rec.line, plan_id: id, reason: `duplicate plan_id ${plan.plan_id}` });
      continue;
    }
    plans.set(plan.plan_id, plan);
    planLines.set(plan.plan_id, rec.line);
    r.imported++;
    for (const w of warnings) r.warnings.push({ line: rec.line, plan_id: plan.plan_id, message: w });
  }

  // Finance rule: annual = 10 x monthly of the same tier. Finance owns this rule, so we
  // apply it and flag the change rather than sell the annual plan at the wrong price.
  for (const plan of plans.values()) {
    if (plan.interval !== 'year') continue;
    const monthly = [...plans.values()].find((p) => p.interval === 'month' && tierOf(p.plan_id) === tierOf(plan.plan_id));
    if (!monthly) continue;
    const expected = monthly.price_cents * 10;
    if (plan.price_cents !== expected) {
      report.plans.warnings.push({
        line: planLines.get(plan.plan_id),
        plan_id: plan.plan_id,
        message: `price_cents ${plan.price_cents} breaks the finance rule (10 x ${monthly.plan_id} = ${expected}); corrected to ${expected}`,
      });
      plan.price_cents = expected;
    }
  }

  return { products, plans, report };
}
