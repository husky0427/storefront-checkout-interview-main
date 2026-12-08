// Tiny HTTP helpers shared by the backend routes. No dependencies.

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const badRequest = (message, code = 'invalid_request') => new HttpError(400, code, message);
export const notFound = (message, code = 'not_found') => new HttpError(404, code, message);
export const conflict = (message, code = 'conflict') => new HttpError(409, code, message);

export function cors(res) {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type,authorization,idempotency-key');
}

export function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(text);
}

export function sendError(res, err) {
  if (err instanceof HttpError) {
    return sendJson(res, err.status, { error: { code: err.code, message: err.message } });
  }
  console.error(err);
  return sendJson(res, 500, { error: { code: 'internal_error', message: 'Something went wrong' } });
}

/** Read the raw request body as a string (exact bytes, UTF-8 decoded). */
export function readRaw(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, 'payload_too_large', 'Body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function readJson(req) {
  const raw = (await readRaw(req)).toString('utf8');
  if (!raw.trim()) return {};
  try {
    const value = JSON.parse(raw);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
    return value;
  } catch {
    throw badRequest('Body must be a JSON object', 'invalid_json');
  }
}

/** Minimal router: routes are [method, /path/:param, handler]. */
export function makeRouter(routes) {
  const compiled = routes.map(([method, pattern, handler]) => {
    const keys = [];
    const re = new RegExp(
      '^' + pattern.replace(/:([a-zA-Z_]+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '/?$',
    );
    return { method, re, keys, handler };
  });
  return (method, pathname) => {
    let pathMatched = false;
    for (const r of compiled) {
      const m = r.re.exec(pathname);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method) continue;
      const params = {};
      r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
      return { handler: r.handler, params };
    }
    return { pathMatched };
  };
}

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const normalizeEmail = (e) => (typeof e === 'string' ? e.trim().toLowerCase() : '');
export const isValidEmail = (e) => EMAIL_RE.test(normalizeEmail(e));
