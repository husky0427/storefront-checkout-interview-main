// Webhook signature scheme (SPEC section 5): t=<unix>,v1=hex(HMAC_SHA256(secret, "<t>.<raw body>"))
import { createHmac, timingSafeEqual } from 'node:crypto';

export function parseSignatureHeader(header) {
  if (typeof header !== 'string' || !header) return null;
  let t = null;
  const v1 = [];
  for (const part of header.split(',')) {
    const idx = part.indexOf('=');
    if (idx < 0) return null;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 't') {
      if (!/^\d+$/.test(v)) return null;
      t = Number(v);
    } else if (k === 'v1') {
      if (!/^[0-9a-f]{64}$/i.test(v)) return null;
      v1.push(v.toLowerCase());
    }
  }
  if (t === null || v1.length === 0) return null;
  return { t, v1 };
}

/**
 * Verify a signature against the raw body bytes.
 * Returns { ok: true, t } or { ok: false, reason }.
 * toleranceSec = null disables the timestamp check (historical replays).
 */
export function verifySignature(rawBody, header, secret, { toleranceSec = 300, now = Date.now() / 1000 } = {}) {
  const parsed = parseSignatureHeader(header);
  if (!parsed) return { ok: false, reason: 'missing or malformed signature header' };
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
  const expected = createHmac('sha256', secret)
    .update(Buffer.concat([Buffer.from(`${parsed.t}.`, 'utf8'), body]))
    .digest();
  const match = parsed.v1.some((sig) => {
    const given = Buffer.from(sig, 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (!match) return { ok: false, reason: 'signature does not match' };
  if (toleranceSec !== null && Math.abs(now - parsed.t) > toleranceSec) {
    return { ok: false, reason: `timestamp is more than ${toleranceSec} seconds from now` };
  }
  return { ok: true, t: parsed.t };
}
